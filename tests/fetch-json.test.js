const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const projectRoot = path.resolve(__dirname, '..');
const cliPath = path.join(projectRoot, 'dist', 'index.js');
const mockPuppeteerPath = path.join(__dirname, 'helpers', 'mock-puppeteer.js');
const articleFixturePath = path.join(__dirname, 'fixtures', 'wechat-article.html');

function runCli(args, homePath, extraEnv = {}) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    cwd: homePath,
    encoding: 'utf8',
    env: {
      ...process.env,
      HOME: homePath,
      NODE_OPTIONS: `--require=${mockPuppeteerPath}`,
      WECHAT_NOTEBANK_TEST_HTML_FILE: articleFixturePath,
      ...extraEnv,
    },
  });
}

const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'wechat-notebank-json-'));
const archivePath = path.join(tempHome, 'vault', 'L1_原文', 'WeChat');
const sourceUrl = 'https://mp.weixin.qq.com/s/json-success';
const result = runCli([
  'fetch',
  '--json',
  sourceUrl,
  '--output',
  archivePath,
], tempHome);

assert.strictEqual(result.status, 0, result.stderr || result.stdout);
const output = JSON.parse(result.stdout);
assert.deepStrictEqual(output, {
  ok: true,
  command: 'fetch',
  status: 'saved',
  result: {
    action: 'archive',
    sourceUrl,
    savedFile: path.join(archivePath, '2026-07-16-AgentJSON接口测试文章.md'),
    archiveRoot: archivePath,
    processingGoal: null,
    autoProcess: false,
    images: {
      total: 0,
      downloaded: 0,
    },
  },
});
assert.match(result.stderr, /正在获取文章/);
assert.ok(fs.existsSync(output.result.savedFile));
const savedContent = fs.readFileSync(output.result.savedFile, 'utf8');
assert.match(savedContent, /这是一篇用于验证 CLI 保存行为的文章。/);
assert.doesNotMatch(savedContent, /<(?:p|div|section|h[1-6]|ul|ol|li|pre|blockquote|table)\b/i);

// 图片模式文章：报 ARTICLE_UNSUPPORTED，归档目录里不留任何文件
const imageModeHtml = path.join(tempHome, 'image-mode.html');
const imageModeArchive = path.join(tempHome, 'image-mode-vault');
fs.writeFileSync(
  imageModeHtml,
  '<h1 id="activity-name">图集</h1><div id="js_content"><div id="js_image_content" class="image_content"><p>文字说明</p></div></div>'
);
const imageModeResult = runCli(
  ['fetch', 'https://mp.weixin.qq.com/s/image-mode', '--output', imageModeArchive, '--json'],
  tempHome,
  { WECHAT_NOTEBANK_TEST_HTML_FILE: imageModeHtml }
);
assert.strictEqual(imageModeResult.status, 1);
const imageModeOutput = JSON.parse(imageModeResult.stdout);
assert.strictEqual(imageModeOutput.ok, false);
assert.strictEqual(imageModeOutput.error.code, 'ARTICLE_UNSUPPORTED');
assert.deepStrictEqual(
  fs.existsSync(imageModeArchive) ? fs.readdirSync(imageModeArchive, { recursive: true }) : [],
  []
);

const duplicateResult = runCli([
  'fetch',
  sourceUrl,
  '--output',
  archivePath,
  '--json',
], tempHome);

assert.strictEqual(duplicateResult.status, 0, duplicateResult.stderr || duplicateResult.stdout);
assert.deepStrictEqual(JSON.parse(duplicateResult.stdout), {
  ok: true,
  command: 'fetch',
  status: 'skipped',
  result: {
    action: 'archive',
    sourceUrl,
    savedFile: output.result.savedFile,
    archiveRoot: archivePath,
    processingGoal: null,
    autoProcess: false,
    images: {
      total: 0,
      downloaded: 0,
    },
    reason: 'SOURCE_URL_EXISTS',
  },
});
assert.match(duplicateResult.stderr, /已存在，跳过/);
assert.deepStrictEqual(
  fs.readdirSync(archivePath).filter((fileName) => fileName.endsWith('.md')),
  ['2026-07-16-AgentJSON接口测试文章.md']
);

const configuredHome = fs.mkdtempSync(path.join(os.tmpdir(), 'wechat-notebank-configured-'));
const configuredArchivePath = path.join(configuredHome, 'configured-archive');
fs.writeFileSync(
  path.join(configuredHome, '.wechat-notebank.json'),
  JSON.stringify({
    name: 'Configured Notes',
    archivePath: configuredArchivePath,
    createdAt: '2026-07-16T00:00:00.000Z',
    processingGoal: '提炼适合所有知识工作者复用的观点',
    autoProcess: true,
  })
);
const configuredResult = runCli([
  'fetch',
  'https://mp.weixin.qq.com/s/configured-json-success',
  '--json',
], configuredHome);

