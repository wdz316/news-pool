'use strict';

// 浏览器测试公用工具：用本机已装的 Edge / Chrome（不下载浏览器）。
// 每个页面都会收集控制台错误、未捕获异常和非预期的 4xx/5xx，结束时统一断言为空。

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright-core');
const { ROOT, createServer } = require('./helpers.cjs');

const SHOTS = path.join(ROOT, 'dist', 'test-shots');
let browser;

async function launch() {
  const channels = process.env.TEST_BROWSER ? [process.env.TEST_BROWSER] : ['msedge', 'chrome'];
  const errors = [];
  for (const channel of channels) {
    try { browser = await chromium.launch({ channel, headless: true }); return; } catch (e) { errors.push(e.message.split('\n')[0]); }
  }
  throw new Error('没有找到可用的 Edge / Chrome，浏览器测试无法运行：' + errors.join('；'));
}

/** 给用例准备服务和页面工厂，结束后检查页面错误并清理 */
function withApp(fn, env) {
  return async () => {
    const srv = await createServer(env);
    const contexts = [];
    const problems = [];
    const app = { srv, allow: [] }; // allow：本用例预期会出现的错误（正则）
    app.open = async (options = {}) => {
      const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN', ...options });
      contexts.push(ctx);
      const page = await ctx.newPage();
      page.setDefaultTimeout(8000);
      page.on('pageerror', (e) => problems.push('未捕获异常: ' + e.message));
      page.on('console', (m) => { if (m.type() === 'error') problems.push('控制台: ' + m.text() + ' ' + m.location().url); });
      page.on('response', (r) => { if (r.status() >= 400) problems.push('HTTP ' + r.status() + ' ' + r.request().method() + ' ' + r.url()); });
      return page;
    };
    app.login = async (username, options) => {
      const page = await app.open(options);
      await page.goto(srv.base);
      await signIn(page, username);
      return page;
    };
    try {
      await srv.start();
      await fn(app);
      // 浏览器会自动请求 favicon；项目没有该文件时由 SPA 兜底返回 200，不需要豁免
      assert.deepStrictEqual(problems.filter((p) => !app.allow.some((re) => re.test(p))), [], '页面出现非预期错误');
    } finally {
      for (const c of contexts) await c.close();
      await srv.dispose();
    }
  };
}

async function signIn(page, username, password = '123456') {
  await page.fill('#login-username', username);
  await page.fill('#login-password', password);
  await page.click('#login-form button[type=submit]');
  await page.locator('#conn-text', { hasText: '已连接' }).waitFor();
}

const card = (page, title) => page.locator('.item').filter({ has: page.locator('.item-title', { hasText: title }) });

async function menu(page, title, label) {
  await card(page, title).locator('button.more').click();
  await card(page, title).locator('.menu-item', { hasText: label }).click();
}

async function addTitle(page, title, note) {
  await page.fill('#add-title', title);
  if (note) await page.fill('#add-note', note);
  await page.click('#btn-add');
  await card(page, title).first().waitFor();
}

async function shot(page, name) {
  fs.mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS, name + '.png'), animations: 'disabled' });
}

module.exports = { SHOTS, launch, close: () => browser && browser.close(), withApp, signIn, card, menu, addTitle, shot };
