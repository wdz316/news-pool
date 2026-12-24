'use strict';

// 显示测试：文字和图标看得清（对比度）、手机宽度下统计内容不被截断。
// 截图输出到 dist/test-shots/visual-*.png。运行：node verify/visual.cjs [用例名片段]

const assert = require('assert');
const { runCases } = require('./helpers.cjs');
const { launch, close, withApp, shot } = require('./browser-helpers.cjs');

const THEMES = ['classic', 'warm', 'oled', 'print', 'crt', 'soft', 'luxury', 'blueprint', 'riso', 'zaxis', 'neon'];

/** 用页面自己的切换功能换主题 */
const setTheme = (page, key) => page.evaluate((k) => { applyTheme(k); }, key);

/** 页面内的对比度计算（WCAG 相对亮度） */
const installTools = (page) => page.evaluate(() => {
  const lum = (c) => {
    const [r, g, b] = c.map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  window.contrast = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((m, n) => n - m); return (x + 0.05) / (y + 0.05); };
  const parse = (s) => { const n = s.match(/[\d.]+/g).map(Number); return n.length < 4 ? [...n, 1] : n; };
  const over = (top, under) => under.map((u, i) => top[i] * top[3] + u * (1 - top[3]));
  /** 文字颜色与它实际背后底色（逐层叠加半透明背景）的对比度 */
  window.textContrast = (el) => {
    const layers = [];
    for (let e = el; e; e = e.parentElement) {
      const style = getComputedStyle(e);
      const flat = /^linear-gradient\((rgba?\([^)]+\)), \1\)$/.exec(style.backgroundImage); // 纯色叠层
      const c = parse(style.backgroundColor);
      if (flat) layers.push(parse(flat[1]));
      layers.push(c);
      if (c[3] === 1) break;
    }
    const bg = layers.reverse().reduce((under, c) => over(c, under), [255, 255, 255]);
    return window.contrast(over(parse(getComputedStyle(el).color), bg), bg);
  };
  /** 截图右侧区域里，与底色反差最大的像素（即图标线条） */
  window.iconContrast = async (base64, width) => {
    const img = new Image();
    img.src = 'data:image/png;base64,' + base64;
    await img.decode();
    const c = document.createElement('canvas');
    c.width = img.width; c.height = img.height;
    const g = c.getContext('2d');
    g.drawImage(img, 0, 0);
    // 去掉边框，只取日期框右端放图标的部分
    const d = g.getImageData(img.width - width, 8, width - 8, img.height - 16).data;
    const count = new Map();
    for (let i = 0; i < d.length; i += 4) { const k = d[i] + ',' + d[i + 1] + ',' + d[i + 2]; count.set(k, (count.get(k) || 0) + 1); }
    const bg = [...count].sort((a, b) => b[1] - a[1])[0][0].split(',').map(Number);
    return Math.max(...[...count.keys()].map((k) => window.contrast(k.split(',').map(Number), bg)));
  };
});

