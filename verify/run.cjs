'use strict';

// 收尾总检查，一条命令跑完：语法 → 冒烟 / 服务端回归 / 抓标题 / 前端回归 / 浏览器流程 / 显示 / 发布脚本 / 无后门自查（并行）。
// 任何一项失败都以非 0 退出。运行：npm test

const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SUITES = ['verify/smoke.cjs', 'verify/regress-api.cjs', 'verify/fetch-title.cjs', 'verify/regress-ui.cjs', 'verify/browser.cjs', 'verify/visual.cjs', 'verify/release.cjs', 'scripts/audit.cjs'];

let bad = 0;
for (const dir of ['src', 'public', 'scripts', 'verify']) {
  for (const name of fs.readdirSync(path.join(ROOT, dir)).filter((n) => /\.c?js$/.test(n))) {
    const r = spawnSync(process.execPath, ['--check', path.join(ROOT, dir, name)], { encoding: 'utf8' });
    if (r.status !== 0) { bad++; console.error('语法错误 ' + dir + '/' + name + '\n' + r.stderr); }
  }
}
if (bad) process.exit(1);

const run = (file) => new Promise((resolve) => {
  let out = '';
  const started = Date.now();
  const child = spawn(process.execPath, [path.join(ROOT, file)], { cwd: ROOT });
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  child.on('close', (code) => {
    console.log('\n######## ' + file + '\n' + out.trimEnd());
    resolve({ file, ok: code === 0, seconds: ((Date.now() - started) / 1000).toFixed(1) });
  });
});

Promise.all(SUITES.map(run)).then((results) => {
  console.log('\n==== 总结 ====\n  PASS  语法检查');
  for (const r of results) console.log('  ' + (r.ok ? 'PASS' : 'FAIL') + '  ' + r.file + '  ' + r.seconds + 's');
  process.exit(results.every((r) => r.ok) ? 0 : 1);
});
