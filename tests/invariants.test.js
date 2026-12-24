// 隐含不变量：代码一直依赖、但没有在一处写明或强制的约定。
// 定义域小的穷举（注释里写明边界），其余每条至少 2000 个随机用例；专挑刁钻输入。
// 不成立的记在 KNOWN_COUNTEREXAMPLES，并断言"现在仍能复现"。
// 复现失败用例：PROP_SEED=<种子> node tests/invariants.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const matter = require('gray-matter');
const XLSX = require('xlsx');
const {
  assertSafeArticleUrl,
  extractWechatArticleUrls,
  looksLikeWechatArticleUrl,
  wechatArticleKey,
} = require('../dist/lib/url');
const { parseWechatArticle, buildMeta } = require('../dist/lib/parser');
const { convertArticleHtmlToMarkdown } = require('../dist/lib/markdown');
const {
  findArticleBySourceUrl,
  generateFilename,
  saveArticle,
  writeArticleFile,
  FOLDER_L2,
  FOLDER_L3,
  FOLDER_L4,
} = require('../dist/lib/storage');
const { localizeImages } = require('../dist/lib/images');
const { importWorkbook } = require('../dist/lib/importer');
const { extractWeixinUrl } = require('../dist/lib/mirror');
const { canonicalJson, computePackId, computeSourceId, normalizeProcessingGoal } = require('../dist/lib/pack-manifest');
const { atomicNoteFilePath, materialsFilePath, packFilePath, reflectionFilePath, toWikiPath } = require('../dist/lib/pack-paths');

