const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { extractWechatArticleUrls, looksLikeWechatArticleUrl } = require('../dist/lib/url');
const { normalizeCliArgs } = require('../dist/lib/cli');
const { readTextImportRows } = require('../dist/lib/importer');

const projectRoot = path.resolve(__dirname, '..');
const cliPath = path.join(projectRoot, 'dist', 'index.js');
const mockPuppeteerPath = path.join(__dirname, 'helpers', 'mock-puppeteer.js');
const articleFixturePath = path.join(__dirname, 'fixtures', 'wechat-article.html');

const longUrl = 'https://mp.weixin.qq.com/s?__biz=MzI3NQ==&mid=2247489108&idx=1&sn=1ff5&chksm=e98a#rd';
const shortUrl = 'https://mp.weixin.qq.com/s/AbC_d-1';

// 两种链接形态都认，带参数的长链也能省略 fetch
assert.ok(looksLikeWechatArticleUrl(longUrl));
assert.ok(looksLikeWechatArticleUrl(shortUrl));
assert.ok(!looksLikeWechatArticleUrl('https://mp.weixin.qq.com/mp/profile'));
assert.strictEqual(normalizeCliArgs([longUrl]).command, 'fetch');

// 从聊天记录 / Markdown / 中文句子里抽链接：去重、截断标点和括号、还原 &amp;
const messy = [
  `看看这篇：${shortUrl}，写得好。`,
  `[标题](${longUrl}) 还有一篇（${shortUrl}）`,
  `<a href="https://mp.weixin.qq.com/s?__biz=X&amp;mid=1">html</a>`,
  'https://example.com/s/not-wechat',
].join('\n');
assert.deepStrictEqual(extractWechatArticleUrls(messy), [
  shortUrl,
  longUrl,
  'https://mp.weixin.qq.com/s?__biz=X&mid=1',
]);

// 文本导入行号是链接所在的文本行，跨行去重
assert.deepStrictEqual(
  readTextImportRows(messy).map((row) => [row.rowNumber, row.values[1]]),
  [[1, shortUrl], [2, longUrl], [3, 'https://mp.weixin.qq.com/s?__biz=X&mid=1']]
);
assert.throws(() => readTextImportRows('没有链接'), /没有找到公众号文章链接/);

// 端到端：import 一个 .md 收件箱文件，第二次运行全部跳过
const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'wechat-notebank-text-import-'));
const archivePath = path.join(tempHome, 'archive');
fs.mkdirSync(path.join(tempHome, '.config', 'alskai-notebank'), { recursive: true });
fs.writeFileSync(
  path.join(tempHome, '.config', 'alskai-notebank', 'config.json'),
  JSON.stringify({ archivePath })
);
const inboxPath = path.join(tempHome, 'inbox.md');
fs.writeFileSync(inboxPath, `- ${shortUrl}\n- 随手记一句\n- ${longUrl}\n`);

function runImport() {
  const result = spawnSync(process.execPath, [cliPath, 'import', inboxPath, '--json'], {
    cwd: tempHome,
    encoding: 'utf8',
    env: {
      ...process.env,
      HOME: tempHome,
      NODE_OPTIONS: `--require=${mockPuppeteerPath}`,
      WECHAT_NOTEBANK_TEST_HTML_FILE: articleFixturePath,
    },
  });
  assert.strictEqual(result.status, 0, result.stderr || result.stdout);
  return JSON.parse(result.stdout).result;
}

const first = runImport();
assert.deepStrictEqual(first.summary, { success: 2, failure: 0, skipped: 0 });
assert.deepStrictEqual(first.items.map((item) => item.rowNumber), [1, 3]);
assert.ok(fs.existsSync(first.items[0].savedFile));

const second = runImport();
assert.deepStrictEqual(second.summary, { success: 0, failure: 0, skipped: 2 });

// 无链接的文本：用法错误而不是 TRANSACTION_FAILED
const emptyPath = path.join(tempHome, 'empty.txt');
fs.writeFileSync(emptyPath, 'nothing here\n');
const empty = spawnSync(process.execPath, [cliPath, 'import', emptyPath, '--json'], {
  cwd: tempHome,
  encoding: 'utf8',
  env: { ...process.env, HOME: tempHome },
});
assert.strictEqual(empty.status, 1);
assert.strictEqual(JSON.parse(empty.stdout).error.code, 'CLI_USAGE_ERROR');

console.log('text import tests passed');

// 去重键：同一篇长链换协议、追踪参数、#rd 都算同一篇；不同 idx 不同篇
const { wechatArticleKey } = require('../dist/lib/url');
const stored = 'http://mp.weixin.qq.com/s?__biz=MzI3NQ==&mid=2247489108&idx=1&sn=1ff5&chksm=old&scene=126&sessionid=0#rd';
assert.strictEqual(wechatArticleKey(stored), wechatArticleKey(longUrl));
assert.strictEqual(
  wechatArticleKey('https://mp.weixin.qq.com/s?%5F%5Fbiz=MzI3NQ==&mid=2247489108&idx=1&sn=other'),
  wechatArticleKey(longUrl)
);
assert.notStrictEqual(wechatArticleKey(longUrl.replace('idx=1', 'idx=2')), wechatArticleKey(longUrl));
assert.strictEqual(wechatArticleKey(`${shortUrl}?scene=21#wechat_redirect`), wechatArticleKey(shortUrl));
console.log('article key tests passed');
