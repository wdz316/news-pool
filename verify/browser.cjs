'use strict';

// 浏览器端到端测试：真实服务 + 真实 Edge/Chrome，走完主要用户流程。
// 运行：node verify/browser.cjs [用例名片段]

const assert = require('assert');
const fs = require('fs');
const { runCases, waitFor } = require('./helpers.cjs');
const { launch, close, withApp, signIn, card, menu, addTitle, shot } = require('./browser-helpers.cjs');

const text = (page, sel) => page.locator(sel).innerText();

const cases = [
  ['登录：错误密码提示、刷新保持登录、退出后不能再进', withApp(async (app) => {
    app.allow.push(/401/);
    const p = await app.open();
    await p.goto(app.srv.base);
    await p.fill('#login-username', 'alice');
    await p.fill('#login-password', 'wrong');
    await p.keyboard.press('Enter');
    await p.locator('#login-error', { hasText: '账号或密码错误' }).waitFor();
    assert(await p.locator('#app-view').isHidden());
    await signIn(p, 'alice');
    assert.match(await text(p, '#me'), /成员A/);
    await p.locator('.empty', { hasText: '还没有新闻' }).waitFor();
    await p.reload();
    await p.locator('#conn-text', { hasText: '已连接' }).waitFor();
    const token = await p.evaluate(() => localStorage.getItem('np_token'));
    await p.click('#btn-logout');
    await p.locator('#login-view').waitFor();
    await waitFor(async () => (await app.srv.req('/me', { token })).status === 401, '服务端会话失效');
    await p.reload();
    await p.locator('#login-view').waitFor();
    assert(await p.locator('#app-view').isHidden());
  })],

  ['三人协作：实时出现、在线人数、同链接弹窗、提交后全员提醒', withApp(async (app) => {
    const [a, b, c] = await Promise.all(['alice', 'bob', 'carol'].map((u) => app.login(u)));
    for (const p of [a, b, c]) await p.locator('#online', { hasText: '在线 3 人' }).waitFor();
    await a.fill('#add-url', 'https://news.example.com/big-story-of-today?id=7&utm_source=x');
    await a.press('#add-url', 'Enter');
    for (const p of [a, b, c]) await card(p, 'big story of today').waitFor();
    await b.fill('#add-url', 'https://news.example.com/big-story-of-today?id=7&fbclid=y');
    await b.click('#btn-add');
    await b.locator('#dup-modal .dup-meta', { hasText: '「成员A」已添加 · 待播 · 相同链接' }).waitFor();
    await a.locator('#dup-heading', { hasText: '别人加了和你重复的新闻' }).waitFor();
    assert(await c.locator('#dup-modal').isHidden());
    await shot(b, 'duplicate-dialog');
    await b.click('#dup-submit');
    for (const p of [a, b, c]) await p.locator('.chip.flag').waitFor();
    await a.click('#dup-ignore');
    assert(await a.locator('#dup-modal').isHidden());
    await a.locator('.filter[data-filter=flagged]').click();
    assert.strictEqual(await a.locator('.item').count(), 1);
  })],

  ['三人同时添加同一条：不丢数据，后到的都有重复提示', withApp(async (app) => {
    const pages = await Promise.all(['alice', 'bob', 'carol'].map((u) => app.login(u)));
    await Promise.all(pages.map((p) => p.fill('#add-title', '同一时间提交的突发新闻')));
    await Promise.all(pages.map((p) => p.click('#btn-add')));
    for (const p of pages) await waitFor(async () => (await p.locator('.item').count()) === 3, '三端都看到 3 条');
    const { token } = await app.srv.login('alice');
    assert.strictEqual((await app.srv.req('/items', { token })).data.items.length, 3);
    const shown = await waitFor(async () => {
      const n = (await Promise.all(pages.map((p) => p.locator('#dup-modal').isVisible()))).filter(Boolean).length;
      return n >= 2 && n;
    }, '后添加的两人看到重复弹窗');
    assert(shown >= 2);
  })],

  ['条目操作：已播、略过、改标题、备注链接、移动、删除，另一端同步', withApp(async (app) => {
    const [a, b] = await Promise.all([app.login('alice'), app.login('bob')]);
    await addTitle(b, '需要处理的消息', '背景 https://example.com/bg。');
    await card(a, '需要处理的消息').locator('.item-badge').click();
    await card(b, '需要处理的消息').locator('.item-done', { hasText: '成员A 已播出' }).waitFor();
    await card(b, '需要处理的消息').locator('.item-badge').click();
    await a.locator('.item.status-pending').waitFor();
    assert.strictEqual(await a.locator('.note-link').getAttribute('href'), 'https://example.com/bg');
    b.once('dialog', (d) => d.accept('改过的标题内容'));
    await menu(b, '需要处理的消息', '改标题');
    await card(a, '改过的标题内容').waitFor();
    await menu(b, '改过的标题内容', '改备注');
    await b.fill('#note-text', '<b>新备注</b>');
    await b.click('#note-save');
    await a.locator('.item-note', { hasText: '<b>新备注</b>' }).waitFor();
    await menu(b, '改过的标题内容', '移动日期');
    await b.fill('#move-date', '2030-01-02');
    await b.click('#move-confirm');
    await a.locator('.day[data-date="2030-01-02"] .item').waitFor();
    await menu(b, '改过的标题内容', '略过');
    await a.locator('.item.status-skipped').waitFor();
    await a.locator('.filter[data-filter=pending]').click();
    await a.locator('.empty', { hasText: '这一类暂时没有条目' }).waitFor();
    b.once('dialog', (d) => d.accept());
    await menu(b, '改过的标题内容', '删除');
    await a.locator('.empty', { hasText: '还没有新闻' }).waitFor();
  })],

  ['权限：普通成员看不到别人条目的删除，批量移动只动自己的', withApp(async (app) => {
    const [a, b] = await Promise.all([app.login('alice'), app.login('bob')]);
    await addTitle(a, '甲添加的独家消息');
    await addTitle(b, '乙准备的天气预报');
    await card(b, '甲添加的独家消息').locator('button.more').click();
    assert.strictEqual(await card(b, '甲添加的独家消息').locator('.menu-item', { hasText: '删除' }).count(), 0);
    await b.keyboard.press('Escape');
    await b.click('text=未播全部移动…');
    await b.locator('#move-desc', { hasText: '将移动 1 条' }).waitFor();
    await b.fill('#move-date', '2031-02-03');
    await b.click('#move-confirm');
    await a.locator('.day[data-date="2031-02-03"] .item').waitFor();
    assert.strictEqual(await a.locator('.day[data-date="2031-02-03"] .item').count(), 1);
    a.once('dialog', (d) => d.accept());
    await menu(a, '乙准备的天气预报', '删除');
    await waitFor(async () => (await b.locator('.item').count()) === 1, '管理员删除后同步');
  })],

  ['成员模式：错误密码、增删成员、改名、改界面名、清空', withApp(async (app) => {
    app.allow.push(/401|409/);
    const [a, b] = await Promise.all([app.login('alice'), app.login('bob')]);
    await addTitle(b, '乙的一条普通新闻');
    await a.click('#btn-members');
    await a.fill('#unlock-pw', 'nope');
    await a.click('#btn-unlock');
    // 管理密码输错只提示，不能把人踢回登录页
    await a.locator('#unlock-error', { hasText: '管理密码错误' }).waitFor();
    assert(await a.locator('#app-view').isVisible());
    await a.fill('#unlock-pw', 'admin888');
    await a.press('#unlock-pw', 'Enter');
    await a.locator('#members-box').waitFor();
    await a.fill('#m-user', 'dave');
    await a.fill('#m-name', '成员D');
    await a.fill('#m-pw', 'dave-pass');
    await a.click('#btn-add-member');
    await a.locator('.member-item', { hasText: '@dave' }).waitFor();
    await a.fill('#m-user', 'dave');
    await a.fill('#m-pw', 'x');
    await a.click('#btn-add-member');
    await a.locator('#member-error', { hasText: '该账号已存在' }).waitFor();
    a.once('dialog', (d) => d.accept('小李'));
    await a.locator('.member-item', { hasText: '@bob' }).locator('button', { hasText: '改名' }).click();
    await b.locator('.person-head', { hasText: '小李' }).waitFor();
    await a.fill('#brand-input', '晚间新闻台');
    await a.fill('#pool-name-input', '今日待播');
    await a.click('#btn-save-poolname');
    await b.locator('#brand-name', { hasText: '晚间新闻台' }).waitFor();
    await shot(a, 'members');
    a.once('dialog', (d) => d.accept());
    await a.locator('.member-item', { hasText: '@dave' }).locator('button', { hasText: '删除' }).click();
    await waitFor(async () => (await a.locator('.member-item', { hasText: '@dave' }).count()) === 0, '成员已删除');
    a.once('dialog', (d) => d.accept());
    await a.click('#btn-clear-items');
    await b.locator('.empty', { hasText: '还没有新闻' }).waitFor();
  })],

  ['服务重启：数据、登录、名称都在，自动重连并补上断线期间的改动', withApp(async (app) => {
    app.allow.push(/ERR_CONNECTION_REFUSED|WebSocket connection/);
    const [a, b] = await Promise.all([app.login('alice'), app.login('bob')]);
    await addTitle(a, '重启前加入的新闻', '重启前的备注');
    await card(b, '重启前加入的新闻').locator('.item-badge').click();
    await a.locator('.item-done', { hasText: '成员B' }).waitFor();
    await app.srv.stop();
    await a.locator('#conn-text', { hasText: '已断开' }).waitFor();
    await a.fill('#add-title', '断线时写的内容');
    await a.click('#btn-add');
    await a.locator('#toast', { hasText: '网络错误' }).waitFor();
    assert.strictEqual(await a.inputValue('#add-title'), '断线时写的内容');
    await app.srv.start();
    const carol = await app.srv.login('carol');
    await app.srv.add(carol.token, { title: '重连空档里别人加的' });
    for (const p of [a, b]) {
      await p.locator('#conn-text', { hasText: '已连接' }).waitFor({ timeout: 15000 });
      await card(p, '重连空档里别人加的').waitFor();
      await card(p, '重启前加入的新闻').locator('.item-done', { hasText: '成员B' }).waitFor();
    }
    await a.click('#btn-add');
    await card(b, '断线时写的内容').waitFor();
    await a.reload();
    await a.locator('.item-note', { hasText: '重启前的备注' }).waitFor();
  })],

  ['核查：自动核查、展开明细、结果里的链接再加入会提示重复', withApp(async (app) => {
    const [a, b] = await Promise.all([app.login('alice'), app.login('bob')]);
    await addTitle(a, '一条需要核对来源的消息');
    await b.locator('.verify-head', { hasText: '其他来源 2 条' }).click();
    assert.strictEqual(await b.locator('.verify-row').first().getAttribute('href'), 'https://news-a.example/story');
    await b.fill('#add-url', 'https://news-a.example/story');
    await b.click('#btn-add');
    await b.locator('.dup-meta', { hasText: '出现在该条的核查结果中' }).waitFor();
  })],

  ['导出、统计跳转、外观记忆', withApp(async (app) => {
    const a = await app.login('alice');
    await addTitle(a, '导出清单里的新闻', '第一行\n第二行');
    await a.click('text=导出当天');
    assert.match(await a.inputValue('#export-text'), /【成员A】\n {2}☐ 导出清单里的新闻\n {5}📝 第一行/);
    const [dl] = await Promise.all([a.waitForEvent('download'), a.click('#export-download')]);
    assert.match(dl.suggestedFilename(), /^新闻清单-\d{4}-\d\d-\d\d\.txt$/);
    assert.match(fs.readFileSync(await dl.path(), 'utf8'), /导出清单里的新闻/);
    await a.click('#export-close');
    await a.click('#btn-stats');
    await a.locator('#stats-summary', { hasText: '准备 1 条 · 已播 0 条' }).waitFor();
    await shot(a, 'stats');
    await a.click('.stats-cell.has-items');
    await a.locator('.day.day-flash').waitFor();
    await a.click('#btn-theme');
    await a.click('.theme-swatch[data-theme=neon]');
    await a.click('#theme-close');
    await a.reload();
    await card(a, '导出清单里的新闻').waitFor();
    assert.strictEqual(await a.getAttribute('html', 'data-theme'), 'neon');
    await shot(a, 'theme-neon');
  })],

  ['粘贴与拖拽加入', withApp(async (app) => {
    const a = await app.login('alice');
    const send = (type, data) => a.evaluate(([t, d]) => {
      const dt = new DataTransfer();
      for (const [k, v] of Object.entries(d)) dt.setData(k, v);
      document.body.dispatchEvent(t === 'paste'
        ? new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })
        : new DragEvent(t, { dataTransfer: dt, bubbles: true, cancelable: true }));
    }, [type, data]);
    await send('paste', { 'text/plain': 'https://example.com/pasted-story-for-tonight' });
    assert.strictEqual(await a.inputValue('#add-url'), 'https://example.com/pasted-story-for-tonight');
    await a.press('#add-url', 'Enter');
    await card(a, 'pasted story for tonight').waitFor();
    await send('drop', { 'text/plain': '从群里拖进来的一段文字' });
    await card(a, '从群里拖进来的一段文字').waitFor();
  })],

  ...[390, 1440].map((width) => ['布局 ' + width + '：无横向溢出，按钮点得到，弹窗在屏幕内', withApp(async (app) => {
    const a = await app.login('alice', { viewport: { width, height: 844 } });
    await addTitle(a, '很长的标题'.repeat(20), 'https://example.com/' + 'verylongpath'.repeat(20));
    await addTitle(a, 'LongWordWithoutAnySpace'.repeat(12));
    const fits = async (what) => {
      const w = await a.evaluate(() => document.documentElement.scrollWidth);
      assert(w <= width, what + ' 横向溢出：' + w);
    };
    await a.locator('.verify-head').first().click();
    const themes = ['classic', 'warm', 'oled', 'print', 'crt', 'soft', 'luxury', 'blueprint', 'riso', 'zaxis', 'neon'];
    for (const t of themes) {
      await a.evaluate((k) => { if (k === 'classic') delete document.documentElement.dataset.theme; else document.documentElement.dataset.theme = k; }, t);
      await fits('主题 ' + t);
      await a.locator('button.more').last().click();
      await a.locator('.menu-pop:visible .menu-item').last().click({ trial: true });
      await a.keyboard.press('Escape');
    }
    await a.evaluate(() => { delete document.documentElement.dataset.theme; });
    await a.evaluate(() => window.scrollTo(0, 0));
    await shot(a, 'list-' + width);
    for (const [open, card_, shut] of [['#btn-stats', '#stats-modal', '#stats-close'], ['#btn-theme', '#theme-modal', '#theme-close'], ['#btn-members', '#members-modal', '#members-close']]) {
      await a.click(open);
      const box = await a.locator(card_ + ' .modal-card').boundingBox();
      assert(box.x >= 0 && box.x + box.width <= width, card_ + ' 超出屏幕');
      await fits(card_);
      await shot(a, card_.slice(1) + '-' + width);
      await a.click(shut);
    }
  })])
];

(async () => {
  await launch();
  let failed;
  try { failed = await runCases('浏览器流程', cases, 4); } finally { await close(); }
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
