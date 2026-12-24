'use strict';

// 测试公用工具：每个用例用独立的空闲端口 + 临时数据目录启动真实服务，
// 不碰 data/ 里的真实数据，也不访问外网。

const { spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const WebSocket = require('ws');

const ROOT = path.join(__dirname, '..');
const POOL = '/api/pool/demo';
const SEARCH_STUB = JSON.stringify([
  { title: '其他来源报道 A', url: 'https://news-a.example/story', source: 'news-a.example', snippet: '摘要 A' },
  { title: '其他来源报道 B', url: 'https://news-b.example/story', source: 'news-b.example', snippet: '摘要 B' }
]);

// 测试进程无论怎么结束，都不留下自己启动的服务
const children = new Set();
process.on('exit', () => { for (const c of children) c.kill('SIGKILL'); });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, label, timeoutMs = 10000) {
  const end = Date.now() + timeoutMs;
  let last;
  for (;;) {
    try { const v = await fn(); if (v) return v; } catch (e) { last = e; }
    if (Date.now() > end) throw new Error('等待超时：' + label + (last ? '（' + last.message + (last.cause ? '：' + last.cause.message : '') + '）' : ''));
    await sleep(40);
  }
}

/** 不用系统分配的端口：有的机器会分到 10080 等被 fetch / 浏览器禁用的端口（最大为 10080） */
async function freePort() {
  for (;;) {
    const port = 20000 + Math.floor(Math.random() * 40000);
    const free = await new Promise((resolve) => {
      const s = net.createServer();
      s.on('error', () => resolve(false));
      s.listen(port, '127.0.0.1', () => s.close(() => resolve(true)));
    });
    if (free) return port;
  }
}

/** 启动真实服务；同一个对象可以 stop() 后再 start()，端口和数据目录不变 */
async function createServer(env = {}, prepare) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'newspool-test-'));
  if (prepare) prepare(dataDir);
  const port = await freePort();
  const srv = { port, dataDir, base: 'http://127.0.0.1:' + port, log: '', child: null };

  srv.spawn = () => {
    const child = spawn(process.execPath, [path.join(ROOT, 'src', 'server.js')], {
      env: {
        ...process.env,
        HOST: '127.0.0.1',
        PORT: String(port),
        NEWS_POOL_BRAND: '',
        NEWS_POOL_DATA_DIR: dataDir,
        NEWS_POOL_DISABLE_FETCH: '1',
        NEWS_POOL_SEARCH_STUB: SEARCH_STUB,
        NEWS_POOL_SOCIAL_STUB: '',
        ...env
      },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    children.add(child);
    child.on('exit', () => children.delete(child));
    child.stdout.on('data', (d) => { srv.log += d; });
    child.stderr.on('data', (d) => { srv.log += d; });
    child.exited = new Promise((r) => child.on('exit', (code) => r(code)));
    srv.child = child;
    return child;
  };
  srv.start = async () => {
    const child = srv.spawn();
    await waitFor(async () => {
      if (child.exitCode !== null) throw new Error('服务已退出：' + srv.log);
      return (await fetch(srv.base + '/')).ok;
    }, '服务启动', 20000);
  };
  // 直接结束进程，等同于用户关掉黑窗口
  srv.stop = async () => {
    if (srv.child && srv.child.exitCode === null && srv.child.signalCode === null) {
      srv.child.kill('SIGKILL');
      await srv.child.exited;
    }
  };
  srv.dispose = async () => {
    await srv.stop();
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  };
  srv.req = async (p, { method = 'GET', token, body } = {}) => {
    const headers = {};
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (token) headers.authorization = 'Bearer ' + token;
    const res = await fetch(srv.base + POOL + p, {
      method, headers, body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15000)
    });
    return { status: res.status, data: await res.json().catch(() => null) };
  };
  srv.login = async (username, password = '123456') => {
    const r = await srv.req('/login', { method: 'POST', body: { username, password } });
    if (r.status !== 200) throw new Error('登录失败：' + username);
    return r.data;
  };
  srv.add = async (token, body) => (await srv.req('/items', { method: 'POST', token, body })).data;
  srv.ws = async (token) => {
    const ws = new WebSocket('ws://127.0.0.1:' + port + '/ws/pool/demo?token=' + token);
    ws.events = [];
    ws.on('message', (b) => ws.events.push(JSON.parse(b.toString())));
    ws.on('error', () => { /* 由 close 事件体现 */ });
    await waitFor(() => ws.events.some((e) => e.type === 'snapshot'), 'WebSocket 快照');
    return ws;
  };
  return srv;
}

/** 本地假网站，代替外网 */
async function withSite(handler, fn, host = '127.0.0.1') {
  const site = http.createServer(handler);
  const port = await freePort();
  await new Promise((r) => site.listen(port, host, r));
  try { await fn('http://127.0.0.1:' + port); } finally { site.closeAllConnections(); site.close(); }
}

/** 限流并行跑用例；任何一个失败都会以非 0 退出，不重试、不跳过 */
async function runCases(suite, cases, limit = 5) {
  const only = process.argv[2];
  const queue = cases.filter(([name]) => !only || name.includes(only));
  if (!queue.length) { console.error('没有匹配的用例：' + only); process.exit(1); }
  const total = queue.length;
  let failed = 0;
  const worker = async () => {
    for (;;) {
      const next = queue.shift();
      if (!next) return;
      const started = Date.now();
      try {
        await next[1]();
        console.log('  PASS  ' + next[0] + '  (' + (Date.now() - started) + 'ms)');
      } catch (e) {
        failed++;
        console.log('  FAIL  ' + next[0] + '\n        ' + String((e && e.stack) || e).split('\n').slice(0, 9).join('\n        '));
      }
    }
  };
  await Promise.all(Array.from({ length: limit }, worker));
  console.log(suite + ' 结果: ' + (total - failed) + '/' + total + ' 通过');
  return failed;
}

module.exports = { ROOT, POOL, sleep, waitFor, freePort, createServer, withSite, runCases };
