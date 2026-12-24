const assert = require('assert');
const fs = require('fs');
const path = require('path');

const projectRoot = path.resolve(__dirname, '..');
const read = (...parts) => fs.readFileSync(path.join(projectRoot, ...parts), 'utf8');
const readme = read('README.md');
const releasing = read('RELEASING.md');
const releaseWorkflow = read('.github', 'workflows', 'release.yml');
const { version } = require('../package.json');

// README 里所有固定版本号都必须等于包版本，发版时漏改一处就会失败
const pinned = [...readme.matchAll(/(?:wechat-notebank[@-]|\/download\/v|固定的 v)(\d+\.\d+\.\d+)/g)];
assert.ok(pinned.length >= 8, `README 固定版本号只找到 ${pinned.length} 处，匹配规则可能失效`);
for (const [text, found] of pinned) {
  assert.strictEqual(found, version, `README 里的 ${text} 与包版本 ${version} 不一致`);
}
assert.match(readme, /npm install -g wechat-notebank@/);
assert.match(readme, /docs\/adr\/0001/);
assert.doesNotMatch(readme, /暂未发布到 npm registry/);

assert.match(releasing, /GitHub Release 附件与 npm registry 双通道发布/);
assert.match(releasing, /不要使用[^\n]*Source code/);
assert.match(releasing, /npm view wechat-notebank version/);
assert.ok(fs.existsSync(path.join(projectRoot, 'docs', 'adr', '0001-npm-dual-channel-release.md')));

// RELEASING 写的一次性设置必须和流水线对得上
assert.match(releasing, /Environments → `release`/);
assert.match(releaseWorkflow, /environment: release\b/);
assert.match(releasing, /Workflow filename \| `release\.yml`/);
assert.match(releaseWorkflow, /id-token: write/);
assert.match(releaseWorkflow, /--prerelease --verify-tag --notes-from-tag/);
assert.match(releaseWorkflow, /scripts\/verify-release\.sh/);
// 只有流水线能发布，文档不再教本机打包发布
assert.doesNotMatch(releasing, /npm publish \.\/|gh release create/);

console.log('release docs tests passed');
