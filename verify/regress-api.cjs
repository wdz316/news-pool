'use strict';

// 服务端回归测试：每条对应一个曾经真实存在的问题。
// 运行：node verify/regress-api.cjs [用例名片段]

const assert = require('assert');
const fs = require('fs');
const net = require('net');
const path = require('path');
const Database = require('better-sqlite3');
const { ROOT, POOL, sleep, waitFor, createServer, withSite, runCases } = require('./helpers.cjs');

const withServer = (fn, env, prepare) => async () => {
  const srv = await createServer(env, prepare);
  try { await srv.start(); await fn(srv); } finally { await srv.dispose(); }
};

/** 发送原始字节并返回完整响应文本 */
function raw(port, chunks) {
  return new Promise((resolve, reject) => {
    let out = '';
    const s = net.connect(port, '127.0.0.1', async () => {
      for (const c of chunks) { s.write(c); await sleep(60); }
    });
    s.setTimeout(5000, () => { s.destroy(); reject(new Error('服务没有响应')); });
    s.on('data', (d) => { out += d; });
    s.on('close', () => resolve(out));
    s.on('error', reject);
  });
}

/** 允许抓标题，并只放行这一个本地假网站（服务默认拦截所有内网地址） */
const fetchFrom = (site) => ({ NEWS_POOL_DISABLE_FETCH: '', NEWS_POOL_TEST_ALLOW_HOST: new URL(site).host });

