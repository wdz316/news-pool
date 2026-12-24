'use strict';

// 抓标题的安全与解析测试：在本进程内直接调用，会替换域名解析，所以逐条顺序执行。
// 运行：node verify/fetch-title.cjs [用例名片段]

const assert = require('assert');
const dns = require('dns');
const os = require('os');
const zlib = require('zlib');
const { withSite, runCases } = require('./helpers.cjs');
const dedup = require('../src/dedup');
const { readPage, isInternal } = require('../src/safe-fetch');

/** 在测试进程里直接调用抓标题时，临时放行本地假网站 */
async function allowing(site, fn) {
  process.env.NEWS_POOL_TEST_ALLOW_HOST = new URL(site).host;
  try { return await fn(); } finally { delete process.env.NEWS_POOL_TEST_ALLOW_HOST; }
}

const cases = [
  ['抓标题：GBK 网页不乱码，英文撇号不截断，JSON-LD 转义还原', () => withSite((req, res) => {
    const gbk = Buffer.from([0xd0, 0xc2, 0xce, 0xc5, 0xb1, 0xea, 0xcc, 0xe2]); // “新闻标题”
    if (req.url === '/header') { res.setHeader('content-type', 'text/html; charset=gbk'); return res.end(Buffer.concat([Buffer.from('<title>'), gbk, Buffer.from('</title>')])); }
    if (req.url === '/meta') return res.end(Buffer.concat([Buffer.from('<meta charset="gb2312"><title>'), gbk, Buffer.from('</title></head>')]));
    if (req.url === '/quote') return res.end('<meta property="og:title" content="Mayor\'s plan for the city">');
    if (req.url === '/ld') return res.end('<script>{"headline":"\\u65b0\\u95fb \\"\\u6807\\u9898\\""}</script>');
    res.end('<title>A &amp;lt; B 比较说明</title>');
  }, (site) => allowing(site, async () => {
    assert.strictEqual(await dedup.fetchTitle(site + '/header'), '新闻标题');
    assert.strictEqual(await dedup.fetchTitle(site + '/meta'), '新闻标题');
    assert.strictEqual(await dedup.fetchTitle(site + '/quote'), "Mayor's plan for the city");
    assert.strictEqual(await dedup.fetchTitle(site + '/ld'), '新闻 "标题"');
    assert.strictEqual(await dedup.fetchTitle(site + '/entity'), 'A &lt; B 比较说明');
  }))],

  ['抓标题：压缩过的网页、相对地址跳转照常；坏的跳转和超时返回空', () => withSite((req, res) => {
    const page = Buffer.from('<title>压缩网页的标题</title>');
    const pack = { '/gzip': ['gzip', zlib.gzipSync], '/br': ['br', zlib.brotliCompressSync], '/deflate': ['deflate', zlib.deflateSync] }[req.url];
    if (pack) { res.setHeader('content-encoding', pack[0]); return res.end(pack[1](page)); }
    const to = { '/hop': '/gzip', '/loop': '/loop', '/file': 'file:///etc/hosts' }[req.url];
    if (to) { res.writeHead(302, { location: to }); return res.end(); }
    if (req.url === '/500') { res.writeHead(500); return res.end(page); }
    // 其余地址不回应，用来测超时
  }, (site) => allowing(site, async () => {
    for (const p of ['/gzip', '/br', '/deflate', '/hop']) assert.strictEqual(await dedup.fetchTitle(site + p), '压缩网页的标题', p);
    for (const p of ['/loop', '/file', '/500']) assert.strictEqual(await dedup.fetchTitle(site + p), null, p);
    const started = Date.now();
    assert.strictEqual(await dedup.fetchTitle(site + '/hang', 400), null);
    assert(Date.now() - started < 3000);
  }))],

  ['抓标题：结束标签大写时也读到就停，不等整页传完', () => withSite((req, res) => {
    res.write('<HTML><HEAD><TITLE>大写标签的标题</TITLE></HEAD><BODY>'); // 之后一直不结束
  }, (site) => allowing(site, async () => {
    assert.strictEqual(await dedup.fetchTitle(site + '/', 1500), '大写标签的标题');
  }))],

  ['域名解析：连接的就是检查过的地址，解析结果变化或混入内网地址都连不进内网', () => {
    let hits = 0;
    return withSite((req, res) => { hits++; res.end('<title>内网页面的标题</title>'); }, async (site) => {
      const { port } = new URL(site);
      const real = dns.lookup;
      const answers = { // 192.0.2.1 是文档专用地址，不会真的连到任何机器
        'changes.test': [['192.0.2.1'], ['127.0.0.1'], ['127.0.0.1']],
        'mixed.test': [['127.0.0.1', '192.0.2.1']],
        'inner.test': [['10.0.0.8', '127.0.0.1']]
      };
      const asked = {};
      dns.lookup = (host, options, cb) => {
        asked[host] = (asked[host] || 0) + 1;
        const list = answers[host][Math.min(asked[host], answers[host].length) - 1].map((address) => ({ address, family: 4 }));
        process.nextTick(() => (options.all ? cb(null, list) : cb(null, list[0].address, 4)));
      };
      try {
        for (const host of Object.keys(answers)) {
          assert.strictEqual(await dedup.fetchTitle('http://' + host + ':' + port + '/', 500), null, host);
          assert.strictEqual(asked[host], 1, host + ' 只应解析一次');
        }
        // 公网地址必须真的去连（连不上而超时），而不是被误拦
        const page = (host) => readPage('http://' + host + ':' + port + '/', { timeoutMs: 400, headers: {}, enough: () => true });
        await assert.rejects(page('mixed.test'), (e) => !/内网/.test(e.message));
        await assert.rejects(page('inner.test'), /不允许访问内网地址/);
      } finally { dns.lookup = real; }
      assert.strictEqual(hits, 0);
    });
  }],

  ['内网地址判断：各类网段都识别，公网地址不误拦', () => {
    const inner = ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.254', '192.168.1.1', '169.254.1.1', '100.64.0.1', '0.0.0.0',
      '224.0.0.1', '255.255.255.255', '::', '::1', 'fe80::1', 'fe80::1%5', 'fc00::1', 'fd12:3456::1', 'ff02::1', '::ffff:10.0.0.1',
      '::ffff:c0a8:101', '64:ff9b::7f00:1', '2002:7f00:1::', '::127.0.0.1', '2001::1', '不是地址'];
    for (const ip of inner) assert.strictEqual(isInternal(ip), true, ip);
    for (const list of Object.values(os.networkInterfaces())) for (const a of list) assert.strictEqual(isInternal(a.address), true, '本机地址');
    for (const ip of ['1.1.1.1', '172.32.0.1', '172.15.0.1', '100.128.0.1', '192.167.1.1', '2606:4700::1111', '::ffff:1.1.1.1', '64:ff9b::101:101', '2002:101:101::']) {
      assert.strictEqual(isInternal(ip), false, ip);
    }
  }]
];

runCases('抓标题', cases, 1).then((failed) => process.exit(failed ? 1 : 0));