// 种子随机数（mulberry32）：默认固定，可用 PROP_SEED 覆盖
const SEED = (Number(process.env.PROP_SEED) || 20261203) >>> 0;
function mulberry32(a) {
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = mulberry32(SEED);
const int = (n) => Math.floor(rand() * n);
const range = (lo, hi) => lo + int(hi - lo + 1);
const pick = (xs) => xs[int(xs.length)];
const chance = (p) => rand() < p;
const str = (alphabet, lo, hi) => Array.from({ length: range(lo, hi) }, () => pick(alphabet)).join('');
const shuffle = (xs) => {
  const a = [...xs];
  for (let i = a.length - 1; i > 0; i--) {
    const j = int(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
};

let totalCases = 0;
async function forAll(name, runs, gen, check) {
  const startedAt = Date.now();
  for (let i = 0; i < runs; i++) {
    const input = gen(i);
    totalCases++;
    try {
      await check(input, i);
    } catch (error) {
      console.error(
        `不变量被打破: ${name}\n  复现: PROP_SEED=${SEED} node tests/invariants.test.js\n  第 ${i} 个用例: ${JSON.stringify(input)}`
      );
      throw error;
    }
  }
  if (process.env.PROP_TIMING) {
    console.error(`${Date.now() - startedAt}ms\t${runs}\t${name}`);
  }
}
// 穷举用：逐项检查并计数，失败时带上当前输入
function exhaust(name, inputs, check) {
  const startedAt = Date.now();
  for (const input of inputs) {
    totalCases++;
    try {
      check(input);
    } catch (error) {
      console.error(`不变量被打破（穷举）: ${name}\n  输入: ${JSON.stringify(input)}`);
      throw error;
    }
  }
  if (process.env.PROP_TIMING) {
    console.error(`${Date.now() - startedAt}ms\t穷举\t${name}`);
  }
}

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wechat-notebank-invariants-'));
let tempCounter = 0;
const tempDir = () => {
  const dir = path.join(tempRoot, `d${tempCounter++}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
};

const ALNUM = [...'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'];
const SHORT_ID = [...ALNUM, '_', '-'];
// 专门找茬的字符串原料：YAML / URL / 路径 / Unicode 里容易出事的片段
const NASTY = [':', ': ', '#', ' #', "'", '"', '\n', '\n\n', '-', '- ', '?', '|', '>', '{', '}', '[', ']', ',', '&', '*', '!',
  '%', '@', '`', ' ', '  ', '\t', '\r', '😀', '\u2028', '\u0085', '\ufeff', '~', 'null', 'true', '0x1F', '1e3', '.inf',
  '---', '...', 'a', '标题', '\\', '\u0000', '\ud83d', '=', '<<', 'yes', 'No', '2026-05-08', '\u00a0', '\u007f', '\u200b',
  '\u0007', '\u001b', '\u3000', '/', '..', '../', 'é', 'e\u0301', '👨\u200d👩\u200d👧', 'の', '．', '／'];
const metaFor = (sourceUrl, title = 'T') => ({
  title,
  author: 'A',
  wechatName: 'A',
  pubDate: '2026-05-08',
  sourceUrl,
  archivedAt: '2026-05-08T00:00:00.000Z',
  tags: [],
});
function wrapArticle(body, publishTime = '<em id="publish_time">2026-05-12</em>', extra = '') {
  return `<html><body><h1 id="activity-name">T</h1><span id="js_name">A</span>${publishTime}${extra}<div id="js_content">${body}</div></body></html>`;
}
const ARTICLE_URL = 'https://mp.weixin.qq.com/s/AbC_d-1';
const accepts = (url) => {
  try {
    assertSafeArticleUrl(url);
    return true;
  } catch {
    return false;
  }
};
const isBlockedQuad = (a, b, c) => a === 127 || a === 10 || a === 0 || (a === 192 && b === 168)
  || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 0 && c === 2);

// 把假 fetch 换上去跑一段，记下所有被请求的地址
async function withFakeFetch(respond, run) {
  const original = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url, init) => {
    requests.push({ url: String(url), redirect: init && init.redirect });
    return respond(String(url));
  };
  try {
    await run(requests);
  } finally {
    globalThis.fetch = original;
  }
  return requests;
}
const pngResponse = () => new Response('PNG', { status: 200, headers: { 'content-type': 'image/png' } });

// 把一张二维数组写成表格文件再导入，返回读到的行
async function importSheet(rows, extension = 'xlsx') {
  const file = path.join(tempDir(), `sheet.${extension}`);
  if (extension === 'csv') {
    fs.writeFileSync(file, rows.map((row) => row.join(',')).join('\n'));
  } else {
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(rows), 'Sheet1');
    XLSX.writeFile(workbook, file);
  }
  const seen = [];
  const summary = await importWorkbook(file, async (row) => {
    seen.push({ rowNumber: row.rowNumber, url: row.url, outputPath: row.outputPath });
  });
  return { seen, skipped: summary.skipped };
}
async function withTimeZone(zone, run) {
  const saved = process.env.TZ;
  process.env.TZ = zone;
  try {
    return await run();
  } finally {
    if (saved === undefined) {
      delete process.env.TZ;
    } else {
      process.env.TZ = saved;
    }
  }
}

// 已知反例：下面每一条都是"不变量在这个输入上不成立"的最小例子。
// 测试断言它们现在仍能复现；哪天修好了，这里会报错，提醒把用例挪进上面对应的通过属性。
const KNOWN_COUNTEREXAMPLES = [
  {
    severity: '数据丢失',
    invariant: '存进去的正文原样读回来（saveArticle 写入、gray-matter 读出）',
    fixed: true, // 2026-12-03 已修复
    input: '---\n\n正文第一段',
    actual: { body: '', extraKeys: 5 },
    expected: { body: '---\n\n正文第一段', extraKeys: 0 },
    srcLocation: 'src/lib/storage.ts:96（matter.stringify 收到字符串正文会先把它当 frontmatter 解析；正文以 --- 开头时内容被吞进元数据或直接抛错）',
    reproduce: async (input) => {
      const file = await saveArticle(tempDir(), 'T', input, metaFor(ARTICLE_URL));
      const saved = matter(fs.readFileSync(file, 'utf8'));
      return { body: saved.content.trim(), extraKeys: Object.keys(saved.data).length - 7 };
    },
  },
  {
    severity: '数据丢失',
    invariant: '同上，端到端：文章开头是分割线（<hr>）时，第一条分割线到第二条之间的正文不丢',
    fixed: true, // 2026-12-03 已修复
    input: '<hr><p>第一段</p><hr><p>第二段</p>',
    actual: '第二段',
    expected: '---\n\n第一段\n\n---\n\n第二段',
    srcLocation: 'src/lib/storage.ts:96（<hr> 经 src/lib/markdown.ts:31 转成 ---，落在正文第一行）',
    reproduce: async (input) => {
      const parsed = parseWechatArticle(wrapArticle(input), ARTICLE_URL);
      const file = await saveArticle(tempDir(), 'T', convertArticleHtmlToMarkdown(parsed.content), buildMeta(parsed, ARTICLE_URL));
      return matter(fs.readFileSync(file, 'utf8')).content.trim();
    },
  },
  {
    severity: '数据丢失',
    invariant: '不同的文章有不同的去重键（存过 A 不会让 B 被当成"已存在"跳过）',
    fixed: true, // 2026-12-03 已修复
    input: ['https://mp.weixin.qq.com/s?src=11&timestamp=1&signature=AAA', 'https://mp.weixin.qq.com/s?src=11&timestamp=2&signature=BBB'],
    actual: { keys: ['mp.weixin.qq.com/s', 'mp.weixin.qq.com/s'], secondLooksArchived: true },
    expected: { keys: ['https://mp.weixin.qq.com/s?src=11&timestamp=1&signature=AAA', 'https://mp.weixin.qq.com/s?src=11&timestamp=2&signature=BBB'], secondLooksArchived: false },
    srcLocation: 'src/lib/url.ts:100（没有 __biz + mid 的链接退回到"主机名 + 路径"，查询串被整个丢掉；同类：example.com/a?id=1 与 ?id=2、/mp/appmsg/show?__biz=…&appmsgid=…、单元格里 &amp; 没还原的长链）',
    reproduce: async ([first, second]) => {
      const dir = tempDir();
      await saveArticle(dir, 'First', 'x', metaFor(first));
      return {
        keys: [wechatArticleKey(first), wechatArticleKey(second)],
        secondLooksArchived: (await findArticleBySourceUrl(dir, second)) !== null,
      };
    },
  },
  {
    severity: '安全',
    invariant: 'assertSafeArticleUrl 不放行任何字面上指向回环 / 内网的主机（IPv4 映射的 IPv6 写法）',
    fixed: true, // 2026-12-03 已修复
    input: ['http://[::ffff:127.0.0.1]/', 'http://[::ffff:169.254.169.254]/latest/meta-data/', 'http://[::ffff:10.0.0.1]/', 'http://[::ffff:192.168.1.1]/', 'http://[::ffff:7f00:1]/'],
    actual: [true, true, true, true, true],
    expected: [false, false, false, false, false],
    srcLocation: 'src/lib/url.ts:37（WHATWG URL 把 ::ffff:127.0.0.1 规范成 ::ffff:7f00:1，includes("::ffff:127.") 永远匹配不上）',
    reproduce: (input) => input.map(accepts),
  },
  {
    severity: '安全',
    invariant: '同上，端到端：正文图片指向回环地址时，图片本地化不发请求',
    fixed: true, // 2026-12-03 已修复
    input: '<p><img src="http://[::ffff:127.0.0.1]:8080/admin.png"></p>',
    actual: ['http://[::ffff:7f00:1]:8080/admin.png'],
    expected: [],
    srcLocation: 'src/lib/images.ts:82 → src/lib/url.ts:37',
    reproduce: async (input) => {
      const dir = tempDir();
      const requests = await withFakeFetch(pngResponse, () => localizeImages(input, path.join(dir, 'a.assets'), 'a.assets'));
      return requests.map((request) => request.url);
    },
  },
  {
    severity: '安全',
    invariant: 'assertSafeArticleUrl 不放行 localhost 的任何写法（带根域的点）',
    fixed: true, // 2026-12-03 已修复
    input: ['http://localhost./', 'http://LOCALHOST.:8080/', 'http://api.localhost./'],
    actual: [true, true, true],
    expected: [false, false, false],
    srcLocation: 'src/lib/url.ts:32（只比较 "localhost" 和 ".localhost" 结尾，没去掉末尾的点）',
    reproduce: (input) => input.map(accepts),
  },
  {
    severity: '功能（误拦）',
    invariant: 'assertSafeArticleUrl 不误拦公网域名',
    fixed: true, // 2026-12-03 已修复
    input: ['http://10.example.com/a.png', 'http://0.example.com/', 'http://127.example.com/', 'http://172.20.example.com/'],
    actual: [false, false, false, false],
    expected: [true, true, true, true],
    srcLocation: 'src/lib/url.ts:7-27（网段正则直接套在主机名上，没先确认它是 IPv4 字面量）',
    reproduce: (input) => input.map(accepts),
  },
  {
    severity: '功能',
    invariant: '抽出来的链接在引号、括号、中文标点处截断（extractWechatArticleUrls 的注释这样写）',
    fixed: true, // 2026-12-03 已修复
    input: ['“https://mp.weixin.qq.com/s/abc”', '《https://mp.weixin.qq.com/s/abc》', '【https://mp.weixin.qq.com/s/abc】', '「https://mp.weixin.qq.com/s/abc」', '见 https://mp.weixin.qq.com/s/abc：很好'],
    actual: ['https://mp.weixin.qq.com/s/abc”', 'https://mp.weixin.qq.com/s/abc》', 'https://mp.weixin.qq.com/s/abc】', 'https://mp.weixin.qq.com/s/abc」', 'https://mp.weixin.qq.com/s/abc：很好'],
    expected: Array(5).fill('https://mp.weixin.qq.com/s/abc'),
    srcLocation: 'src/lib/url.ts:84（排除字符里没有弯引号 “”‘’、书名号、方头括号、直角引号、冒号；短链带上尾巴后抓取必然失败）',
    reproduce: (input) => input.map((text) => extractWechatArticleUrls(text)[0]),
  },
  {
    severity: '功能',
    invariant: 'Markdown 笔记和英文句子里的链接不带上紧跟的标记符号（README 说 Markdown 笔记可直接导入）',
    fixed: true, // 2026-12-03 已修复
    input: ['**https://mp.weixin.qq.com/s/abc**', '`https://mp.weixin.qq.com/s/abc`', 'see https://mp.weixin.qq.com/s/abc.', 'https://mp.weixin.qq.com/s/abc, next'],
    actual: ['https://mp.weixin.qq.com/s/abc**', 'https://mp.weixin.qq.com/s/abc`', 'https://mp.weixin.qq.com/s/abc.', 'https://mp.weixin.qq.com/s/abc,'],
    expected: Array(4).fill('https://mp.weixin.qq.com/s/abc'),
    srcLocation: 'src/lib/url.ts:84（没有像 src/lib/mirror.ts:232 那样去掉结尾标点）',
    reproduce: (input) => input.map((text) => extractWechatArticleUrls(text)[0]),
  },
  {
    severity: '外观',
    invariant: '抽链接是不动点：对结果再抽一次得到同样的结果',
    input: 'https://mp.weixin.qq.com/s?a=1&amp;amp;b=2',
    actual: [['https://mp.weixin.qq.com/s?a=1&amp;b=2'], ['https://mp.weixin.qq.com/s?a=1&b=2']],
    expected: '两次结果相同',
    srcLocation: 'src/lib/url.ts:85（&amp; 只还原一层）',
    reproduce: (input) => {
      const once = extractWechatArticleUrls(input);
      return [once, extractWechatArticleUrls(once.join('\n'))];
    },
  },
  {
    severity: '外观',
    invariant: '链接识别与去重键对主机名大小写的态度一致（去重键不区分，识别却区分）',
    input: 'https://MP.weixin.qq.com/s/abc',
    actual: { sameKeyAsLowercase: true, looksLike: false, extracted: [] },
    expected: { sameKeyAsLowercase: true, looksLike: true, extracted: ['https://MP.weixin.qq.com/s/abc'] },
    srcLocation: 'src/lib/url.ts:79, 84（正则没有 i 标志）',
    reproduce: (input) => ({
      sameKeyAsLowercase: wechatArticleKey(input) === wechatArticleKey('https://mp.weixin.qq.com/s/abc'),
      looksLike: looksLikeWechatArticleUrl(input),
      extracted: extractWechatArticleUrls(input),
    }),
  },
  {
    severity: '外观',
    invariant: '(biz, mid, idx) 不同则去重键不同（任意字符）',
    fixed: true, // 2026-12-03 已修复
    input: ['https://mp.weixin.qq.com/s?__biz=a%7Cb&mid=c', 'https://mp.weixin.qq.com/s?__biz=a&mid=b%7Cc'],
    actual: ['mp.weixin.qq.com|a|b|c|1', 'mp.weixin.qq.com|a|b|c|1'],
    expected: ['["mp.weixin.qq.com","a|b","c","1"]', '["mp.weixin.qq.com","a","b|c","1"]'],
    srcLocation: 'src/lib/url.ts:98（用 | 拼接但没转义；真实的 biz 是 base64、mid 是数字，正常链接碰不到）',
    reproduce: (input) => input.map(wechatArticleKey),
  },
  {
    severity: '功能',
    invariant: '表格里 A 列或 B 列有公众号链接的行都会被导入（单列表格带表头）',
    input: [['链接'], ['https://mp.weixin.qq.com/s/one'], ['https://mp.weixin.qq.com/s/two']],
    actual: { seen: [], skipped: 3 },
    expected: { seen: ['第 2 行 one', '第 3 行 two'], skipped: 0 },
    srcLocation: 'src/lib/importer.ts:235-249, 274-279（只认"链接 + 路径"两列表头；单列表头落到旧三列布局，去 B 列找链接）',
    reproduce: (input) => importSheet(input),
  },
  {
    severity: '功能',
    invariant: '同上（两列无表头，第一行缺链接）',
    input: [['', '/out/0'], ['https://mp.weixin.qq.com/s/one', '/out/1']],
    actual: { seen: [{ rowNumber: 1, url: '/out/0', outputPath: '' }, { rowNumber: 2, url: '/out/1', outputPath: '' }], skipped: 0 },
    expected: { seen: [{ rowNumber: 2, url: 'https://mp.weixin.qq.com/s/one', outputPath: '/out/1' }], skipped: 1 },
    srcLocation: 'src/lib/importer.ts:219, 235-249（布局只看第一个非空行）',
    reproduce: (input) => importSheet(input),
  },
  {
    severity: '功能（存到乱码目录）',
    invariant: '表格里的保存目录原样传给归档（UTF-8 无 BOM 的 CSV）',
    input: [['https://mp.weixin.qq.com/s/one', '/out/笔记']],
    // UTF-8 字节被逐个当成单字节字符
    actual: Buffer.from('/out/笔记').toString('latin1'),
    expected: '/out/笔记',
    srcLocation: 'src/lib/importer.ts:195（XLSX.readFile 读无 BOM 的 CSV 不按 UTF-8 解码；.csv 在 SPREADSHEET_EXTENSIONS 里）',
    reproduce: async (input) => (await importSheet(input, 'csv')).seen[0].outputPath,
  },
  {
    severity: '外观',
    invariant: '代码块转成 Markdown 后仍是一个完整的围栏块（围栏要比正文里的反引号串长）',
    input: '<pre><code>```\nx\n```</code></pre>',
    actual: '```\n```\nx\n```\n```',
    expected: '````\n```\nx\n```\n````',
    srcLocation: 'src/lib/markdown.ts:22-24（node-html-markdown 固定用三个反引号；讲 Markdown / 提示词的文章代码里常有 ```）',
    reproduce: (input) => convertArticleHtmlToMarkdown(input),
  },
  {
    severity: '外观（日期错）',
    invariant: 'pubDate 是文章的真实发布日期，不是抓取日期（README 这样写）；页面有 ct 时间戳时以它为准',
    fixed: true, // 2026-12-24 已修复
    input: { publishTime: '昨天', ct: '1773069922' },
    actual: '抓取当天',
    expected: '2026-03-09',
    srcLocation: 'src/lib/parser.ts parseWechatArticle（原来 #publish_time 只要非空就不看 ct，解析不出来时退回今天。真实页面会渲染“6月11日”这种没有年份的日期）',
    reproduce: ({ publishTime, ct }) => {
      const today = () => new Date().toISOString().split('T')[0];
      const before = today();
      const { pubDate } = parseWechatArticle(
        wrapArticle('<p>x</p>', `<em id="publish_time">${publishTime}</em>`, `<script>var ct = "${ct}";</script>`),
        ARTICLE_URL
      );
      return pubDate === before || pubDate === today() ? '抓取当天' : pubDate;
    },
  },
  {
    severity: '外观（日期错）',
    invariant: 'pubDate 与本机时区无关',
    fixed: true, // 2026-12-24 已修复
    input: { publishTime: 'May 8, 2026', zone: 'Asia/Shanghai' },
    actual: '2026-05-07',
    expected: '2026-05-08',
    srcLocation: 'src/lib/parser.ts parseDateText（原来兜底分支按本机时区解析、按 UTC 取日期，东八区会早一天）',
    reproduce: ({ publishTime, zone }) => withTimeZone(zone, () => parseWechatArticle(
      wrapArticle('<p>x</p>', `<em id="publish_time">${publishTime}</em>`),
      ARTICLE_URL
    ).pubDate),
  },
  {
    severity: '外观',
    invariant: '(sourceUrl, processingGoal) 不同则加工包 ID 不同',
    input: [['https://mp.weixin.qq.com/s/a', null], ['https://mp.weixin.qq.com/s/a', '__general__']],
    actual: true,
    expected: false,
    srcLocation: 'src/lib/pack-manifest.ts:172-176（null 用字面量 __general__ 顶替；同理 "a\\nb"+"c" 与 "a"+"b\\nc" 也相同）',
    reproduce: ([first, second]) => computePackId(...first) === computePackId(...second),
  },
];

(async () => {
  // ---------------------------------------------------------------------------
  // 去重键 1：重新序列化（new URL(u).href）不改变键；不是 URL 的输入原样返回
  const genLong = () => `${pick(['http', 'https'])}://mp.weixin.qq.com/s?__biz=${str(ALNUM, 2, 12)}${pick(['', '==', '%3D%3D'])}&mid=${range(1, 1e9)}${chance(0.7) ? `&idx=${range(1, 8)}` : ''}${pick(['', '&sn=ab', '#rd', '&scene=1#wechat_redirect'])}`;
  const genAnyUrl = () => pick([
    genLong,
    () => `https://mp.weixin.qq.com/s/${str(SHORT_ID, 1, 22)}${pick(['', '?x=1', '#rd', '/'])}`,
    () => `${pick(['http://', 'https://', 'HTTPS://', '//', '', 'ftp://'])}${pick(['mp.weixin.qq.com', 'MP.WEIXIN.QQ.COM', 'example.com', '例子.测试', 'a.b:8080', 'user:pw@host', '[::1]', '127.1'])}${str([...NASTY, '/s', '?', '&', '__biz=', 'mid=', 'idx='], 0, 8)}`,
    () => str(NASTY, 0, 6),
  ])();
  await forAll('去重键对重新序列化稳定', 3000, genAnyUrl, (raw) => {
    const key = wechatArticleKey(raw);
    assert.strictEqual(typeof key, 'string');
    let href;
    try {
      href = new URL(raw).href;
    } catch {
      assert.strictEqual(key, raw);
      return;
    }
    assert.strictEqual(wechatArticleKey(href), key);
    assert.strictEqual(wechatArticleKey(new URL(href).href), key);
  });

  // 去重键 2（穷举）：16 个 biz × 10 个 mid × 8 个 idx = 1280 篇，键两两不同；
  // 取值故意互为前缀 / 只差大小写 / 只差补位。idx 省略等价于 idx=1。
  const BIZ = ['Mz', 'MzA', 'MzA=', 'MzA==', 'mza==', 'MZA==', 'MzA3', 'MzA3MjM1', 'MzA3MjM1Mw==', '0', '00', 'A1', 'a1', 'MzI3NQ==', 'MzI3NQ', 'x'];
  const MID = ['1', '10', '100', '2247489108', '2247489109', '22474891080', '02247489108', '9', '99', '224748910'];
  const longKeys = new Map();
  exhaust('去重键互不相同（长链）', BIZ.flatMap((biz) => MID.flatMap((mid) => [1, 2, 3, 4, 5, 6, 7, 8].map((idx) => ({ biz, mid, idx })))), ({ biz, mid, idx }) => {
    const key = wechatArticleKey(`https://mp.weixin.qq.com/s?__biz=${biz}&mid=${mid}&idx=${idx}`);
    assert.ok(!longKeys.has(key), `与 ${JSON.stringify(longKeys.get(key))} 撞键`);
    longKeys.set(key, { biz, mid, idx });
    if (idx === 1) {
      assert.strictEqual(wechatArticleKey(`https://mp.weixin.qq.com/s?mid=${mid}&__biz=${biz}`), key);
    }
  });
  assert.strictEqual(longKeys.size, 1280);
  // 去重键 3（穷举）：长度 1–2 的全部短链 ID（64 + 64² = 4160 个）键两两不同，也不与长链撞
  const shortKeys = new Set();
  exhaust('去重键互不相同（短链）', [...SHORT_ID, ...SHORT_ID.flatMap((a) => SHORT_ID.map((b) => a + b))], (id) => {
    const key = wechatArticleKey(`https://mp.weixin.qq.com/s/${id}`);
    assert.ok(!shortKeys.has(key) && !longKeys.has(key));
    shortKeys.add(key);
  });
  assert.strictEqual(shortKeys.size, 4160);

  // ---------------------------------------------------------------------------
  // 抽链接 1（穷举 BMP 全部 65536 个码元）：能截断链接的字符恰好是"空白 + 文档列出的那些"，一个不多一个不少
  const DOCUMENTED_STOPS = '"\'<>()（）[]，。；！？、：“”‘’《》〈〉【】「」『』*`';
  exhaust('截断字符集合', Array.from({ length: 0x10000 }, (_, code) => code), (code) => {
    const c = String.fromCharCode(code);
    const stops = /\s/.test(c) || DOCUMENTED_STOPS.includes(c);
    assert.deepStrictEqual(extractWechatArticleUrls(`${ARTICLE_URL}${c}tail`), [stops ? ARTICLE_URL : `${ARTICLE_URL}${c}tail`]);
  });
  // 抽链接 2：结果都是原文（还原 &amp; 后）的子串、都是公众号文章链接、无重复、不含截断字符；
  // 对结果再抽一次不变（含 &amp;amp; 的输入除外，见已知反例）
  const SOUP = ['https://mp.weixin.qq.com/s/', 'http://mp.weixin.qq.com/s?', 'https://mp.weixin.qq.com/s', 'mp.weixin.qq.com', 'https://',
    'http', '&amp;', 'amp;', '&', '#rd', '__biz=Mz==', 'mid=1', 'abc', 'AbC_d-1', '/', '?', '看', '这篇', ...DOCUMENTED_STOPS, ' ', '\n', '\r\n', '\t',
    '“', '”', '.', ',', '*', '`', '|', '\\', '%20', '\u200b', '😀', '@', ':', ';'];
  await forAll('抽链接的结果性质', 4000, () => str(SOUP, 0, 14), (text) => {
    const urls = extractWechatArticleUrls(text);
    const decoded = text.replace(/&amp;/g, '&');
    assert.strictEqual(new Set(urls).size, urls.length);
    for (const url of urls) {
      assert.ok(decoded.includes(url));
      assert.ok(looksLikeWechatArticleUrl(url));
      assert.ok(![...url].some((c) => /\s/.test(c) || DOCUMENTED_STOPS.includes(c)));
    }
    if (!urls.some((url) => url.includes('&amp;'))) {
      for (const joiner of ['\n', ' ', '，', '\r\n']) {
        assert.deepStrictEqual(extractWechatArticleUrls(urls.join(joiner)), urls);
      }
    }
    // 单调：在后面追加一行文字，不会改变已有结果的前缀
    assert.deepStrictEqual(extractWechatArticleUrls(`${text}\n追加一行`).slice(0, urls.length), urls);
  });

  // 识别为文章链接的字符串，主机一定是 mp.weixin.qq.com、协议一定是 http(s)、不带用户名。
  // 路径不在保证之内：/s/../x 会被 URL 规范化带出 /s（只影响抓到哪一页，不影响抓哪台主机）。
  const SUFFIX = [...NASTY, '@evil.com', '\\@evil.com', '#@evil.com', '?@evil.com', '//evil.com', '%2f', '%40', ':80', '\\\\evil.com', '/../..', ';', 'evil.com/'];
  await forAll('文章链接的主机不可伪造', 3000, () => `${pick(['http', 'https'])}://mp.weixin.qq.com/s${pick(['/', '?'])}${str(SUFFIX, 0, 6)}`, (value) => {
    assert.ok(looksLikeWechatArticleUrl(value));
    const url = new URL(value);
    assert.strictEqual(url.hostname, 'mp.weixin.qq.com');
    assert.match(url.protocol, /^https?:$/);
    assert.strictEqual(url.username + url.password, '');
  });

  // ---------------------------------------------------------------------------
  // 文件名 1（穷举 65536 个码元 × 3 种位置）：只含日期、汉字、字母数字，不含路径分隔符和点号
  const SAFE_NAME = /^\d{4}-\d{2}-\d{2}-[一-龥a-zA-Z0-9]+\.md$/;
  exhaust('文件名字符集', Array.from({ length: 0x10000 }, (_, code) => code), (code) => {
    const c = String.fromCharCode(code);
    for (const title of [c, `a${c}b`, `${c}${c}`]) {
      assert.match(generateFilename(title, '2026-05-08'), SAFE_NAME);
    }
  });
  // 文件名 2（穷举长度 0–400 × 3 种字符宽度）：不超过 240 字节，截断不劈开多字节字符，且尽量用满
  exhaust('文件名长度上限', Array.from({ length: 401 }, (_, n) => n), (n) => {
    for (const unit of ['a', '中', 'a中']) {
      const name = generateFilename(unit.repeat(n), '2026-05-08');
      const bytes = Buffer.byteLength(name);
      assert.ok(bytes <= 240);
      assert.strictEqual(Buffer.from(name).toString(), name);
      assert.match(name, SAFE_NAME);
      const kept = name.slice('2026-05-08-'.length, -'.md'.length);
      assert.ok(n === 0 ? kept === 'untitled' : unit.repeat(n).startsWith(kept));
      assert.ok(n === 0 || kept.length === unit.length * n || bytes > 240 - 3, '没截断，或者再多一个字就超限');
    }
  });
  // 文件名 3：任意刁钻标题 / 日期，结果都是归档目录的直接子文件；日期非法时退回今天
  const archiveDir = path.join(tempRoot, 'archive');
  await forAll('文件名不逃出归档目录', 3000, () => ({
    title: str([...NASTY, 'CON', 'nul', '.md', '.', '~', '$(x)', 'ａ', '😀', '\u202e'], 0, 10),
    pubDate: pick(['2026-05-08', '2026-05-08', '1999-12-31', '2026-05-08\n', '../2026-05-08', '2026-5-8', '２０２６-０５-０８', '2026-05-08/..', '', '0000-00-00', '2026-05-08 ']),
  }), ({ title, pubDate }) => {
    const before = new Date().toISOString().split('T')[0];
    const name = generateFilename(title, pubDate);
    const after = new Date().toISOString().split('T')[0];
    assert.match(name, SAFE_NAME);
    assert.strictEqual(path.basename(name), name);
    assert.strictEqual(path.win32.basename(name), name);
    assert.strictEqual(path.dirname(path.resolve(archiveDir, name)), archiveDir);
    assert.ok(Buffer.byteLength(name) <= 240);
    const prefix = name.slice(0, 10);
    assert.ok(/^\d{4}-\d{2}-\d{2}$/.test(pubDate) ? prefix === pubDate : prefix === before || prefix === after);
    // 同一输入永远得到同一名字
    assert.strictEqual(generateFilename(title, pubDate), name);
  });

  // ---------------------------------------------------------------------------
  // SSRF 1（穷举）：全部 65536 个 a.b.*.* 网段 × 2 组尾数 × 8 种写法
  // （点分十进制 / 逐段十六进制 / 逐段八进制 / 单个十进制整数 / 单个十六进制整数 / 两段式 / 三段式 / 末尾带点），
  // 放行当且仅当不在回环、内网、链路本地、0.0.0.0/8、192.0.2.0/24 之内。
  let ipv4Checked = 0;
  const startedIpv4 = Date.now();
  for (let a = 0; a < 256; a++) {
    for (let b = 0; b < 256; b++) {
      for (const [c, d] of [[2, 1], [77, 254]]) {
        const dotted = `${a}.${b}.${c}.${d}`;
        const number = a * 16777216 + b * 65536 + c * 256 + d;
        const expected = !isBlockedQuad(a, b, c);
        for (const host of [
          dotted,
          `0x${a.toString(16)}.0x${b.toString(16)}.0x${c.toString(16)}.0x${d.toString(16)}`,
          `0${a.toString(8)}.0${b.toString(8)}.0${c.toString(8)}.0${d.toString(8)}`,
          String(number),
          `0x${number.toString(16)}`,
          `${a}.${b * 65536 + c * 256 + d}`,
          `${a}.${b}.${c * 256 + d}`,
          `${dotted}.`,
        ]) {
          ipv4Checked++;
          let hostname = null;
          try {
            hostname = assertSafeArticleUrl(`http://${host}/`).hostname;
          } catch {
            // 被拒绝
          }
          if ((hostname !== null) !== expected || (hostname !== null && hostname !== dotted)) {
            assert.fail(`http://${host}/ （即 ${dotted}）应当${expected ? '放行' : '拒绝'}，实际${hostname === null ? '拒绝' : `放行为 ${hostname}`}`);
          }
        }
      }
    }
  }
  totalCases += ipv4Checked;
  assert.strictEqual(ipv4Checked, 65536 * 2 * 8);
  if (process.env.PROP_TIMING) {
    console.error(`${Date.now() - startedIpv4}ms\t穷举\tIPv4 全部写法`);
  }
  // SSRF 2（穷举 IPv6 首段 0x0000–0xffff）：[h::1] 被拒当且仅当它是 ::1、fc00::/7 或 fe80::/10
  exhaust('IPv6 首段', Array.from({ length: 0x10000 }, (_, h) => h), (h) => {
    const blocked = h === 0 || (h & 0xfe00) === 0xfc00 || (h & 0xffc0) === 0xfe80;
    assert.strictEqual(accepts(`http://[${h.toString(16)}::1]/`), !blocked);
  });
  // SSRF 3（穷举）：回环 / 未指定地址的各种写法 × localhost 的大小写与子域 × 用户名伪装
  const LOOPBACKS = ['[::1]', '[0:0:0:0:0:0:0:1]', '[0000:0000:0000:0000:0000:0000:0000:0001]', '[::0:1]', '[0::1]', '[::0001]', '[::]', '[0::]', '[0:0:0:0:0:0:0:0]', '[::0]',
    'localhost', 'LOCALHOST', 'LocalHost', 'a.localhost', 'A.B.LOCALHOST', 'ｌｏｃａｌｈｏｓｔ', 'local%68ost', '１２７.０.０.１', '127。0。0。1', '127.1', '0', '0x7f.1'];
  exhaust('回环写法', LOOPBACKS.flatMap((host) => ['', 'mp.weixin.qq.com@', 'user:pw@'].flatMap((userinfo) => ['', ':8080'].map((port) => `http://${userinfo}${host}${port}/s/abc`))), (url) => {
    assert.strictEqual(accepts(url), false);
  });

  // 图片本地化：只请求过得了安全校验的地址，重定向每一跳都重新校验且最多 3 跳；
  // 成功的图片改写成 ./<资源目录>/imgN.<白名单扩展名>，文件确实落在资源目录里，失败的保留原地址。
  const SAFE_IMAGES = ['https://mmbiz.qpic.cn/a?wx_fmt=png', 'http://cdn.example.com/b.jpg', 'https://93.184.216.34/c.gif', 'https://img.example.org/d/../../e.webp?wx_fmt=../../x'];
  const UNSAFE_IMAGES = ['http://127.0.0.1/x.png', 'http://localhost:8080/a', 'http://169.254.169.254/latest/meta-data/', 'http://10.0.0.8/a',
    'http://[::1]/a', 'file:///etc/passwd', 'ftp://example.com/a.png', 'http://2130706433/a', 'http://0x7f.1/a', '/relative.png', 'javascript:alert(1)', '', 'http://192.168.0.1/'];
  // 重定向目标只取绝对地址（相对的 Location 会落回当前的安全主机）
  const UNSAFE_REDIRECTS = UNSAFE_IMAGES.filter((url) => /^[a-z]+:/.test(url));
  await forAll('图片本地化不越界', 2000, () => Array.from({ length: range(1, 4) }, (_, i) => {
    const safe = chance(0.6);
    return {
      src: safe ? `${pick(SAFE_IMAGES)}${pick(['&', '?'])}n=${i}` : pick(UNSAFE_IMAGES),
      safe,
      // 每一跳：重定向到安全 / 不安全地址；最后落到某个状态码
      hops: Array.from({ length: range(0, 5) }, (_, k) => (chance(0.8) ? `https://cdn.example.com/hop/${i}/${k}` : pick(UNSAFE_REDIRECTS))),
      finalStatus: pick([200, 200, 200, 204, 206, 404, 500]),
      contentType: pick(['image/png', 'image/jpeg; charset=binary', 'IMAGE/GIF', 'image/webp', 'text/html', '../../evil', '']),
    };
  }), async (images, caseIndex) => {
    const dir = path.join(tempRoot, `img${caseIndex}`);
    const assets = path.join(dir, 'article.assets');
    const plan = new Map();
    for (const image of images.filter((candidate) => candidate.safe)) {
      const chain = [image.src, ...image.hops];
      chain.forEach((url, k) => {
        plan.set(new URL(url, 'https://base.invalid/').href, k < chain.length - 1
          ? new Response(null, { status: pick([301, 302, 307]), headers: { location: chain[k + 1] } })
          : new Response(image.finalStatus === 204 ? null : 'IMG', { status: image.finalStatus, headers: image.contentType ? { 'content-type': image.contentType } : {} }));
      });
    }
    const html = images.map((image) => `<p><img src="${image.src}"></p>`).join('') + '<img src="data:image/gif;base64,R0">';
    let result;
    const requests = await withFakeFetch((url) => plan.get(url) || pngResponse(), async () => {
      result = await localizeImages(html, assets, 'article.assets');
    });
    for (const request of requests) {
      assert.strictEqual(request.redirect, 'manual');
      assert.ok(plan.has(request.url), `请求了计划外的地址 ${request.url}`);
      assert.ok(!UNSAFE_REDIRECTS.some((unsafe) => request.url === new URL(unsafe).href));
    }
    assert.ok(requests.length <= images.filter((image) => image.safe).length * 4);
    // 空 src 不算图片（2026-12-03 起不计入 total）
    assert.strictEqual(result.total, images.filter((image) => image.src !== '').length);
    const rewritten = [...result.content.matchAll(/<img src="([^"]*)"/g)].map((match) => match[1].replace(/&amp;/g, '&'));
    let downloaded = 0;
    images.forEach((image, i) => {
      // 走完重定向链：前 3 跳之内落到 200 才算成功
      const blockedAt = image.hops.findIndex((hop) => UNSAFE_REDIRECTS.includes(hop));
      const reachable = image.safe && blockedAt === -1 && image.hops.length <= 3 && image.finalStatus === 200;
      if (reachable) {
        downloaded++;
        assert.match(rewritten[i], /^\.\/article\.assets\/img\d+\.(jpg|png|gif|webp)$/);
        assert.ok(fs.existsSync(path.join(dir, rewritten[i])));
      } else {
        assert.strictEqual(rewritten[i], image.src);
      }
    });
    assert.strictEqual(result.downloaded, downloaded);
    assert.strictEqual(rewritten[images.length], 'data:image/gif;base64,R0');
    // 目录里只有 imgN.ext，没有别的东西；一张都没下成时不留空目录
    const files = fs.existsSync(assets) ? fs.readdirSync(assets) : [];
    assert.strictEqual(files.length, downloaded);
    assert.strictEqual(fs.existsSync(assets), downloaded > 0);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // ---------------------------------------------------------------------------
  // 导入布局（穷举）：4 种文档化的布局 × 前置空行 0–2 × 表头后空行 0–1 × 首行是否缺目录，
  // 每个链接都按原样导入，行号等于表格里的物理行号。
  const layouts = [];
  for (const header of [null, ['微信文章', '目标地址'], ['序号', '微信文章', '目标地址'], ['序号', '链接', '文件地址']]) {
    for (const legacy of header ? [header.length === 3] : [false, true]) {
      for (const leading of [0, 1, 2]) {
        for (const gap of [0, 1]) {
          for (const firstHasPath of [true, false]) {
            layouts.push({ header, legacy, leading, gap: header ? gap : 0, firstHasPath });
          }
        }
      }
    }
  }
  for (const layout of layouts) {
    totalCases++;
    const rows = Array.from({ length: layout.leading }, () => []);
    if (layout.header) {
      rows.push(layout.header, ...Array.from({ length: layout.gap }, () => []));
    }
    const expected = [];
    [['one', layout.firstHasPath ? '/out/1' : ''], ['two', '/out/2'], [null, '/out/3'], ['four', '/out/4']].forEach(([id, outputPath], i) => {
      const url = id ? `https://mp.weixin.qq.com/s/${id}` : '';
      rows.push(layout.legacy ? [i + 1, url, outputPath] : [url, outputPath]);
      if (id) {
        expected.push({ rowNumber: rows.length, url, outputPath });
      }
    });
    assert.deepStrictEqual(await importSheet(rows), { seen: expected, skipped: 1 }, JSON.stringify(layout));
  }

  // ---------------------------------------------------------------------------
  // 加工包 1：canonicalJson 与键的书写顺序无关，输出是合法 JSON 且不丢信息，不同的值得到不同的串
  // 需要转义的键只留一个：Node 24.14 的 JSON.parse 会把形状相同的两个对象里的 "\"" 读成 "\\"（引擎问题，与本项目无关）
  const JSON_KEYS = ['a', 'b', '10', '9', '', 'A', '__proto__', 'constructor', '键', 'a b', '\\'];
  const genJson = (depth) => {
    switch (int(depth > 2 ? 4 : 6)) {
      case 0: return null;
      case 1: return chance(0.5);
      case 2: return pick([0, 1, -1, 1.5, 1e21, 1e-7, 2 ** 53, range(-1000, 1000)]);
      case 3: return str(NASTY, 0, 4);
      case 4: return Array.from({ length: range(0, 4) }, () => genJson(depth + 1));
      default: return Object.fromEntries(shuffle(JSON_KEYS).slice(0, range(0, 5)).map((key) => [key, genJson(depth + 1)]));
    }
  };
  const reorder = (value) => {
    if (Array.isArray(value)) {
      return value.map(reorder);
    }
    if (value && typeof value === 'object') {
      return Object.fromEntries(shuffle(Object.entries(value)).map(([key, child]) => [key, reorder(child)]));
    }
    return value;
  };
  await forAll('canonicalJson 规范性', 3000, () => ({ a: genJson(0), b: genJson(0) }), ({ a, b }) => {
    const text = canonicalJson(a);
    assert.strictEqual(canonicalJson(reorder(a)), text);
    assert.deepStrictEqual(JSON.parse(text), a);
    assert.strictEqual(canonicalJson(JSON.parse(text)), text);
    assert.strictEqual(text === canonicalJson(b), JSON.stringify(JSON.parse(text)) === JSON.stringify(JSON.parse(canonicalJson(b))));
  });
  // 加工包 2（穷举 10 个来源 × 10 个目标 = 100 组）：包 ID、来源 ID 两两不同；
  // 取值互为前缀或只差空白 / 大小写。不含 __general__ 和带换行的取值（已知反例）。
  const SOURCES = ['https://mp.weixin.qq.com/s/a', 'https://mp.weixin.qq.com/s/a ', 'https://mp.weixin.qq.com/s/A', 'https://mp.weixin.qq.com/s/a?x=1',
    'https://mp.weixin.qq.com/s/a#rd', 'http://mp.weixin.qq.com/s/a', 'a', 'a ', '', ' '];
  const GOALS = [null, 'g', 'G', 'g ', ' g', '', '__general', '_general__', 'general', 'null'];
  const packIds = new Set();
  exhaust('加工包 ID 互不相同', SOURCES.flatMap((source) => GOALS.map((goal) => [source, goal])), ([source, goal]) => {
    const id = computePackId(source, goal);
    assert.match(id, /^[0-9a-f]{64}$/);
    assert.ok(!packIds.has(id));
    packIds.add(id);
    assert.strictEqual(computePackId(source, goal), id);
  });
  assert.strictEqual(new Set(SOURCES.map(computeSourceId)).size, SOURCES.length);
  // 加工包 3：派生文件路径都是各层目录的直接子文件，候选 ID（L2-01 … L2-99 穷举）不会带出目录
  const VAULT = path.resolve('/vault');
  await forAll('加工包派生路径不越界', 2000, () => ({
    sourceFile: path.join(VAULT, 'L1_原文', 'WeChat', `${str([...NASTY.filter((piece) => !piece.includes('/') && piece !== '\u0000'), 'T', '2026-05-08-'], 1, 6)}${pick(['.md', '', '.MD', '.tar.gz'])}`),
    sourceUrl: str(NASTY, 1, 6),
    goal: chance(0.3) ? null : str(NASTY, 0, 4),
    revision: range(1, 999),
    item: range(1, 99),
  }), ({ sourceFile, sourceUrl, goal, revision, item }) => {
    const packId = computePackId(sourceUrl, normalizeProcessingGoal(goal));
    const itemId = `L2-${String(item).padStart(2, '0')}`;
    const derived = [
      [packFilePath(VAULT, sourceFile, packId, revision), 'Inbox'],
      [atomicNoteFilePath(VAULT, sourceFile, packId, revision, itemId), FOLDER_L2],
      [materialsFilePath(VAULT, sourceFile, sourceUrl), FOLDER_L3],
      [reflectionFilePath(VAULT, sourceFile, sourceUrl), FOLDER_L4],
    ];
    for (const [file, folder] of derived) {
      assert.strictEqual(path.dirname(file), path.join(VAULT, folder));
      assert.ok(file.endsWith('.md'));
      assert.strictEqual(toWikiPath(VAULT, file), `${folder}/${path.basename(file).replace(/\.md$/i, '')}`);
    }
    assert.strictEqual(new Set(derived.map(([file]) => file)).size, derived.length);
    assert.strictEqual(normalizeProcessingGoal(normalizeProcessingGoal(goal)), normalizeProcessingGoal(goal));
  });

  // ---------------------------------------------------------------------------
  // Frontmatter 往返：任意刁钻的标题 / 作者 / 来源链接写进去再读出来，逐字段全等；
  // 正文（不以 --- 开头的，见已知反例）只允许补一个结尾换行。
  const roundTripFile = path.join(tempRoot, 'round-trip.md');
  const BODY = NASTY.filter((piece) => piece !== '\ud83d' && piece !== '\ufeff');
  await forAll('frontmatter 往返', 2500, () => {
    let body = str(BODY, 0, 10);
    if (body.startsWith('---')) {
      body = `正文${body}`;
    }
    return {
      meta: {
        title: str(NASTY, 0, 8),
        author: str(NASTY, 0, 5),
        wechatName: str(NASTY, 0, 5),
        pubDate: pick(['2026-05-08', '2026-13-45', '', 'null', '1e3']),
        sourceUrl: chance(0.5) ? genAnyUrl() : `https://mp.weixin.qq.com/s/${str(NASTY, 0, 4)}`,
        archivedAt: pick(['2026-05-08T00:00:00.000Z', '2026-05-08', 'yes']),
        // 与 buildMeta 一致恒为空数组。（gray-matter 会 trim 整段 YAML，所以排在最后的值若以全角空格 / nbsp 结尾会被吃掉；
        // 现在最后一个字段是 tags 且恒为 []，碰不到。）
        tags: [],
      },
      body,
    };
  }, async ({ meta, body }) => {
    const before = JSON.stringify(meta);
    await writeArticleFile(roundTripFile, body, meta);
    const saved = matter(fs.readFileSync(roundTripFile, 'utf8'));
    assert.deepStrictEqual(saved.data, meta);
    assert.strictEqual(JSON.stringify(meta), before, '不改调用方的 meta');
    assert.strictEqual(saved.content, body.endsWith('\n') ? body : `${body}\n`);
    // 去重依赖这一点：读回来的 sourceUrl 的键与写进去时一致
    assert.strictEqual(wechatArticleKey(saved.data.sourceUrl), wechatArticleKey(meta.sourceUrl));
  });

  // ---------------------------------------------------------------------------
  // Markdown 围栏：代码行里出现零散反引号也不破坏围栏（整行以 ``` 开头的见已知反例）
  const FENCE_CHARS = ['`', '``', '`x`', 'a', ' ', '~~~', '#', '*', '_', '<', '>', '&', '|', '\\', '[x](y)', '    ', '\t', '中'];
  await forAll('Markdown 围栏完整', 2000, () => Array.from({ length: range(1, 5) }, () => {
    const line = str(FENCE_CHARS, 1, 8);
    return /^\s*```/.test(line) || !/\S/.test(line) ? `x${line}` : line;
  }), (lines) => {
    const html = `<p>前</p><pre><code>${lines.join('\n').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</code></pre><p>后</p>`;
    assert.strictEqual(convertArticleHtmlToMarkdown(html), `前\n\n\`\`\`\n${lines.join('\n')}\n\`\`\`\n\n后`);
  });

  // ---------------------------------------------------------------------------
  // 镜像站直链还原：返回值要么是 null，要么主机恰为 mp.weixin.qq.com、路径以 /s 开头、过得了安全校验
  const MIRROR_SOUP = ['https://mp.weixin.qq.com/s', 'http://mp.weixin.qq.com/s/', 'https:\\/\\/mp.weixin.qq.com\\/s?', 'HTTPS://MP.WEIXIN.QQ.COM/s/',
    'https://mp.weixin.qq.com.evil.com/s/', 'https://evil.com/?u=', 'https://mp.weixin.qq.com@evil.com/s/x', 'https://mp.weixin.qq.com/sx',
    '&amp;', '&#x2f;', '&#63;', '&#61;', '__biz=Mz', 'mid=1', 'abc', '/', '?', '#', '@', '"', "'", '<', '>', ' ', '.', ')', ']', '}', ';', '\n', '\\', '%0a'];
  await forAll('镜像直链只会是公众号文章地址', 3000, () => str(MIRROR_SOUP, 0, 10), (html) => {
    const url = extractWeixinUrl(html);
    if (url === null) {
      return;
    }
    const parsed = new URL(url);
    assert.strictEqual(parsed.hostname, 'mp.weixin.qq.com');
    assert.match(parsed.protocol, /^https?:$/);
    assert.ok(parsed.pathname === '/s' || parsed.pathname.startsWith('/s/'));
    assert.strictEqual(parsed.username + parsed.password, '');
    assert.ok(accepts(url));
  });

  // ---------------------------------------------------------------------------
  for (const known of KNOWN_COUNTEREXAMPLES) {
    totalCases++;
    const actual = await known.reproduce(known.input);
    if (known.fixed) {
      // 已修复的反例留作回归：现在必须得到当初期望的结果
      assert.deepStrictEqual(actual, known.expected, `已修复的问题又坏了（${known.invariant}；输入: ${JSON.stringify(known.input)}）`);
      continue;
    }
    assert.deepStrictEqual(
      actual,
      known.actual,
      `已知反例不再复现（${known.invariant}；输入: ${JSON.stringify(known.input)}；现在得到 ${JSON.stringify(actual)}）。`
        + `如果是 ${known.srcLocation} 修好了，请把它挪进上面对应的通过属性，并从 KNOWN_COUNTEREXAMPLES 删除。`
    );
    assert.notDeepStrictEqual(actual, known.expected);
  }

  fs.rmSync(tempRoot, { recursive: true, force: true });
  console.log(`invariant tests passed (${totalCases} cases, ${KNOWN_COUNTEREXAMPLES.filter((entry) => !entry.fixed).length} known counterexamples open, ${KNOWN_COUNTEREXAMPLES.filter((entry) => entry.fixed).length} fixed and pinned, seed ${SEED})`);
})().catch((error) => {
  fs.rmSync(tempRoot, { recursive: true, force: true });
  console.error(error);
  console.error(`复现: PROP_SEED=${SEED} node tests/invariants.test.js`);
  process.exit(1);
});
