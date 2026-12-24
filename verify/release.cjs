'use strict';

// 发布脚本测试：完全在临时目录里进行。
// 所有 https://github.com/ 地址都被改写到本地假远程，gh 换成只记录参数的假程序，不会碰真实 GitHub。
// 运行：node verify/release.cjs [用例名片段]

const assert = require('assert');
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ROOT, runCases } = require('./helpers.cjs');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'newspool-release-'));
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

// 假 gh：复制一份 node 并改名，用预加载脚本接管（Windows 上不经 shell 只能执行 .exe）
const bin = path.join(tmp, 'bin');
fs.mkdirSync(bin);
fs.copyFileSync(process.execPath, path.join(bin, process.platform === 'win32' ? 'gh.exe' : 'gh'));
const stub = path.join(tmp, 'gh-stub.cjs');
fs.writeFileSync(stub, `
if (/^gh(\\.exe)?$/.test(require('path').basename(process.execPath))) {
  require('fs').appendFileSync(process.env.FAKE_GH_LOG, JSON.stringify([require('path').basename(process.argv[1]), ...process.argv.slice(2)]) + '\\n');
  process.exit(0);
}`);

const slash = (p) => p.replace(/\\/g, '/');

function project(name) {
  const base = path.join(tmp, name);
  const dir = path.join(base, 'work');
  const remote = path.join(base, 'remote', 'example', 'demo.git');
  const env = {
    ...process.env,
    PATH: bin + path.delimiter + process.env.PATH,
    NODE_OPTIONS: '--require "' + slash(stub) + '"',
    FAKE_GH_LOG: path.join(base, 'gh.log'),
    GH_CONFIG_DIR: path.join(base, 'gh-config'),
    GIT_CONFIG_GLOBAL: path.join(base, 'gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0'
  };
  fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  fs.writeFileSync(env.GIT_CONFIG_GLOBAL, [
    '[url "file:///' + slash(path.join(base, 'remote')).replace(/^\//, '') + '/"]', '  insteadOf = https://github.com/',
    '[user]', '  name = tester', '  email = tester@example.invalid',
    '[init]', '  defaultBranch = main', ''
  ].join('\n'));
  const git = (args, cwd = dir) => {
    const r = spawnSync('git', args, { cwd, env, encoding: 'utf8' });
    assert.strictEqual(r.status, 0, 'git ' + args.join(' ') + '\n' + r.stderr);
    return r.stdout.trim();
  };
  const write = (rel, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  };

  fs.mkdirSync(remote, { recursive: true });
  git(['init', '-q', '--bare', remote], base);
  // 远程已有旧版本，其中一个文件在新版本里已删除
  const seed = path.join(base, 'seed');
  git(['clone', '-q', 'https://github.com/example/demo.git', seed], base);
  fs.writeFileSync(path.join(seed, 'removed.txt'), 'old');
  git(['add', '-A'], seed);
  git(['commit', '-qm', 'old'], seed);
  git(['push', '-q', 'origin', 'HEAD:main'], seed);

  fs.copyFileSync(path.join(ROOT, 'scripts', 'publish.cjs'), path.join(dir, 'scripts', 'publish.cjs'));
  write('package.json', JSON.stringify({ name: 'demo', version: '9.9.9', repository: { url: 'https://github.com/example/demo.git' } }));
  write('.gitignore', 'node_modules/\ndata/\n*.log\ndist/\n.env\n');
  write('src/app.js', 'v1');
  write('文档/说明.md', '中文路径');
  git(['init', '-q']);
  git(['add', '-A']);
  git(['commit', '-qm', 'init']);

  return {
    dir, git, write,
    publish: (...args) => {
      const r = spawnSync(process.execPath, ['scripts/publish.cjs', '--yes', ...args], { cwd: dir, env, encoding: 'utf8', timeout: 60000 });
      return { status: r.status, out: r.stdout + r.stderr };
    },
    remote: (...args) => git(['-c', 'core.quotepath=false', ...args], remote),
    gh: () => (fs.existsSync(env.FAKE_GH_LOG) ? fs.readFileSync(env.FAKE_GH_LOG, 'utf8') : '')
  };
}

/** 被拦下时：非 0 退出、说明原因，且远程和 Release 都没有任何变化 */
function assertStopped(p, r, mention) {
  assert.notStrictEqual(r.status, 0, r.out);
  assert.match(r.out, /未提交/);
  assert(r.out.includes(mention), r.out);
  assert.strictEqual(p.remote('ls-tree', '-r', '--name-only', 'main'), 'removed.txt');
  assert.strictEqual(p.remote('tag'), '');
  assert.doesNotMatch(p.gh(), /release/);
}

const cases = [
  ['只发布已纳入 git 的文件，被忽略的本地文件不会带出去', async () => {
    const p = project('tracked');
    p.write('.env', 'SECRET=1');
    p.write('data/pools.json', '{}');
    p.write('debug.log', 'x');
    const r = p.publish();
    assert.strictEqual(r.status, 0, r.out);
    const expected = ['.gitignore', 'package.json', 'scripts/publish.cjs', 'src/app.js', '文档/说明.md'];
    assert.deepStrictEqual(p.remote('ls-tree', '-r', '--name-only', 'main').split('\n').sort(), expected.sort());
    assert.strictEqual(p.remote('tag'), 'v9.9.9');
    assert.match(p.gh(), /"release","create","v9\.9\.9"/);
    assert(fs.existsSync(path.join(p.dir, 'dist', 'news-pool-v9.9.9.zip')));
  }],
  ['有未纳入 git 的新文件时停下并列出', async () => {
    const p = project('untracked');
    p.write('私人笔记.txt', '不该公开');
    assertStopped(p, p.publish(), '私人笔记.txt');
  }],
  ['已跟踪文件有未提交改动时停下', async () => {
    const p = project('modified');
    p.write('src/app.js', 'v2');
    assertStopped(p, p.publish(), 'src/app.js');
  }],
  ['改动已暂存但没提交时也停下', async () => {
    const p = project('staged');
    p.write('src/app.js', 'v2');
    p.git(['add', '-A']);
    assertStopped(p, p.publish(), 'src/app.js');
  }],
  ['用 --notes 指定的说明文件不算未提交改动，也不会被发布', async () => {
    const p = project('notes');
    p.write('notes.md', '## 本次更新');
    const r = p.publish('--notes', 'notes.md');
    assert.strictEqual(r.status, 0, r.out);
    assert(!p.remote('ls-tree', '-r', '--name-only', 'main').split('\n').includes('notes.md'));
    assert.match(fs.readFileSync(path.join(p.dir, 'dist', 'RELEASE_NOTES-v9.9.9.md'), 'utf8'), /本次更新/);
  }],
  ['不是 git 仓库时停下', async () => {
    const p = project('nogit');
    fs.rmSync(path.join(p.dir, '.git'), { recursive: true, force: true });
    const r = p.publish();
    assert.notStrictEqual(r.status, 0, r.out);
    assert.doesNotMatch(p.gh(), /release/);
    assert.strictEqual(p.remote('tag'), '');
  }]
];

runCases('发布脚本', cases, 1).then((failed) => process.exit(failed ? 1 : 0));
