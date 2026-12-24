'use strict';

// 前端回归测试：每条对应一个曾经真实存在的问题，在真实浏览器里重现。
// 运行：node verify/regress-ui.cjs [用例名片段]

const assert = require('assert');
const { sleep, waitFor, runCases } = require('./helpers.cjs');
const { launch, close, withApp, card, menu, addTitle, signIn } = require('./browser-helpers.cjs');

const API = '**/api/pool/demo';
const online = (p) => p.locator('#conn-text', { hasText: '已连接' }).waitFor({ timeout: 15000 });
const unlock = async (p) => {
  await p.click('#btn-members');
  await p.fill('#unlock-pw', 'admin888');
  await p.click('#btn-unlock');
  await p.locator('#members-box').waitFor();
};
const drop = (p, data) => p.evaluate((d) => {
  const dt = new DataTransfer();
  for (const [k, v] of Object.entries(d)) dt.setData(k, v);
  document.body.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
}, data);

const cases = [
  ['连点登录不会陷入反复断线重连', withApp(async (app) => {
    const p = await app.open();
    let sockets = 0;
    p.on('websocket', () => sockets++);
    app.allow.push(/WebSocket is closed before/);
    await p.goto(app.srv.base);
    await p.fill('#login-username', 'alice');
    await p.fill('#login-password', '123456');
    await p.evaluate(() => { const b = document.querySelector('#login-form button'); b.click(); b.click(); });
    await online(p);
    await sleep(3500);
    assert.strictEqual(sockets, 1);
  })],

  ['连按两次加入只添加一条；等待期间新输入的内容不被清掉', withApp(async (app) => {
    const p = await app.login('alice');
    await p.route(API + '/items', async (r) => { if (r.request().method() === 'POST') await sleep(700); await r.continue(); });
    await p.fill('#add-title', '第一条要加入的新闻');
    await p.press('#add-title', 'Enter');
    await p.press('#add-title', 'Enter');
    await p.fill('#add-title', '正在输入的第二条');
    await card(p, '第一条要加入的新闻').first().waitFor();
    await sleep(1200);
    assert.strictEqual(await p.locator('.item').count(), 1);
    assert.strictEqual(await p.inputValue('#add-title'), '正在输入的第二条');
  })],

  ['成员被删除后页面回到登录页，弹窗一并关闭', withApp(async (app) => {
    app.allow.push(/401|WebSocket connection/);
    const b = await app.login('bob');
    await unlock(b);
    const alice = await app.srv.login('alice');
    const { user } = await app.srv.login('bob');
    await app.srv.req('/unlock', { method: 'POST', token: alice.token, body: { password: 'admin888' } });
    await app.srv.req('/members/' + user.id, { method: 'DELETE', token: alice.token });
    await b.locator('#login-view').waitFor();
    await b.locator('#toast', { hasText: '登录已失效' }).waitFor();
    assert(await b.locator('#members-modal').isHidden());
    assert.strictEqual(await b.evaluate(() => localStorage.getItem('np_token')), null);
  })],

  ['登录失效被踢出时不再请求退出；主动退出仍会请求一次', withApp(async (app) => {
    app.allow.push(/401|WebSocket connection/);
    const [alice, dave] = [await app.srv.login('alice'), await app.login('bob')];
    const logouts = [];
    dave.on('request', (r) => { if (r.url().endsWith('/logout')) logouts.push(r.url()); });
    const { user } = await app.srv.login('bob');
    await app.srv.req('/unlock', { method: 'POST', token: alice.token, body: { password: 'admin888' } });
    await app.srv.req('/members/' + user.id, { method: 'DELETE', token: alice.token });
    await dave.locator('#login-view').waitFor();
    await sleep(300);
    assert.strictEqual(logouts.length, 0);
    // 重新打开页面时发现旧登录已失效，也一样
    await dave.evaluate((t) => localStorage.setItem('np_token', t), 'expired-token');
    await dave.reload();
    await waitFor(async () => (await dave.evaluate(() => localStorage.getItem('np_token'))) === null, '清掉失效的登录');
    await sleep(300);
    assert.strictEqual(logouts.length, 0);
    await signIn(dave, 'carol');
    await dave.click('#btn-logout');
    await dave.locator('#login-view').waitFor();
    await waitFor(() => logouts.length === 1, '主动退出会通知服务器');
  })],

  ['核查结果：只有网页链接可点；没有结果时说明不重复', withApp(async (app) => {
    const { token } = await app.srv.login('alice');
    const { item } = await app.srv.add(token, { title: '需要核查的一条消息' });
    await app.srv.req('/items/' + item.id + '/verify', { method: 'POST', token });
    const p = await app.login('alice');
    await p.locator('.verify-head', { hasText: '其他来源 2 条' }).click();
    const links = p.locator('.verify-row');
    assert.strictEqual(await links.nth(0).getAttribute('href'), null);
    assert.strictEqual(await links.nth(1).getAttribute('href'), 'https://news-b.example/story');
    await p.evaluate(() => {
      state.items[0].verify = { results: [], error: '未找到其他来源或搜索引擎暂不可用' };
      render();
    });
    assert.match(await p.locator('.verify-head').innerText(), /🔍 未找到其他来源或搜索引擎暂不可用$/);
  }, { NEWS_POOL_SEARCH_STUB: JSON.stringify([
    { title: '地址不是网页', url: 'javascript:void(0)', source: '', snippet: '' },
    { title: '正常来源', url: 'https://news-b.example/story', source: 'news-b.example', snippet: '' }
  ]) })],

  ['连接失去响应时能发现并重连', withApp(async (app) => {
    const p = await app.open();
    let dead = false;
    let conns = 0;
    await p.routeWebSocket(/\/ws\/pool\//, (ws) => {
      const mine = ++conns;
      const server = ws.connectToServer();
      ws.onMessage((m) => { if (!(dead && mine === 1)) server.send(m); });
      server.onMessage((m) => { if (!(dead && mine === 1)) ws.send(m); });
    });
    await p.clock.install();
    await p.goto(app.srv.base);
    await signIn(p, 'alice');
    await p.clock.runFor(60000);
    assert.strictEqual(conns, 1, '正常连接不应被误判断线');
    dead = true;
    const { token } = await app.srv.login('bob');
    await app.srv.add(token, { title: '断线期间别人加的新闻' });
    for (let i = 0; i < 4; i++) { await p.clock.runFor(25000); await sleep(100); }
    await card(p, '断线期间别人加的新闻').waitFor();
    await online(p);
    assert.strictEqual(conns, 2);
  })],

  ['断线期间改的名称和成员，重连后同步', withApp(async (app) => {
    app.allow.push(/ERR_CONNECTION_REFUSED|WebSocket connection/);
    const p = await app.login('alice');
    await app.srv.stop();
    await p.locator('#conn-text', { hasText: '已断开' }).waitFor();
    await app.srv.start();
    const { token, user } = await app.srv.login('alice');
    await app.srv.req('/unlock', { method: 'POST', token, body: { password: 'admin888' } });
    await app.srv.req('/name', { method: 'POST', token, body: { brand: '新大标题' } });
    await app.srv.req('/members/' + user.id, { method: 'PATCH', token, body: { display_name: '新名字' } });
    await online(p);
    await p.locator('#brand-name', { hasText: '新大标题' }).waitFor();
    await p.locator('#me', { hasText: '新名字' }).waitFor();
  })],

  ['被别人改名后，自己的名字和“我”分组跟着更新', withApp(async (app) => {
    const [a, b] = await Promise.all([app.login('alice'), app.login('bob')]);
    await addTitle(b, '乙的条目一二三四');
    await unlock(a);
    a.once('dialog', (d) => d.accept('小李'));
    await a.locator('.member-item', { hasText: '@bob' }).locator('button', { hasText: '改名' }).click();
    await b.locator('.person-head', { hasText: '我（小李）' }).waitFor();
    assert.match(await b.locator('#me').innerText(), /小李/);
  })],

  ['同名成员不会被当成“我”，也不弹“和你重复”', withApp(async (app) => {
    const alice = await app.srv.login('alice');
    await app.srv.req('/unlock', { method: 'POST', token: alice.token, body: { password: 'admin888' } });
    await app.srv.req('/members', { method: 'POST', token: alice.token, body: { username: 'dave', display_name: '成员B', password: '123456' } });
    const dave = await app.srv.login('dave');
    const b = await app.login('bob');
    await app.srv.add(dave.token, { title: '同名成员添加的新闻' });
    await b.locator('.person-head').first().waitFor();
    assert.doesNotMatch(await b.locator('.person-head').innerText(), /我（/);
    await app.srv.add(alice.token, { title: '同名成员添加的新闻' });
    await b.locator('#toast', { hasText: '添加了与池中重复的新闻' }).waitFor();
    assert(await b.locator('#dup-modal').isHidden());
    const bob = await app.srv.login('bob');
    await app.srv.add(bob.token, { title: '乙自己的稿子' });
    await card(b, '乙自己的稿子').waitFor();
    await b.click('text=导出当天');
    assert.strictEqual((await b.inputValue('#export-text')).split('【成员B】').length - 1, 2);
  })],

  ['连续两次重复提示都能看到，提交标记的是对应那条', withApp(async (app) => {
    const b = await app.login('bob');
    await addTitle(b, '甲乙丙丁戊己');
    await addTitle(b, '春夏秋冬东西南北');
    const { token } = await app.srv.login('alice');
    const first = (await app.srv.add(token, { title: '甲乙丙丁戊己' })).item;
    await b.locator('#dup-modal .dup-title', { hasText: '甲乙丙丁戊己' }).waitFor();
    const second = (await app.srv.add(token, { title: '春夏秋冬东西南北' })).item;
    await waitFor(async () => (await b.locator('.item').count()) === 4, '两条都已到达');
    assert.match(await b.locator('#dup-list').innerText(), /甲乙丙丁戊己/);
    await b.click('#dup-submit');
    await b.locator('#dup-modal .dup-title', { hasText: '春夏秋冬东西南北' }).waitFor();
    await b.click('#dup-ignore');
    assert(await b.locator('#dup-modal').isHidden());
    await waitFor(async () => {
      const { items } = (await app.srv.req('/items', { token })).data;
      return items.find((x) => x.id === first.id).flagged && !items.find((x) => x.id === second.id).flagged;
    }, '只标记第一条');
  })],

  ['别人操作时，自己打开的 ⋯ 菜单不会被关掉', withApp(async (app) => {
    const b = await app.login('bob');
    await addTitle(b, '乙正在操作的条目');
    await card(b, '乙正在操作的条目').locator('.verify-head', { hasText: '其他来源' }).waitFor();
    await card(b, '乙正在操作的条目').locator('button.more').click();
    const { token } = await app.srv.login('alice');
    await app.srv.add(token, { title: '甲此时添加的别的内容' });
    await card(b, '甲此时添加的别的内容').waitFor();
    assert(await card(b, '乙正在操作的条目').locator('.menu-pop').isVisible());
    assert.strictEqual(await b.locator('.item.menu-open').count(), 1);
    await b.keyboard.press('Escape');
    assert.strictEqual(await b.locator('.menu-pop:visible').count(), 0);
  })],

  ['别人增删成员时，自己正在填的界面名称不丢', withApp(async (app) => {
    const a = await app.login('alice');
    await unlock(a);
    await a.fill('#brand-input', '还没保存的名字');
    const { token } = await app.srv.login('bob');
    await app.srv.req('/unlock', { method: 'POST', token, body: { password: 'admin888' } });
    await app.srv.req('/members', { method: 'POST', token, body: { username: 'dave', password: 'x' } });
    await a.locator('.member-item', { hasText: '@dave' }).waitFor();
    assert.strictEqual(await a.inputValue('#brand-input'), '还没保存的名字');
  })],

  ['较慢的旧响应不会覆盖实时收到的新状态', withApp(async (app) => {
    const [a, bob] = [await app.login('alice'), await app.srv.login('bob')];
    await addTitle(a, '状态会被两人先后修改');
    await a.locator('.verify-head', { hasText: '其他来源' }).waitFor();
    const { id } = (await app.srv.req('/items', { token: bob.token })).data.items[0];
    // 服务端已处理、但响应晚到
    const late = async (r) => { const res = await r.fetch(); await sleep(900); await r.fulfill({ response: res }); };
    await a.route(API + '/items/' + id, late);
    await a.locator('.item-badge').click();
    await a.locator('.item.status-done').waitFor();
    await app.srv.req('/items/' + id, { method: 'PATCH', token: bob.token, body: { status: 'skipped' } });
    await a.locator('.item.status-skipped').waitFor();
    await sleep(1100);
    assert.strictEqual(await a.locator('.item.status-skipped').count(), 1);
    await a.route(API + '/items', late);
    const loaded = a.waitForResponse((r) => r.url().endsWith('/items'));
    await unlock(a).catch(() => {});
    await loaded;
    await app.srv.add(bob.token, { title: '列表响应途中新加的' });
    await card(a, '列表响应途中新加的').waitFor();
    await sleep(1100);
    assert.strictEqual(await a.locator('.item').count(), 2);
  })],

  ['已被删除的条目不会因晚到的响应重新出现', withApp(async (app) => {
    app.allow.push(/404/);
    const [a, alice] = [await app.login('alice'), await app.srv.login('alice')];
    await a.route(API + '/items', async (r) => {
      if (r.request().method() !== 'POST') return r.continue();
      const res = await r.fetch(); await sleep(900); return r.fulfill({ response: res });
    });
    await a.fill('#add-title', '刚加入就被删掉的新闻');
    await a.click('#btn-add');
    await card(a, '刚加入就被删掉的新闻').waitFor();
    const { items } = (await app.srv.req('/items', { token: alice.token })).data;
    await app.srv.req('/items/' + items[0].id, { method: 'DELETE', token: alice.token });
    await a.locator('.empty').waitFor();
    await sleep(1300);
    assert.strictEqual(await a.locator('.item').count(), 0);
  })],

  ['清空的响应晚到时，清空之后新加的条目不会消失', withApp(async (app) => {
    const [a, bob] = [await app.login('alice'), await app.srv.login('bob')];
    await addTitle(a, '清空之前的条目内容');
    await unlock(a);
    await a.route(API + '/items', async (r) => {
      if (r.request().method() !== 'DELETE') return r.continue();
      const res = await r.fetch(); await sleep(900); return r.fulfill({ response: res });
    });
    a.once('dialog', (d) => d.accept());
    await a.click('#btn-clear-items');
    await a.locator('.empty').waitFor({ state: 'attached' });
    await app.srv.add(bob.token, { title: '清空之后新加的消息' });
    await a.locator('#toast', { hasText: '已清空本池记录' }).waitFor();
    assert.strictEqual(await card(a, '清空之后新加的消息').count(), 1);
  })],

  ['以 # 开头的话题文字可以拖入', withApp(async (app) => {
    const p = await app.login('alice');
    await drop(p, { 'text/plain': '#突发# 某地发生重大事件' });
    await card(p, '#突发# 某地发生重大事件').waitFor();
    await drop(p, { 'text/uri-list': '# 注释\r\nhttps://example.com/dropped-link-for-tonight' });
    await card(p, 'dropped link for tonight').waitFor();
  })],

  ['复制失败时如实提示', withApp(async (app) => {
    const p = await app.login('alice');
    await addTitle(p, '要复制的条目');
    await p.evaluate(() => {
      Object.defineProperty(navigator, 'clipboard', { value: undefined });
      document.execCommand = () => false;
    });
    await menu(p, '要复制的条目', '复制标题');
    await p.locator('#toast', { hasText: '复制失败' }).waitFor();
  })],

  ['旧数据里的特殊链接：只有网页链接可点', withApp(async (app) => {
    const { token } = await app.srv.login('bob');
    await app.srv.add(token, { title: '链接内容不是网址', url: 'javascript:void(0)' });
    await app.srv.add(token, { title: '正常网址的新闻条目', url: 'https://example.com/ok' });
    const p = await app.login('alice');
    await card(p, '正常网址的新闻条目').locator('.item-link').waitFor();
    assert.strictEqual(await card(p, '链接内容不是网址').locator('.item-link').count(), 0);
  })],

  ['标题仍是链接的条目可以从菜单核查并取回正文', withApp(async (app) => {
    const url = 'https://x.com/someone/status/999';
    const { token } = await app.srv.login('bob');
    await app.srv.add(token, { title: url, url });
    const p = await app.login('alice');
    await menu(p, url, '核查真伪');
    await card(p, '推文正文内容').waitFor();
  }, { NEWS_POOL_SOCIAL_STUB: JSON.stringify({ text: '推文正文内容' }) })],

  ['批量移动中途失败时，已移动的立刻显示在新日期', withApp(async (app) => {
    app.allow.push(/500/);
    const { token } = await app.srv.login('alice');
    const ids = [];
    for (const t of ['第一条稿件', '另外的消息']) ids.push((await app.srv.add(token, { title: t })).item.id);
    const p = await app.login('alice');
    await card(p, '另外的消息').waitFor();
    await p.route(API + '/items/' + ids[1], (r) => r.fulfill({ status: 500, json: { error: '服务器内部错误' } }));
    // 不依赖实时推送，单独验证页面自己的刷新
    await p.evaluate(() => { state.ws.onmessage = null; });
    await p.click('text=未播全部移动…');
    await p.fill('#move-date', '2032-03-04');
    await p.click('#move-confirm');
    await p.locator('#move-error', { hasText: '服务器内部错误' }).waitFor();
    assert.strictEqual(await p.locator('.day[data-date="2032-03-04"] .item').count(), 1);
  })],

  ['刷新时服务临时出错，不会丢掉登录', withApp(async (app) => {
    app.allow.push(/503/);
    const p = await app.login('alice');
    let fail = true;
    await p.route(API + '/me', (r) => (fail ? r.fulfill({ status: 503, body: '' }) : r.continue()));
    await p.reload();
    await sleep(600);
    fail = false;
    await online(p);
    assert(await p.evaluate(() => localStorage.getItem('np_token')));
  })],

  ['页面开过零点，默认播出日期跟着变；手动选的日期不动', withApp(async (app) => {
    const p = await app.open();
    await p.clock.install({ time: new Date(2030, 0, 1, 23, 59, 0) });
    await p.goto(app.srv.base);
    await signIn(p, 'alice');
    assert.strictEqual(await p.inputValue('#add-date'), '2030-01-01');
    await p.clock.runFor(90000);
    assert.strictEqual(await p.inputValue('#add-date'), '2030-01-02');
    await p.fill('#add-date', '2030-02-01');
    await p.clock.runFor(24 * 3600 * 1000 / 200);
    assert.strictEqual(await p.inputValue('#add-date'), '2030-02-01');
  })]
];

(async () => {
  await launch();
  let failed;
  try { failed = await runCases('前端回归', cases, 4); } finally { await close(); }
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