assert.strictEqual(configuredResult.status, 0, configuredResult.stderr || configuredResult.stdout);
const configuredOutput = JSON.parse(configuredResult.stdout);
assert.strictEqual(configuredOutput.result.archiveRoot, configuredArchivePath);
assert.strictEqual(
  configuredOutput.result.processingGoal,
  '提炼适合所有知识工作者复用的观点'
);
assert.strictEqual(configuredOutput.result.autoProcess, true);

const missingUrlResult = runCli([
  'fetch',
  '--json',
  '--output',
  archivePath,
], tempHome);

assert.strictEqual(missingUrlResult.status, 1);
assert.deepStrictEqual(JSON.parse(missingUrlResult.stdout), {
  ok: false,
  command: 'fetch',
  status: 'failed',
  error: {
    code: 'CLI_USAGE_ERROR',
    message: '请提供文章链接',
  },
});
assert.match(missingUrlResult.stderr, /请提供文章链接/);

const saveFailureResult = runCli([
  'fetch',
  sourceUrl,
  '--output',
  path.join(articleFixturePath, 'articles'), // 普通文件下面建不了目录，三个平台都写不进去
  '--json',
], tempHome);

assert.strictEqual(saveFailureResult.status, 1);
const saveFailureOutput = JSON.parse(saveFailureResult.stdout);
assert.deepStrictEqual({
  ok: saveFailureOutput.ok,
  command: saveFailureOutput.command,
  status: saveFailureOutput.status,
  code: saveFailureOutput.error.code,
}, {
  ok: false,
  command: 'fetch',
  status: 'failed',
  code: 'TRANSACTION_FAILED',
});
assert.match(saveFailureOutput.error.message, /wechat-article\.html/);
assert.match(saveFailureResult.stderr, /wechat-article\.html/);

const unconfiguredHome = fs.mkdtempSync(path.join(os.tmpdir(), 'wechat-notebank-unconfigured-'));
const missingConfigResult = runCli([
  'fetch',
  sourceUrl,
  '--json',
], unconfiguredHome);

assert.strictEqual(missingConfigResult.status, 1);
const missingConfigOutput = JSON.parse(missingConfigResult.stdout);
assert.strictEqual(missingConfigOutput.ok, false);
assert.strictEqual(missingConfigOutput.command, 'fetch');
assert.strictEqual(missingConfigOutput.status, 'failed');
assert.strictEqual(missingConfigOutput.error.code, 'CONFIG_INVALID');
assert.match(missingConfigOutput.error.message, /配置文件|输出目录/);
assert.strictEqual(
  fs.existsSync(path.join(unconfiguredHome, '.wechat-notebank.json')),
  false
);

const corruptArchivePath = path.join(tempHome, 'corrupt-archive');
fs.mkdirSync(corruptArchivePath, { recursive: true });
fs.writeFileSync(
  path.join(corruptArchivePath, 'corrupt.md'),
  '---\ntags: [\n---\n损坏内容'
);
const corruptArchiveResult = runCli([
  'fetch',
  'https://mp.weixin.qq.com/s/corrupt-archive',
  '--output',
  corruptArchivePath,
  '--json',
], tempHome);
assert.strictEqual(corruptArchiveResult.status, 1);
assert.strictEqual(
  JSON.parse(corruptArchiveResult.stdout).error.code,
  'TRANSACTION_FAILED'
);

const invalidOptionResult = runCli([
  'fetch',
  '--json',
  sourceUrl,
  '--unknown-option',
], tempHome);

assert.strictEqual(invalidOptionResult.status, 1);
const invalidOptionOutput = JSON.parse(invalidOptionResult.stdout);
assert.strictEqual(invalidOptionOutput.ok, false);
assert.strictEqual(invalidOptionOutput.command, 'fetch');
assert.strictEqual(invalidOptionOutput.status, 'failed');
assert.strictEqual(invalidOptionOutput.error.code, 'CLI_USAGE_ERROR');
assert.match(invalidOptionOutput.error.message, /Unknown fetch option/);

const humanArchivePath = path.join(tempHome, 'human-output');
const humanResult = runCli([
  'fetch',
  sourceUrl,
  '--output',
  humanArchivePath,
], tempHome);

assert.strictEqual(humanResult.status, 0, humanResult.stderr || humanResult.stdout);
assert.match(humanResult.stdout, /正在获取文章/);
assert.match(humanResult.stdout, /文章已保存/);
assert.match(humanResult.stdout, /Agent JSON 接口测试文章/);
assert.strictEqual(humanResult.stderr, '');

console.log('fetch json tests passed');