const cases = [
  ['外观弹窗：任何主题下每张色卡的名称和说明都看得清', withApp(async (app) => {
    const p = await app.login('alice');
    await p.addStyleTag({ content: '*{transition:none!important}' });
    await installTools(p);
    const bad = [];
    for (const current of THEMES) {
      await setTheme(p, current);
      await p.click('#btn-theme');
      if (['classic', 'neon'].includes(current)) await shot(p, 'visual-theme-modal-' + current);
      const found = await p.evaluate(() => [...document.querySelectorAll('.theme-swatch')].map((s) => ({
        key: s.dataset.theme,
        name: window.textContrast(s.querySelector('.sw-name')),
        note: window.textContrast(s.querySelector('small'))
      })));
      assert.strictEqual(found.length, THEMES.length);
      for (const f of found) {
        if (f.name < 4.5 || f.note < 3) bad.push(current + ' 下的 ' + f.key + '：名称 ' + f.name.toFixed(2) + '，说明 ' + f.note.toFixed(2));
      }
      await p.click('#theme-close');
    }
    assert.deepStrictEqual(bad, []);
  })],

  ['日期框：每个主题下日历图标都看得清', withApp(async (app) => {
    const p = await app.login('alice');
    await p.addStyleTag({ content: '*{transition:none!important}' });
    await installTools(p);
    const bad = [];
    for (const current of THEMES) {
      await setTheme(p, current);
      const png = await p.locator('#add-date').screenshot();
      const c = await p.evaluate(([b, w]) => window.iconContrast(b, w), [png.toString('base64'), 40]);
      if (['oled', 'crt', 'blueprint', 'neon'].includes(current)) await shot(p, 'visual-date-' + current);
      if (c < 3) bad.push(current + '：' + c.toFixed(2));
    }
    assert.deepStrictEqual(bad, []);
  })],

  ...[390, 1440].map((width) => ['统计月历 ' + width + '：人名和数字' + (width === 390 ? '完整显示' : '仍是单行'), withApp(async (app) => {
    const { token } = await app.srv.login('alice');
    const bob = await app.srv.login('bob');
    await app.srv.req('/unlock', { method: 'POST', token, body: { password: 'admin888' } });
    await app.srv.req('/members/' + bob.user.id, { method: 'PATCH', token, body: { display_name: '晚间新闻主播小李' } });
    const adds = [];
    for (let i = 0; i < 12; i++) adds.push(app.srv.add(token, { title: '甲的第' + i + '条稿子' }), app.srv.add(bob.token, { title: '乙的第' + i + '条稿子' }));
    const items = (await Promise.all(adds)).map((r) => r.item);
    await Promise.all(items.slice(0, 20).map((it) => app.srv.req('/items/' + it.id, { method: 'PATCH', token, body: { status: 'done' } })));

    const p = await app.login('alice', { viewport: { width, height: 844 } });
    await p.locator('.item').nth(23).waitFor();
    await p.click('#btn-stats');
    const rows = p.locator('.stats-cell.has-items .stats-row');
    assert.deepStrictEqual((await rows.allInnerTexts()).map((t) => t.replace(/\s+/g, ' ')).sort(), ['成员A 12/20', '晚间新闻主播小李 12/0']);
    await p.locator('.stats-cell.has-items').scrollIntoViewIfNeeded();
    await shot(p, 'visual-stats-' + width);
    const m = await p.evaluate(() => ({
      page: document.documentElement.scrollWidth,
      grid: document.querySelector('#stats-grid').scrollWidth - document.querySelector('#stats-grid').clientWidth,
      cells: [...document.querySelectorAll('.stats-cell')].filter((c) => c.scrollWidth > c.clientWidth || c.scrollHeight > c.clientHeight).length,
      columns: new Set([...document.querySelectorAll('.stats-cell')].map((c) => Math.round(c.getBoundingClientRect().width))).size,
      rows: [...document.querySelectorAll('.stats-row')].map((r) => {
        const range = document.createRange();
        const text = r.firstChild;
        const s = text.data;
        range.setStart(text, s.lastIndexOf(' ') + 1);
        range.setEnd(text, s.length);
        return { cut: r.scrollWidth > r.clientWidth, numberLines: range.getClientRects().length, height: r.clientHeight };
      })
    }));
    assert(m.page <= width, '页面横向溢出');
    assert(m.grid <= 0, '月历横向溢出');
    assert(m.columns <= 2, '各列宽度应一致');
    if (width === 390) {
      assert.strictEqual(m.cells, 0, '有日期格内容被截断');
      for (const r of m.rows) { assert.strictEqual(r.cut, false, '人名或数字被截断'); assert.strictEqual(r.numberLines, 1, '数字被拆成两行'); }
    } else {
      for (const r of m.rows) assert(r.height < 20, '桌面布局不应变成多行');
    }
  })])
];

(async () => {
  await launch();
  let failed;
  try { failed = await runCases('显示', cases, 4); } finally { await close(); }
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
