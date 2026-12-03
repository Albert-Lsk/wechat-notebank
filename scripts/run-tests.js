#!/usr/bin/env node
// 并行跑 tests/ 下所有 *.test.js：新增测试文件自动生效，不用再改 package.json。
// 会重建 dist / 打发布包的测试必须独占，放到最后串行跑。
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const testsDir = path.join(__dirname, '..', 'tests');
const SERIAL = new Set(['release-build.test.js', 'release-agent-acceptance.test.js', 'release-package.test.js']);
const files = fs.readdirSync(testsDir).filter((file) => file.endsWith('.test.js')).sort();
const concurrency = Number(process.env.TEST_CONCURRENCY) || Math.max(2, Math.min(8, os.cpus().length - 2));

function run(file) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const child = spawn(process.execPath, [path.join(testsDir, file)], { stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { output += chunk; });
    child.on('close', (code) => {
      const seconds = ((Date.now() - startedAt) / 1000).toFixed(1);
      console.log(`${code === 0 ? '✓' : '✗'} ${file} (${seconds}s)`);
      if (code !== 0) {
        console.log(output);
      }
      resolve(code === 0 ? null : file);
    });
  });
}

(async () => {
  const startedAt = Date.now();
  const queue = files.filter((file) => !SERIAL.has(file));
  const failed = [];
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (queue.length > 0) {
      failed.push(await run(queue.shift()));
    }
  }));
  for (const file of files.filter((name) => SERIAL.has(name))) {
    failed.push(await run(file));
  }

  const failures = failed.filter(Boolean);
  const seconds = ((Date.now() - startedAt) / 1000).toFixed(1);
  if (failures.length > 0) {
    console.error(`\n${failures.length}/${files.length} 个测试文件失败（${seconds}s）: ${failures.join(', ')}`);
    process.exit(1);
  }
  console.log(`\n${files.length} 个测试文件全部通过（${seconds}s，并发 ${concurrency}）`);
})();
