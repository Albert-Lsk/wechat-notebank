const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const {
  buildAlbumApiUrl,
  parseAccountFromArticleHtml,
  parseAlbumPage,
  parseAlbumUrl,
} = require('../dist/lib/album');
const { parseSearchArgs } = require('../dist/lib/cli');
const { readTextImportRows } = require('../dist/lib/importer');

const cliPath = path.join(__dirname, '..', 'dist', 'index.js');
const mockPuppeteerPath = path.join(__dirname, 'helpers', 'mock-puppeteer.js');
const mockFetchPath = path.join(__dirname, 'helpers', 'mock-fetch.js');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'wechat-notebank-album-'));

const biz = 'MzIzNjE2NTI3NQ==';
const ref = { biz, albumId: '2822337156441440262' };
const articleUrl = `https://mp.weixin.qq.com/s?__biz=${biz}&mid=100&idx=1&sn=aa`;
// 真实文章页里的写法（2026-12-03 抓取）
const articleHtml = `<html><body><div id="js_content">正文</div><script>
var biz = "" || "${biz}";
var biz = opt.biz || window.biz;
var user_name = "gh_e17b9b37ed8e";
var nickname = htmlDecode("浮之静");
</script><a href="https://mp.weixin.qq.com/mp/appmsgalbum?__biz=${biz}&amp;action=getalbum&amp;album_id=${ref.albumId}#wechat_redirect">AI 系列</a></body></html>`;

function item(mid, title, createTime) {
  return {
    title,
    create_time: String(createTime),
    msgid: String(mid),
    itemidx: '1',
    url: `http://mp.weixin.qq.com/s?__biz=${biz}&amp;mid=${mid}&amp;idx=1&amp;sn=s${mid}`,
  };
}
function apiBody(list, more, total = '3') {
  return JSON.stringify({
    base_resp: { ret: 0 },
    getalbum_resp: { base_info: { title: 'AI 系列', article_count: total }, article_list: list, continue_flag: more ? '1' : '0' },
  });
}

// ---- 纯解析
assert.deepStrictEqual(parseAccountFromArticleHtml(articleHtml), {
  name: '浮之静',
  biz,
  ghId: 'gh_e17b9b37ed8e',
  albumIds: [ref.albumId],
});
assert.deepStrictEqual(parseAccountFromArticleHtml('<html></html>'), { name: null, biz: null, ghId: null, albumIds: [] });
assert.deepStrictEqual(parseAlbumUrl(`https://mp.weixin.qq.com/mp/appmsgalbum?__biz=${biz}&action=getalbum&album_id=${ref.albumId}#wechat_redirect`), ref);
assert.strictEqual(parseAlbumUrl(articleUrl), null);
assert.strictEqual(parseAlbumUrl(`https://evil.example/mp/appmsgalbum?__biz=${biz}&album_id=1`), null);

// 2026-11-24 16:30 UTC 是北京时间 11-25；&amp; 还原；continue_flag 决定翻页参数
const page1 = parseAlbumPage(apiBody([item(300, ' 第三篇 ', 1795537800), item(200, '第二篇', 1790000000)], true));
assert.strictEqual(page1.title, 'AI 系列');
assert.strictEqual(page1.total, 3);
assert.deepStrictEqual(page1.articles[0], {
  title: '第三篇',
  url: `http://mp.weixin.qq.com/s?__biz=${biz}&mid=300&idx=1&sn=s300`,
  pubDate: '2026-11-25',
});
assert.deepStrictEqual(page1.next, { msgid: '200', itemidx: '1' });
// 只有一篇时接口给对象而不是数组
const single = parseAlbumPage(apiBody(item(100, '第一篇', 1780000000), false));
assert.strictEqual(single.articles.length, 1);
assert.strictEqual(single.next, null);
// 接口报错、不是 JSON：抛错，不当成“空合集”
assert.throws(() => parseAlbumPage(JSON.stringify({ base_resp: { ret: -1 } })), /ret=-1/);
assert.throws(() => parseAlbumPage('<html>请验证</html>'), /不是 JSON/);

// ---- 参数路由
assert.strictEqual(parseSearchArgs([articleUrl]).source, 'album');
assert.strictEqual(parseSearchArgs([articleUrl]).limit, 100);
assert.strictEqual(parseSearchArgs([articleUrl, '--limit', '1000']).limit, 1000);
assert.throws(() => parseSearchArgs([articleUrl, '--limit', '1001']), /1 到 1000/);
assert.throws(() => parseSearchArgs(['某公众号', '--source', 'album']), /album 源需要/);
assert.strictEqual(parseSearchArgs(['某公众号']).source, 'sogou');
assert.strictEqual(parseSearchArgs(['某公众号']).limit, 10);

// ---- 端到端：文章链接 → 公众号 + 合集 → 两页列表
const htmlPath = path.join(temp, 'article.html');
fs.writeFileSync(htmlPath, articleHtml);
function writeBody(name, body) {
  const filePath = path.join(temp, name);
  fs.writeFileSync(filePath, body);
  return filePath;
}
const fetchMap = {
  [buildAlbumApiUrl(ref, null)]: writeBody('p1.json', apiBody([item(300, '第三篇', 1795537800), item(200, '第二篇', 1790000000)], true)),
  // 第二页故意带一条重复，验证按文章身份去重
  [buildAlbumApiUrl(ref, { msgid: '200', itemidx: '1' })]: writeBody('p2.json', apiBody([item(200, '第二篇', 1790000000), item(100, '第一篇', 1780000000)], false)),
};

