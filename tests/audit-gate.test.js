const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

// 用假的 npm 喂固定报告，不联网
const gate = path.resolve(__dirname, '..', 'scripts', 'audit-gate.js');
const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'notebank-audit-'));
fs.writeFileSync(path.join(bin, 'npm'), '#!/bin/sh\ncat "$AUDIT_REPORT"\n', { mode: 0o755 });

function runGate(report) {
  const file = path.join(bin, 'report.json');
  fs.writeFileSync(file, typeof report === 'string' ? report : JSON.stringify(report));
  return spawnSync(process.execPath, [gate], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, AUDIT_REPORT: file },
  });
}
const advisory = (id, severity) => ({ name: 'pkg', severity, title: 't', url: `https://github.com/advisories/${id}` });
const report = (...via) => ({ vulnerabilities: { pkg: { via: ['transitive-name', ...via] } } });

assert.strictEqual(runGate(report()).status, 0);
assert.strictEqual(runGate(report(advisory('GHSA-new-moderate', 'moderate'))).status, 0);
assert.strictEqual(runGate(report(advisory('GHSA-wp8c-jm64-5g84', 'high'))).status, 0, '已登记的公告放行');

const blocked = runGate(report(advisory('GHSA-wp8c-jm64-5g84', 'high'), advisory('GHSA-new-high', 'high')));
assert.strictEqual(blocked.status, 1);
assert.match(blocked.stderr, /GHSA-new-high/);
assert.doesNotMatch(blocked.stderr, /GHSA-wp8c-jm64-5g84/);
assert.strictEqual(runGate(report(advisory('GHSA-new-critical', 'critical'))).status, 1);

// 拿不到报告（断网、registry 报错）不能当成通过
assert.strictEqual(runGate({ error: { code: 'ENOTFOUND' } }).status, 1);
assert.strictEqual(runGate('not json').status, 1);

fs.rmSync(bin, { recursive: true, force: true });
console.log('audit gate tests passed');
