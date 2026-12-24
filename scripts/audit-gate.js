#!/usr/bin/env node
// 依赖安全门禁（#18 决策）：npm audit 报出 high / critical 就失败。
// ACCEPTED 只放上游还没有兼容修复版本的公告，每条写明原因和什么时候能删。
const { spawnSync } = require('child_process');

const ACCEPTED = {
  'GHSA-42h4-gpjh-8xhf': 'domutils removeSubsets 耗 CPU；cheerio 1.2.0 锁在 domutils 3.x，cheerio 发新版后升级并删除',
  'GHSA-67qx-9g9r-35qr': 'domutils getFeed 耗 CPU；本项目不调用 getFeed，cheerio 发新版后升级并删除',
  'GHSA-wp8c-jm64-5g84': 'parse5 解析异常字符耗 CPU；cheerio 1.2.0 锁在 parse5 7.x，cheerio 发新版后升级并删除',
};

const { stdout, stderr } = spawnSync('npm', ['audit', '--json'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
let vulnerabilities;
try {
  ({ vulnerabilities } = JSON.parse(stdout));
} catch {
  // 落到下面统一报错
}
if (!vulnerabilities) {
  console.error(`npm audit 没有给出结果，按失败处理：\n${stdout || stderr}`);
  process.exit(1);
}

const advisories = new Map();
for (const { via } of Object.values(vulnerabilities)) {
  for (const advisory of via.filter((entry) => typeof entry === 'object')) {
    advisories.set(advisory.url.split('/').pop(), advisory);
  }
}

const blocking = [...advisories].filter(
  ([id, { severity }]) => ['high', 'critical'].includes(severity) && !(id in ACCEPTED)
);
for (const [id, { severity, name, title }] of blocking) {
  console.error(`✗ ${severity} ${name}: ${title}（https://github.com/advisories/${id}）`);
}
for (const id of Object.keys(ACCEPTED).filter((accepted) => !advisories.has(accepted))) {
  console.log(`::warning::${id} 已经不再出现，可以从 scripts/audit-gate.js 的 ACCEPTED 删掉`);
}
console.log(`公告 ${advisories.size} 条，已知放行 ${Object.keys(ACCEPTED).length} 条，拦下 ${blocking.length} 条`);
process.exit(blocking.length > 0 ? 1 : 0);