function runSearch(args, extraEnv = {}) {
  return spawnSync(process.execPath, [cliPath, 'search', ...args], {
    cwd: temp,
    encoding: 'utf8',
    env: {
      ...process.env,
      HOME: temp,
      NODE_OPTIONS: `--require=${mockPuppeteerPath} --require=${mockFetchPath}`,
      WECHAT_NOTEBANK_TEST_HTML_FILE: htmlPath,
      WECHAT_NOTEBANK_TEST_IMAGE_MAP: JSON.stringify(fetchMap),
      WECHAT_NOTEBANK_SEARCH_INTERVAL_MS: '1',
      ...extraEnv,
    },
  });
}

const full = runSearch([articleUrl, '--json']);
assert.strictEqual(full.status, 0, full.stderr || full.stdout);
const fullOutput = JSON.parse(full.stdout);
assert.strictEqual(fullOutput.status, 'completed');
assert.deepStrictEqual(fullOutput.result.accountInfo, { name: '浮之静', biz, ghId: 'gh_e17b9b37ed8e' });
assert.deepStrictEqual(fullOutput.result.albums, [{ id: ref.albumId, title: 'AI 系列', total: 3 }]);
assert.deepStrictEqual(
  fullOutput.result.items.map((entry) => [entry.title, entry.pubDate, entry.account, entry.resolved]),
  [['第三篇', '2026-11-25', '浮之静', true], ['第二篇', '2026-09-21', '浮之静', true], ['第一篇', '2026-05-29', '浮之静', true]]
);
assert.ok(fullOutput.result.items.every((entry) => entry.sourceUrl.startsWith('http://mp.weixin.qq.com/s?__biz=')));

// --limit 截断，且不再请求第二页
const limited = JSON.parse(runSearch([articleUrl, '--limit', '2', '--json']).stdout);
assert.strictEqual(limited.result.items.length, 2);

// 直接给合集链接：不开浏览器也能列
const direct = runSearch([`https://mp.weixin.qq.com/mp/appmsgalbum?__biz=${biz}&action=getalbum&album_id=${ref.albumId}`, '--json'], {
  WECHAT_NOTEBANK_TEST_HTML_FILE: path.join(temp, 'missing.html'),
});
assert.strictEqual(JSON.parse(direct.stdout).result.items.length, 3, direct.stderr);

// 人读模式：stdout 只有标题和链接，可以直接重定向进文件交给 import
const plain = runSearch([articleUrl]);
assert.strictEqual(plain.status, 0, plain.stderr);
assert.strictEqual(plain.stdout.split('\n').filter(Boolean).length, 6);
assert.match(plain.stderr, /公众号: 浮之静/);
assert.deepStrictEqual(
  readTextImportRows(plain.stdout).map((row) => row.values[1]),
  fullOutput.result.items.map((entry) => entry.sourceUrl)
);

// 翻到第二页接口挂了：已列出的照常返回，状态 partial
const partial = runSearch([articleUrl, '--json'], {
  WECHAT_NOTEBANK_TEST_IMAGE_MAP: JSON.stringify({ [buildAlbumApiUrl(ref, null)]: fetchMap[buildAlbumApiUrl(ref, null)] }),
});
const partialOutput = JSON.parse(partial.stdout);
assert.strictEqual(partialOutput.status, 'partial');
assert.strictEqual(partialOutput.result.items.length, 2);
assert.strictEqual(partialOutput.error.code, 'SEARCH_UNAVAILABLE');

// 第一页就挂：失败，不是“空结果”
const down = runSearch([articleUrl, '--json'], { WECHAT_NOTEBANK_TEST_IMAGE_MAP: '{}' });
assert.strictEqual(down.status, 1);
assert.strictEqual(JSON.parse(down.stdout).error.code, 'SEARCH_UNAVAILABLE');

// 文章没进任何合集：成功但列表为空，带回公众号身份
const noAlbumPath = path.join(temp, 'no-album.html');
fs.writeFileSync(noAlbumPath, articleHtml.replace(/<a href=.*<\/a>/, ''));
const noAlbum = runSearch([articleUrl, '--json'], { WECHAT_NOTEBANK_TEST_HTML_FILE: noAlbumPath });
const noAlbumOutput = JSON.parse(noAlbum.stdout);
assert.strictEqual(noAlbumOutput.status, 'completed');
assert.deepStrictEqual(noAlbumOutput.result.items, []);
assert.strictEqual(noAlbumOutput.result.accountInfo.name, '浮之静');
assert.match(noAlbum.stderr, /没有被作者放进任何合集/);

// 页面读不出公众号信息（失效、验证页）
const brokenPath = path.join(temp, 'broken.html');
fs.writeFileSync(brokenPath, '<html><body><div id="js_content"></div></body></html>');
const broken = runSearch([articleUrl, '--json'], { WECHAT_NOTEBANK_TEST_HTML_FILE: brokenPath });
assert.strictEqual(JSON.parse(broken.stdout).error.code, 'SEARCH_UNAVAILABLE');

console.log('album source tests passed');
