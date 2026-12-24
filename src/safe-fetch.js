'use strict';

// 读取成员填写的网址（目前只有「抓标题」会用到）。
// 成员可以填任何地址，所以只允许访问公网：本机、局域网等地址一律拒绝。
// 域名解析后只把检查过的地址交给连接使用，跳转后的每个地址也重新检查。

const dns = require('dns');
const http = require('http');
const https = require('https');
const net = require('net');
const os = require('os');
const { pipeline } = require('stream');
const zlib = require('zlib');

const MAX_REDIRECTS = 10;

const internal = new net.BlockList();
for (const [ip, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['224.0.0.0', 4], ['240.0.0.0', 4]
]) internal.addSubnet(ip, bits, 'ipv4');
for (const [ip, bits] of [
  ['::', 128], ['::1', 128], ['64:ff9b:1::', 48], ['2001::', 32], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8]
]) internal.addSubnet(ip, bits, 'ipv6');

/** 把 IPv6 展开成 8 个 16 位数 */
function ipv6Words(ip) {
  const [head, tail] = new URL('http://[' + ip + ']').hostname.slice(1, -1).split('::');
  const words = (s) => (s ? s.split(':').map((w) => parseInt(w, 16)) : []);
  const a = words(head);
  const b = words(tail);
  return [...a, ...Array(8 - a.length - b.length).fill(0), ...b];
}

/** IPv6 里包着的 IPv4 地址（映射、兼容、NAT64、6to4）；没有则返回 null */
function embeddedIpv4(ip) {
  const w = ipv6Words(ip);
  const v4 = (hi, lo) => [hi >> 8, hi & 255, lo >> 8, lo & 255].join('.');
  if (w[0] === 0x2002) return v4(w[1], w[2]);
  const nat64 = w[0] === 0x64 && w[1] === 0xff9b && w.slice(2, 6).every((x) => x === 0);
  const mapped = w.slice(0, 5).every((x) => x === 0) && (w[5] === 0xffff || w[5] === 0);
  return nat64 || mapped ? v4(w[6], w[7]) : null;
}

/** 本机网卡上的地址；公网 IPv6 则连同所在的 /64 一起算内网（同一局域网的设备共用这一段） */
function isLocalInterface(ip, family) {
  const own = new net.BlockList();
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list) {
      if (a.internal) continue; // 回环地址已在上面的名单里；::1 所在的 /64 会盖住所有 IPv4，不能加
      if (a.family === 'IPv4') own.addAddress(a.address, 'ipv4');
      else own.addSubnet(a.address.split('%')[0], 64, 'ipv6');
    }
  }
  return own.check(ip, family);
}

/** 是否为不允许访问的内网 / 保留地址；认不出的一律当作内网 */
function isInternal(address) {
  const ip = String(address).split('%')[0]; // 去掉 fe80::1%5 里的网卡编号
  const version = net.isIP(ip);
  if (!version) return true;
  const family = 'ipv' + version;
  if (internal.check(ip, family) || isLocalInterface(ip, family)) return true;
  const v4 = version === 6 ? embeddedIpv4(ip) : null;
  return v4 ? isInternal(v4) : false;
}

/** 替代默认的域名解析：只返回公网地址，连接只会用这里返回的结果，不会再次解析 */
function publicLookup(hostname, options, callback) {
  dns.lookup(hostname, { ...options, all: true }, (err, found) => {
    if (err) return callback(err);
    const ok = found.filter((a) => !isInternal(a.address));
    if (!ok.length) return callback(new Error('不允许访问内网地址'));
    if (options.all) callback(null, ok);
    else callback(null, ok[0].address, ok[0].family);
  });
}

/** 仅供自动化测试：放行一个指定的「主机:端口」（本地假网站）。正常使用时不设置，即全部拦截 */
function allowedForTest(u) {
  return !!process.env.NEWS_POOL_TEST_ALLOW_HOST && u.host === process.env.NEWS_POOL_TEST_ALLOW_HOST;
}

function get(u, headers, signal) {
  return new Promise((resolve, reject) => {
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('只支持网页地址');
    const options = { headers, signal, agent: false };
    if (!allowedForTest(u)) {
      // 直接写 IP 时不会经过域名解析，要单独检查
      const host = u.hostname.replace(/^\[|\]$/g, '');
      if (net.isIP(host) && isInternal(host)) throw new Error('不允许访问内网地址');
      options.lookup = publicLookup;
    }
    const req = u.protocol === 'https:' ? https.get(u, options, resolve) : http.get(u, options, resolve);
    req.on('error', reject);
    // 网站回 101（改用别的协议）时不会有 response 事件，要自己结束，否则会一直等下去
    const refuseUpgrade = () => { req.destroy(); reject(new Error('网站没有返回网页')); };
    req.on('upgrade', (res, socket) => { socket.destroy(); refuseUpgrade(); });
    req.on('information', (info) => { if (info.statusCode === 101) refuseUpgrade(); });
    req.on('close', () => reject(new Error('连接已关闭'))); // 已拿到响应时不起作用
  });
}

const DECODERS = {
  gzip: zlib.createGunzip, 'x-gzip': zlib.createGunzip, deflate: zlib.createInflate, br: zlib.createBrotliDecompress
};

/**
 * 读取网页开头部分，直到 enough(已读内容) 为真或读完。
 * 不是成功响应时返回 null；地址不允许、超时、网络错误时抛错。
 */
async function readPage(url, { timeoutMs, ...options }) {
  const controller = new AbortController();
  let timer;
  // 包含所有跳转的总时限。除了中断请求，这里自己也到点就结束，不依赖网络层一定会报错
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => { reject(new Error('读取网页超时')); controller.abort(); }, timeoutMs);
  });
  try {
    return await Promise.race([followAndRead(url, options, controller.signal), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

async function followAndRead(url, { headers, enough }, signal) {
  let u = new URL(url);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const res = await get(u, { ...headers, 'accept-encoding': 'gzip, deflate, br' }, signal);
    try {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        // Node 按单字节解读响应头，未编码的中文要还原成 UTF-8；新地址在下一轮 get() 里照常检查
        u = new URL(Buffer.from(res.headers.location, 'latin1').toString('utf8'), u);
        continue;
      }
      if (res.statusCode < 200 || res.statusCode > 299) return null;

      const decoder = DECODERS[String(res.headers['content-encoding'] || '').toLowerCase()];
      const body = decoder ? pipeline(res, decoder(), () => { /* 错误由下面的读取循环抛出 */ }) : res;
      let buf = Buffer.alloc(0);
      for await (const chunk of body) {
        buf = Buffer.concat([buf, chunk]);
        if (enough(buf)) break;
      }
      return { body: buf, contentType: res.headers['content-type'] };
    } finally {
      res.destroy();
    }
  }
  throw new Error('跳转次数过多');
}

module.exports = { readPage, isInternal };