const cases = [
  ['异常路径不会让服务退出', withServer(async (srv) => {
    await raw(srv.port, ['GET /%00 HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n']).catch(() => {});
    assert.strictEqual((await fetch(srv.base + '/')).status, 200);
    assert.strictEqual(srv.child.exitCode, null);
  })],

  ['不存在的池一律 404，且不在磁盘上建目录', withServer(async (srv) => {
    for (const id of ['nope', '__proto__', 'constructor', 'toString']) {
      const r = await fetch(srv.base + '/api/pool/' + id + '/config');
      assert.strictEqual(r.status, 404, id);
    }
    assert.deepStrictEqual(fs.readdirSync(path.join(srv.dataDir, 'pools')), ['demo']);
  })],

  ['中文请求体被拆成多个网络包时不乱码', withServer(async (srv) => {
    const { token } = await srv.login('alice');
    const body = Buffer.from(JSON.stringify({ title: '新闻标题' }));
    const cut = body.indexOf(Buffer.from('闻')) + 1; // 切在汉字中间
    await raw(srv.port, [
      'POST ' + POOL + '/items HTTP/1.1\r\nHost: x\r\nConnection: close\r\nAuthorization: Bearer ' + token +
        '\r\nContent-Type: application/json\r\nContent-Length: ' + body.length + '\r\n\r\n',
      body.subarray(0, cut), body.subarray(cut)
    ]);
    assert.strictEqual((await srv.req('/items', { token })).data.items[0].title, '新闻标题');
  })],

  ['请求体不是对象时按空内容处理，不报 500', withServer(async (srv) => {
    for (const body of [null, 'text', 5]) {
      assert.strictEqual((await srv.req('/login', { method: 'POST', body })).status, 401);
    }
    const { token } = await srv.login('alice');
    const { item } = await srv.add(token, { title: '条目' });
    assert.strictEqual((await srv.req('/items/' + item.id, { method: 'PATCH', token, body: 'title' })).status, 400);
    assert.strictEqual((await srv.req('/items/' + item.id, { method: 'PATCH', token, body: { note: { a: 1 } } })).status, 400);
  })],

  ['请求体过大时明确拒绝', withServer(async (srv) => {
    const { token } = await srv.login('alice');
    const r = await srv.req('/items', { method: 'POST', token, body: { title: 'x'.repeat(1_100_000) } });
    assert.strictEqual(r.status, 413);
    assert(r.data.error);
    assert.strictEqual((await srv.req('/items', { token })).data.items.length, 0);
  })],

  ['删除成员后立刻断开其实时连接', withServer(async (srv) => {
    const [alice, bob] = await Promise.all([srv.login('alice'), srv.login('bob')]);
    const ws = await srv.ws(bob.token);
    await srv.req('/unlock', { method: 'POST', token: alice.token, body: { password: 'admin888' } });
    await srv.req('/members/' + bob.user.id, { method: 'DELETE', token: alice.token });
    await srv.add(alice.token, { title: '删除成员之后的内部消息' });
    await waitFor(() => ws.readyState === 3, '连接被关闭', 3000);
    assert(!ws.events.some((e) => e.type === 'item_added'), '被删除的成员仍收到新条目');
  })],

  ['退出登录后该会话的实时连接也断开，其他会话不受影响', withServer(async (srv) => {
    const [one, two] = await Promise.all([srv.login('alice'), srv.login('alice')]);
    const [w1, w2] = await Promise.all([srv.ws(one.token), srv.ws(two.token)]);
    await srv.req('/logout', { method: 'POST', token: one.token });
    await waitFor(() => w1.readyState === 3, '连接被关闭', 3000);
    assert.strictEqual(w2.readyState, 1);
    w2.close();
  })],

  ['抓标题期间成员被删除，不再写入条目', () => withSite((req, res) => {
    setTimeout(() => res.end('<title>慢网站的新闻标题</title>'), 900);
  }, (site) => withServer(async (srv) => {
    const [alice, bob] = await Promise.all([srv.login('alice'), srv.login('bob')]);
    await srv.req('/unlock', { method: 'POST', token: alice.token, body: { password: 'admin888' } });
    const adding = srv.req('/items', { method: 'POST', token: bob.token, body: { url: site + '/a' } });
    await sleep(200);
    await srv.req('/members/' + bob.user.id, { method: 'DELETE', token: alice.token });
    assert.strictEqual((await adding).status, 401);
    assert.strictEqual((await srv.req('/items', { token: alice.token })).data.items.length, 0);
  }, fetchFrom(site))())],

  ['核查期间条目被删除：返回 404，不广播空条目；期间改的标题不被覆盖', () => withSite((req, res) => {
    setTimeout(() => res.end('<title>网站抓回来的标题</title>'), 900);
  }, (site) => withServer(async (srv) => {
    const { token } = await srv.login('alice');
    const mk = (n) => srv.add(token, { title: site + '/' + n, url: site + '/' + n });
    const [gone, edited] = [(await mk('gone')).item, (await mk('edited')).item];
    const ws = await srv.ws(token);
    const v1 = srv.req('/items/' + gone.id + '/verify', { method: 'POST', token });
    const v2 = srv.req('/items/' + edited.id + '/verify', { method: 'POST', token });
    await sleep(200);
    await srv.req('/items/' + gone.id, { method: 'DELETE', token });
    await srv.req('/items/' + edited.id, { method: 'PATCH', token, body: { title: '人工改好的标题' } });
    const [r1, r2] = await Promise.all([v1, v2]);
    assert.strictEqual(r1.status, 404);
    assert.strictEqual(r2.data.item.title, '人工改好的标题');
    assert(!ws.events.some((e) => e.type === 'item_updated' && !e.item), '广播了空条目');
    ws.close();
  }, fetchFrom(site))())],

  ['网站要求升级协议时，添加和核查都很快返回，条目照常加入', () => withSite((req, res) => {
    res.socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
  }, (site) => withServer(async (srv) => {
    const { token } = await srv.login('alice');
    const soon = (promise) => Promise.race([promise, sleep(4000).then(() => { throw new Error('请求没有按时返回'); })]);
    const url = site + '/upgrade-only-news';
    const added = await soon(srv.req('/items', { method: 'POST', token, body: { url } }));
    assert.strictEqual(added.data.item.title, 'upgrade only news');
    const { item } = await srv.add(token, { title: url + '-2', url: url + '-2' });
    const checked = await soon(srv.req('/items/' + item.id + '/verify', { method: 'POST', token }));
    assert.strictEqual(checked.status, 200);
  }, fetchFrom(site))())],

  ['默认不抓内网地址：条目照常添加，内网服务收不到任何请求', () => {
    let hits = 0;
    return withSite((req, res) => { hits++; res.end('<title>内网页面的标题</title>'); }, (site) => withServer(async (srv) => {
      const { token } = await srv.login('alice');
      const { port } = new URL(site);
      const hosts = ['127.0.0.1', 'localhost', '127.1', '2130706433', '0x7f000001', '0.0.0.0', '[::1]', '[::ffff:127.0.0.1]', '[::ffff:7f00:1]'];
      for (const host of hosts) {
        const url = 'http://' + host + ':' + port + '/x';
        const r = await srv.req('/items', { method: 'POST', token, body: { url } });
        assert.strictEqual(r.status, 201, host);
        assert.strictEqual(r.data.item.title, url);
        // 核查时会重新取标题，也不能绕过
        await srv.req('/items/' + r.data.item.id + '/verify', { method: 'POST', token });
      }
      assert.strictEqual((await srv.req('/items', { token })).data.items.length, hosts.length);
      assert.strictEqual(hits, 0);
    }, { NEWS_POOL_DISABLE_FETCH: '' })(), '::');
  }],

  ['跳转到内网地址时拦住', () => {
    let hits = 0;
    return withSite((req, res) => { hits++; res.end('<title>内网页面的标题</title>'); }, (inner) => withSite((req, res) => {
      const { port } = new URL(inner);
      res.writeHead(302, { location: (req.url === '/name' ? 'http://localhost:' : 'http://127.0.0.1:') + port + '/x' });
      res.end();
    }, (site) => withServer(async (srv) => {
      const { token } = await srv.login('alice');
      for (const p of ['/ip', '/name']) assert.strictEqual((await srv.add(token, { url: site + p })).item.title, site + p);
      assert.strictEqual(hits, 0);
    }, fetchFrom(site))()));
  }],

  ['去重：同一网站的不同链接（没抓到标题）不误报；同链接仍报', withServer(async (srv) => {
    const { token } = await srv.login('alice');
    const base = 'https://news.example.com/rain/a/20240101A0';
    await srv.add(token, { url: base + '1234' });
    assert.deepStrictEqual((await srv.add(token, { url: base + '1299' })).duplicates, []);
    assert.strictEqual((await srv.add(token, { url: base + '1234?utm_source=x' })).duplicates[0].reason, 'url');
  })],

  ['标题是「链接 + 文字」时按文字处理：照常提示相似，核查不覆盖', () => withSite((req, res) => {
    res.end('<title>网站抓回来的标题</title>');
  }, (site) => withServer(async (srv) => {
    const { token } = await srv.login('alice');
    const title = 'https://t.co/abc 某地今晨发生六级地震多人受伤';
    const { item } = await srv.add(token, { title, url: site + '/a' });
    const { duplicates } = await srv.add(token, { title: title + '送医' });
    assert.strictEqual(duplicates[0].reason, 'similar');
    const r = await srv.req('/items/' + item.id + '/verify', { method: 'POST', token });
    assert.strictEqual(r.data.item.title, title);
  }, fetchFrom(site))())],

  ['旧数据里没写协议头的链接标题，核查时也能取回真正的标题', withServer(async (srv) => {
    const { token } = await srv.login('alice');
    const { item } = await srv.add(token, { title: '占位', url: 'www.example.com/a1' });
    await srv.stop();
    const db = new Database(path.join(srv.dataDir, 'pools', 'demo', 'news.db'));
    db.prepare('UPDATE news_items SET title = ?, url = ? WHERE id = ?').run('www.example.com/a1', 'www.example.com/a-long-enough-story', item.id);
    db.close();
    await srv.start();
    const r = await srv.req('/items/' + item.id + '/verify', { method: 'POST', token });
    assert.strictEqual(r.data.item.title, 'a long enough story');
  })],

  ['抓标题期间成员被改名，条目用新名字', () => withSite((req, res) => {
    setTimeout(() => res.end('<title>慢网站的新闻标题</title>'), 900);
  }, (site) => withServer(async (srv) => {
    const [alice, bob] = await Promise.all([srv.login('alice'), srv.login('bob')]);
    await srv.req('/unlock', { method: 'POST', token: alice.token, body: { password: 'admin888' } });
    const adding = srv.add(bob.token, { url: site + '/a' });
    await sleep(200);
    await srv.req('/members/' + bob.user.id, { method: 'PATCH', token: alice.token, body: { display_name: '小李' } });
    assert.strictEqual((await adding).item.added_by_name, '小李');
  }, fetchFrom(site))())],

  ['没写 https:// 的网址补全后保存', withServer(async (srv) => {
    const { token } = await srv.login('alice');
    const { item } = await srv.add(token, { url: 'www.example.com/a-long-enough-story' });
    assert.strictEqual(item.url, 'https://www.example.com/a-long-enough-story');
    assert.strictEqual(item.source, 'example.com');
  })],

  ['强制结束进程后重启：条目、状态、成员、会话、名称都还在', withServer(async (srv) => {
    const [alice, bob] = await Promise.all([srv.login('alice'), srv.login('bob')]);
    const { item } = await srv.add(alice.token, { title: '持久化条目', note: '备注', planned_date: '2030-05-06' });
    await srv.req('/items/' + item.id, { method: 'PATCH', token: bob.token, body: { status: 'done', flagged: true } });
    await srv.req('/unlock', { method: 'POST', token: alice.token, body: { password: 'admin888' } });
    await srv.req('/name', { method: 'POST', token: alice.token, body: { name: '副标题', brand: '大标题' } });
    await srv.req('/members', { method: 'POST', token: alice.token, body: { username: 'dave', password: 'pw' } });
    const before = (await srv.req('/items', { token: bob.token })).data;
    await srv.stop();
    await srv.start();
    assert.deepStrictEqual((await srv.req('/items', { token: bob.token })).data, before);
    assert.strictEqual(before.items[0].done_by_name, '成员B');
    const cfg = (await srv.req('/config')).data;
    assert.deepStrictEqual([cfg.brand, cfg.pool.name], ['大标题', '副标题']);
    await srv.login('dave', 'pw');
  })],

  ['池配置损坏时停止启动并提示，不覆盖成默认密码', async () => {
    const broken = '{"demo": {"name": "我的池", "admin_pass';
    const srv = await createServer({}, (dir) => fs.writeFileSync(path.join(dir, 'pools.json'), broken));
    try {
      const child = srv.spawn();
      const code = await Promise.race([child.exited, sleep(6000).then(() => 'running')]);
      assert.strictEqual(code, 1);
      assert.match(srv.log, /pools\.json/);
      assert.strictEqual(fs.readFileSync(path.join(srv.dataDir, 'pools.json'), 'utf8'), broken);
    } finally { await srv.dispose(); }
  }],

  ['第三方许可清单与实际安装的运行时依赖一致', async () => {
    const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
    const notices = read('THIRD-PARTY-NOTICES.md');
    const wrong = Object.entries(JSON.parse(read('package-lock.json')).packages)
      .filter(([dir, p]) => dir && !p.dev)
      .map(([dir, p]) => '| ' + dir.replace(/.*node_modules\//, '') + ' | ' + p.version + ' | ' + p.license + ' |')
      .filter((row) => !notices.includes(row));
    assert.deepStrictEqual(wrong, []);
  }],

  ['端口被占用时给出看得懂的提示', withServer(async (srv) => {
    const second = await createServer({ PORT: String(srv.port) });
    try {
      assert.strictEqual(await second.spawn().exited, 1);
      assert.match(second.log, new RegExp('端口 ' + srv.port + ' 已被占用'));
      assert.doesNotMatch(second.log, /at Server/);
    } finally { await second.dispose(); }
  })],

  ['失去响应的连接会被清理，在线人数恢复', withServer(async (srv) => {
    const [alice, bob] = await Promise.all([srv.login('alice'), srv.login('bob')]);
    const w1 = await srv.ws(alice.token);
    const w2 = await srv.ws(bob.token);
    w2._socket.pause(); // 模拟断网：连接还在，但对方再也不回应
    await waitFor(() => {
      const p = w1.events.filter((e) => e.type === 'presence').pop();
      return p && p.online.length === 1;
    }, '在线人数变回 1', 5000);
    assert.strictEqual(w1.readyState, 1);
    w1.close(); w2.terminate();
  }, { NEWS_POOL_WS_HEARTBEAT: '500' })]
];

runCases('服务端回归', cases, 4).then((failed) => process.exit(failed ? 1 : 0));
