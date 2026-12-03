// 历史 bug 的属性测试：每条修复提交对应一条"对所有生成输入都成立"的属性。
// 复现失败用例：PROP_SEED=<种子> node tests/properties.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const childProcess = require('child_process');
const { createHash } = require('crypto');
const { promisify } = require('util');
const cheerio = require('cheerio');
const matter = require('gray-matter');
const XLSX = require('xlsx');
const {
  assertSafeArticleUrl,
  extractWechatArticleUrls,
  looksLikeWechatArticleUrl,
  wechatArticleKey,
} = require('../dist/lib/url');
const { parseWechatArticle, fetchArticleHtmlFromPage } = require('../dist/lib/parser');
const { convertArticleHtmlToMarkdown } = require('../dist/lib/markdown');
const {
  findArticleBySourceUrl,
  reserveArticleFilePath,
  saveArticle,
  withSourceUrlLock,
} = require('../dist/lib/storage');
const { importText, importWorkbook, readTextImportRows } = require('../dist/lib/importer');
const { hasMirrorColumnPageSkeleton, isMirrorColumnUrl, parseColumnPage } = require('../dist/lib/mirror');
const { resolveConfigLayers } = require('../dist/lib/config');
const { isJsonOutputRequested, normalizeCliArgs, parseFetchArgs } = require('../dist/lib/cli');
const { validateInitialManifest, validatePackManifest } = require('../dist/lib/pack-manifest');
const { resolveArchivePath } = require('../dist/commands/fetch');
const { CommandError } = require('../dist/lib/command-error');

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
        `属性失败: ${name}\n  复现: PROP_SEED=${SEED} node tests/properties.test.js\n  第 ${i} 个用例: ${JSON.stringify(input)}`
      );
      throw error;
    }
  }
  if (process.env.PROP_TIMING) {
    console.error(`${Date.now() - startedAt}ms\t${runs}\t${name}`);
  }
}

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wechat-notebank-props-'));
let tempCounter = 0;
const tempDir = () => {
  const dir = path.join(tempRoot, `d${tempCounter++}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
};

// 在 url 对应的位置摆一把别人的锁，看 waitMs 内能不能抢到；抢不到就模拟属主释放，再确认能拿到并归还
async function contendLock(lock, dir, url, state, old, waitMs) {
  const lockPath = path.join(
    dir,
    '.alskai-notebank-locks',
    `${createHash('sha256').update(wechatArticleKey(url)).digest('hex')}.lock`
  );
  fs.mkdirSync(lockPath, { recursive: true });
  if (state.owner || state.raw) {
    fs.writeFileSync(path.join(lockPath, 'owner.json'), state.raw || JSON.stringify(state.owner));
  }
  if (old) {
    const longAgo = new Date(Date.now() - 120_000);
    fs.utimesSync(lockPath, longAgo, longAgo);
  }
  const held = lock(dir, url, async () => 'held');
  let timer;
  const quick = await Promise.race([
    held.then(() => true),
    new Promise((resolve) => {
      timer = setTimeout(() => resolve(false), waitMs);
    }),
  ]);
  clearTimeout(timer);
  if (!quick) {
    // 和真实释放一样先整体改名再删，不留"目录还在但已清空"的瞬间
    fs.renameSync(lockPath, `${lockPath}.released-by-test`);
    fs.rmSync(`${lockPath}.released-by-test`, { recursive: true, force: true });
  }
  assert.strictEqual(await held, 'held');
  assert.ok(!fs.existsSync(lockPath), '用完要释放');
  return quick ? '立即接管' : '等属主释放';
}

// 已知反例：属性在这些输入上不成立。这里断言它们"现在仍能复现"，
// 所以哪天有人修了 bug，本文件会在这里报错，提醒把用例挪进上面的通过属性。
const KNOWN_COUNTEREXAMPLES = [
  {
    invariant: '12c1c31：属主信息无效的锁，只有足够旧（45 秒）才允许接管',
    input: '锁目录存在、里面没有 owner.json、刚创建（POSIX）',
    actual: '立即接管',
    expected: '等属主释放',
    srcLocation: 'src/lib/storage.ts:172（rename 能直接覆盖空目录，走不到 257 行的 45 秒判断）',
    skip: process.platform === 'win32',
    reproduce: () => contendLock(withSourceUrlLock, tempDir(), 'https://mp.weixin.qq.com/s/empty-fresh-lock', {}, false, 1000),
  },
  {
    invariant: '06dc117：代码块里的换行原样保留，包括空行',
    input: '<pre>a<br><br>b</pre>',
    actual: 'a\nb',
    expected: 'a\n\nb',
    srcLocation: 'src/lib/parser.ts:303（连续的换行哨兵被收成一个换行，<br><br> 和 <p><br></p> 表示的空行一起丢了）',
    reproduce: (input) => codeOf(input).text,
  },
  {
    invariant: '06dc117：代码块里的 br 是换行（每行一个 code 的写法也一样）',
    input: '<pre><code>a<br>b</code><code>c</code></pre>',
    actual: 'ab\nc',
    expected: 'a\nb\nc',
    srcLocation: 'src/lib/parser.ts:280-284（多个 code 的分支直接取 .text()，没走保留换行的那条路）',
    reproduce: (input) => codeOf(input).text,
  },
  {
    invariant: '111b99a：代码里的 nbsp 归一成普通空格',
    input: '<pre><code>a&nbsp;b</code></pre>',
    actual: 'a\u00a0b',
    expected: 'a b',
    srcLocation: 'src/lib/parser.ts:241（已经"干净"的代码块整块跳过，normalizeCodeText 没执行）',
    reproduce: (input) => codeOf(input).text,
  },
  {
    invariant: '111b99a：代码块声明的语言保留为 language-*',
    input: '<pre><code class="language-python"><span>def</span> f():</code></pre>',
    actual: undefined,
    expected: 'language-python',
    srcLocation: 'src/lib/parser.ts:338-347（只读 pre 上的 data-lang / class，code 上的语言在重建时丢掉）',
    reproduce: (input) => codeOf(input).lang,
  },
  {
    invariant: '111b99a：语言标签清洗后仍是原来那门语言',
    input: '<pre data-lang="c#"><code>x<br>y</code></pre>',
    actual: 'language-c',
    expected: 'language-c#（或 csharp）',
    srcLocation: 'src/lib/parser.ts:350-355（# 被直接删掉，C# 变成 C）',
    reproduce: (input) => codeOf(input).lang,
  },
];

const ALNUM = [...'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'];
const DIGITS = [...'0123456789'];
const SHORT_ID = [...ALNUM, '_', '-'];
const TRACKING = ['sn', 'chksm', 'scene', 'sessionid', 'clicktime', 'enterid', 'ascene', 'devicetype',
  'version', 'nettype', 'abtest_cookie', 'lang', 'exportkey', 'pass_ticket', 'wx_header', 'subscene',
  'mpshare', 'srcid', 'sharer_shareinfo', 'from', 'isappinstalled', 'poc_token', 'xtrack'];

// 一篇长链文章的身份，以及它的任意"同一篇"写法
function genArticle() {
  return {
    biz: str(ALNUM, 4, 14) + pick(['', '==', '=']),
    mid: pick(['1', '2', '9']) + str(DIGITS, 5, 9),
    idx: String(range(1, 8)),
  };
}
function longVariant({ biz, mid, idx }) {
  const bizKey = pick(['__biz', '%5F%5Fbiz', '_%5Fbiz', '%5f_biz']);
  const bizValue = chance(0.5) ? biz : biz.replace(/=/g, '%3D');
  const core = [`${bizKey}=${bizValue}`, `mid=${mid}`];
  if (idx !== '1' || chance(0.6)) {
    core.push(`idx=${idx}`);
  }
  const extras = shuffle(TRACKING).slice(0, range(0, 5)).map((name) => `${name}=${str(ALNUM, 0, 12)}`);
  const host = pick(['mp.weixin.qq.com', 'MP.WEIXIN.QQ.COM', 'mp.Weixin.qq.com']);
  return `${pick(['http', 'https'])}://${host}/s?${shuffle([...core, ...extras]).join('&')}${pick(['', '#rd', '#wechat_redirect', '#'])}`;
}
function shortVariant(id) {
  const query = chance(0.5) ? '' : `?${pick(TRACKING)}=${str(ALNUM, 0, 8)}`;
  return `${pick(['http', 'https'])}://${pick(['mp.weixin.qq.com', 'MP.WEIXIN.QQ.COM'])}/s/${id}${query}${pick(['', '#rd', '#wechat_redirect'])}`;
}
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
const parseBody = (body) => parseWechatArticle(wrapArticle(body), 'https://mp.weixin.qq.com/s/prop').content;
function codeOf(body) {
  const $code = cheerio.load(parseBody(body))('pre > code');
  return { text: $code.text(), lang: $code.attr('class') };
}
const escapeHtml = (text) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

(async () => {
  // ---------------------------------------------------------------------------
  // 06dc117 + 111b99a：代码块无论用 br / 块级标签 / 多个 code 分行，归档后行数和内容不变；
  // 输出恒为干净的 <pre><code>，语言标签保留，nbsp 变普通空格，再解析一次不再变化。
  // 不含：空行、多 code 分支里的 br、code 上的语言、带 # 的语言名（见 KNOWN_COUNTEREXAMPLES），
  // 以及正文里的 ``` 围栏（见 invariants.test.js）。
  const CODE_CHARS = [...'abcXYZ019<>&"\'{}();=#/\\*_-+.$|~!?:,', '中', '文', '├', '─', ' ', ' ', '\t'];
  const LANGS = ['js', 'bash', 'python', 'c++', 'objective-c', 'Go', 'TypeScript', 'JSON', 'f_sharp'];
  const genCodeLine = () => {
    const line = ' '.repeat(pick([0, 0, 2, 4, 8])) + str(CODE_CHARS, 1, 18);
    return /\S/.test(line) ? line : `${line}x`;
  };
  // 一行代码渲染成 HTML：随机切段包 span，空格随机写成 &nbsp;
  const renderLine = (line) => {
    const cut = range(0, line.length);
    return [line.slice(0, cut), line.slice(cut)]
      .filter(Boolean)
      .map((chunk) => {
        const html = escapeHtml(chunk).replace(/ /g, () => (chance(0.2) ? '&nbsp;' : ' '));
        return chance(0.5) ? `<span class="code-snippet__keyword">${html}</span>` : html;
      })
      .join('');
  };
  await forAll('06dc117/111b99a 代码块换行与归一化', 1200, () => {
    const lines = Array.from({ length: range(1, 6) }, genCodeLine);
    const lang = chance(0.6) ? pick(LANGS) : '';
    const preAttrs = lang
      ? pick([` data-lang="${lang}"`, ` class="code-snippet__${lang}"`, ` class="x language-${lang}"`,
        ` class="code-snippet__other" data-lang="${lang}"`])
      : pick(['', ' style="white-space: normal;"']);
    const rendered = lines.map(renderLine);
    const gap = pick(['', '\n', '\n    ']);
    const shape = pick(['br-in-code', 'br-in-pre', 'blocks', 'multi-code', 'snippet-fix', 'table']);
    let html;
    if (shape === 'br-in-code') {
      html = `<pre${preAttrs}><code>${rendered.join(pick(['<br>', '<br/>', '<br />']))}</code></pre>`;
    } else if (shape === 'br-in-pre') {
      html = `<pre${preAttrs}>${rendered.join('<br>')}</pre>`;
    } else if (shape === 'blocks') {
      const tag = pick(['p', 'div', 'section', 'li']);
      html = `<pre${preAttrs}><code>${rendered.map((line) => `<${tag}>${line}</${tag}>`).join(gap)}</code></pre>`;
    } else if (shape === 'table') {
      html = `<pre${preAttrs}><table><tbody>${rendered.map((line) => `<tr><td>${line}</td></tr>`).join('')}</tbody></table></pre>`;
    } else {
      // 多 code 分支至少两行；单行时不留源码空白，避免落到另一条分支
      const codes = rendered.map((line) => `<code style="display: flex;"><span leaf="">${line}</span></code>`);
      const pre = `<pre${preAttrs}>${codes.join(codes.length > 1 ? gap : '')}</pre>`;
      html = shape === 'snippet-fix'
        ? `<section class="code-snippet__fix"><ul class="code-snippet__line-index">${'<li></li>'.repeat(lines.length)}</ul>${pre}</section>`
        : pre;
    }
    // 已经是"干净"写法的代码块不放 nbsp（已知反例）
    if (/^<pre><code>[^<]*<\/code><\/pre>$/.test(html)) {
      html = html.replace(/&nbsp;/g, ' ');
    }
    return { lines, lang, html: `<p>before</p>${html}<p>after</p>` };
  }, ({ lines, lang, html }) => {
    const content = parseBody(html);
    const $ = cheerio.load(content);
    assert.strictEqual($('pre').length, 1);
    const $pre = $('pre');
    const $code = $pre.children('code');
    assert.strictEqual($code.length, 1);
    assert.deepStrictEqual(Object.keys($pre.attr()), [], 'pre 不带任何属性');
    assert.strictEqual($code.children().length, 0, 'code 里只剩纯文本');
    assert.strictEqual($code.text(), lines.join('\n'));
    assert.strictEqual($code.attr('class'), lang ? `language-${lang.toLowerCase()}` : undefined);
    assert.strictEqual($('.code-snippet__line-index').length, 0);
    // 幂等：干净的代码块再走一遍解析不变
    assert.strictEqual(parseBody($('body').html()), content);
    // 端到端：Markdown 围栏里的行与原代码一致
    const fence = convertArticleHtmlToMarkdown(content).match(/^before\n\n```([^\n]*)\n([\s\S]*)\n```\n\nafter$/);
    assert.ok(fence, 'Markdown 里应有一个围栏代码块');
    assert.strictEqual(fence[1], lang.toLowerCase());
    assert.strictEqual(fence[2], lines.join('\n'));
  });

  // 111b99a：懒加载图片，占位 src 换成 data-src，真实 src 保留，data-src 一律移除
  const IMG_URLS = ['https://mmbiz.qpic.cn/a.png?wx_fmt=png&from=appmsg', 'http://mmbiz.qpic.cn/b/640', 'https://x.y/z.gif'];
  await forAll('111b99a 懒加载图片 data-src', 600, () => Array.from({ length: range(1, 5) }, () => ({
    src: pick([undefined, '', 'data:image/gif;base64,R0lGOD', 'data:image/svg+xml,%3Csvg%3E', ...IMG_URLS]),
    dataSrc: pick([undefined, '', ...IMG_URLS]),
  })), (images) => {
    const attr = (name, value) => (value === undefined ? '' : ` ${name}="${escapeHtml(value)}"`);
    const html = images.map((img) => `<p><img${attr('data-src', img.dataSrc)}${attr('src', img.src)} alt="i"></p>`).join('');
    const $ = cheerio.load(parseBody(`<p>t</p>${html}`));
    assert.strictEqual($('img[data-src]').length, 0);
    assert.deepStrictEqual(
      $('img').toArray().map((img) => $(img).attr('src')),
      images.map((img) => {
        const placeholder = img.src === undefined || img.src === '' || img.src.startsWith('data:');
        return img.dataSrc && placeholder ? img.dataSrc : img.src;
      })
    );
  });

  // ---------------------------------------------------------------------------
  // 73fbad4：同名标题并发归档，每篇各占一个文件，互不覆盖
  const TITLES = ['Same Title', 'SameTitle', 'Same-Title!', '同名文章', '同名：文章', '', '！！！', 'untitled', 'a'.repeat(300)];
  await forAll('73fbad4 并发同名不覆盖', 40, () => Array.from({ length: range(2, 10) }, (_, i) => ({
    title: pick(TITLES),
    url: `https://mp.weixin.qq.com/s/c${i}${str(SHORT_ID, 4, 8)}`,
  })), async (articles) => {
    const dir = tempDir();
    const files = await Promise.all(
      articles.map((a) => saveArticle(dir, a.title, `body of ${a.url}`, metaFor(a.url, a.title)))
    );
    // 大小写不敏感的文件系统上也不能撞名
    assert.strictEqual(new Set(files.map((file) => file.toLowerCase())).size, articles.length);
    assert.strictEqual(fs.readdirSync(dir).filter((name) => name.endsWith('.md')).length, articles.length);
    files.forEach((file, i) => {
      assert.strictEqual(path.dirname(file), dir);
      const saved = matter(fs.readFileSync(file, 'utf8'));
      assert.strictEqual(saved.data.sourceUrl, articles[i].url);
      assert.strictEqual(saved.content.trim(), `body of ${articles[i].url}`);
    });
  });
  // 同一个标题并发预留 N 次：正好得到 base、-2 … -N
  await forAll('73fbad4 预留文件名连续且唯一', 20, () => range(2, 16), async (count) => {
    const dir = tempDir();
    const files = await Promise.all(
      Array.from({ length: count }, () => reserveArticleFilePath(dir, 'Same Title', '2026-05-08'))
    );
    assert.deepStrictEqual(
      files.map((file) => path.basename(file)).sort(),
      ['2026-05-08-SameTitle.md', ...Array.from({ length: count - 1 }, (_, i) => `2026-05-08-SameTitle-${i + 2}.md`)].sort()
    );
  });

  // ---------------------------------------------------------------------------
  // 2c50210 + 6a0ba00：表格行号是工作表里的物理行号，与表头、空行、起始偏移、列布局无关
  const URL_HEADERS = ['链接', '微信文章', '文章链接'];
  const PATH_HEADERS = ['文件地址', '目标地址', '保存路径', '文件路径'];
  let sheetCounter = 0;
  await forAll('2c50210/6a0ba00 导入行号为物理行', 300, () => {
    const layout = pick(['legacy-header', 'legacy-bare', 'pair-header', 'pair-bare']);
    const kinds = Array.from({ length: range(1, 8) }, () => pick(['full', 'full', 'nopath', 'nourl', 'blank']));
    if (!kinds.some((kind) => kind === 'full' || kind === 'nopath')) {
      kinds.push('full');
    }
    if (layout === 'pair-bare') {
      // 两列无表头时靠首个非空行的 A 列链接识别布局（首行缺链接的情形见 invariants.test.js）
      const first = kinds.findIndex((kind) => kind !== 'blank');
      if (kinds[first] === 'nourl') {
        kinds[first] = 'full';
      }
    }
    return { layout, kinds, top: range(0, 4), left: range(0, 2), gapAfterHeader: range(0, 2) };
  }, async ({ layout, kinds, top, left, gapAfterHeader }) => {
    const legacy = layout.startsWith('legacy');
    const cells = [];
    const put = (r, c, v) => {
      if (v !== '') {
        cells.push({ r, c: left + c, v });
      }
    };
    let r = top;
    if (layout.endsWith('header')) {
      const header = [...(legacy ? ['序号'] : []), pick(URL_HEADERS), pick(PATH_HEADERS)];
      header.forEach((text, c) => put(r, c, text));
      r += 1 + gapAfterHeader;
    }
    const expected = [];
    let skipped = 0;
    kinds.forEach((kind, i) => {
      if (kind !== 'blank') {
        const url = kind === 'nourl' ? '' : `https://mp.weixin.qq.com/s/row${i}`;
        const outputPath = kind === 'nopath' ? '' : `/tmp/out/${i}`;
        const values = legacy ? [i + 1, url, outputPath] : [url, outputPath];
        values.forEach((value, c) => put(r, c, value));
        if (url) {
          expected.push({ rowNumber: r + 1, sequence: legacy ? String(i + 1) : '', url, outputPath });
        } else {
          skipped++;
        }
      }
      r++;
    });
    // 手工拼工作表：!ref 从首个有内容的单元格算起，和 Excel 写出的文件一致
    const sheet = {};
    for (const cell of cells) {
      sheet[XLSX.utils.encode_cell({ r: cell.r, c: cell.c })] =
        typeof cell.v === 'number' ? { t: 'n', v: cell.v } : { t: 's', v: cell.v };
    }
    sheet['!ref'] = XLSX.utils.encode_range({
      s: { r: Math.min(...cells.map((cell) => cell.r)), c: Math.min(...cells.map((cell) => cell.c)) },
      e: { r: Math.max(...cells.map((cell) => cell.r)), c: Math.max(...cells.map((cell) => cell.c)) },
    });
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, sheet, 'Sheet1');
    const file = path.join(tempRoot, `sheet-${sheetCounter++}.xlsx`);
    XLSX.writeFile(workbook, file);

    const seen = [];
    const summary = await importWorkbook(file, async (row) => {
      seen.push({ rowNumber: row.rowNumber, sequence: row.sequence, url: row.url, outputPath: row.outputPath });
    });
    assert.deepStrictEqual(seen, expected);
    assert.deepStrictEqual(summary, { success: expected.length, failure: 0, skipped, failures: [] });
    fs.rmSync(file);
  });

  // 6a0ba00：逐行串行处理，单行失败不影响后续行，计数与失败明细对得上
  await forAll('6a0ba00 导入串行且计数守恒', 300, () => Array.from({ length: range(1, 10) }, () => ({
    outcome: pick(['ok', 'archived', 'skipped', 'failed-message', 'failed-error', 'failed-bare', 'throw', 'throw-command']),
    blanksBefore: range(0, 2),
  })), async (plan) => {
    const lines = [];
    const rows = plan.map((step, i) => {
      for (let k = 0; k < step.blanksBefore; k++) {
        lines.push(pick(['', '随手记一句', 'https://example.com/s/not-wechat']));
      }
      lines.push(`- https://mp.weixin.qq.com/s/seq${i}`);
      return { ...step, url: `https://mp.weixin.qq.com/s/seq${i}`, rowNumber: lines.length };
    });
    const calls = [];
    let inFlight = 0;
    const summary = await importText(lines.join('\n'), async (row) => {
      assert.strictEqual(++inFlight, 1, '同一时刻只处理一行');
      calls.push(row.url);
      await null;
      inFlight--;
      const step = rows.find((candidate) => candidate.url === row.url);
      assert.strictEqual(row.rowNumber, step.rowNumber);
      switch (step.outcome) {
        case 'archived': return { status: 'archived' };
        case 'skipped': return { status: 'skipped', reason: 'SOURCE_URL_EXISTS' };
        case 'failed-message': return { status: 'failed', message: 'm' };
        case 'failed-error': return { status: 'failed', error: { code: 'ARTICLE_UNAVAILABLE', message: 'e' } };
        case 'failed-bare': return { status: 'failed' };
        case 'throw': throw new Error('boom');
        case 'throw-command': throw new CommandError('ARTICLE_PARSE_FAILED', 'parse');
        default: return undefined;
      }
    }, { collectItems: true });
    const messages = { 'failed-message': 'm', 'failed-error': 'e', 'failed-bare': '归档失败', throw: 'boom', 'throw-command': 'parse' };
    const failed = rows.filter((row) => row.outcome in messages);
    assert.deepStrictEqual(calls, rows.map((row) => row.url));
    assert.strictEqual(summary.success, rows.filter((row) => row.outcome === 'ok' || row.outcome === 'archived').length);
    assert.strictEqual(summary.skipped, rows.filter((row) => row.outcome === 'skipped').length);
    assert.strictEqual(summary.failure, failed.length);
    assert.strictEqual(summary.success + summary.skipped + summary.failure, rows.length);
    assert.deepStrictEqual(
      summary.failures.map((failure) => [failure.rowNumber, failure.url, failure.message]),
      failed.map((row) => [row.rowNumber, row.url, messages[row.outcome]])
    );
    assert.deepStrictEqual(
      summary.items.map((item) => [item.rowNumber, item.status]),
      rows.map((row) => [row.rowNumber, row.outcome in messages ? 'failed' : row.outcome === 'skipped' ? 'skipped' : 'saved'])
    );
  });

  // 6a0ba00 + v0.4.2：已存过的文章换任何"同一篇"写法都能查到，没存过的查不到
  await forAll('6a0ba00 按文章身份去重', 40, () => ({
    articles: Array.from({ length: range(1, 5) }, genArticle),
    shortIds: Array.from({ length: range(1, 3) }, () => str(SHORT_ID, 8, 22)),
    stranger: genArticle(),
  }), async ({ articles, shortIds, stranger }) => {
    const dir = tempDir();
    const saved = [];
    for (const article of articles) {
      saved.push([() => longVariant(article), await saveArticle(dir, 'T', 'x', metaFor(longVariant(article)))]);
    }
    for (const id of shortIds) {
      saved.push([() => shortVariant(id), await saveArticle(dir, 'T', 'x', metaFor(shortVariant(id)))]);
    }
    for (const [variant, file] of saved) {
      assert.strictEqual(await findArticleBySourceUrl(dir, variant()), file);
    }
    assert.strictEqual(await findArticleBySourceUrl(dir, longVariant(stranger)), null);
    assert.strictEqual(await findArticleBySourceUrl(dir, shortVariant(`${shortIds[0]}x`)), null);
    // 同一公众号同一次群发的另一条（idx 不同）是另一篇
    const sibling = { ...articles[0], idx: String(Number(articles[0].idx) + 1) };
    if (!articles.some((a) => a.biz === sibling.biz && a.mid === sibling.mid && a.idx === sibling.idx)) {
      assert.strictEqual(await findArticleBySourceUrl(dir, longVariant(sibling)), null);
    }
  });

  // ---------------------------------------------------------------------------
  // 12c1c31 + a7c0657 + 2c50210：归档锁恢复判定表（穷举：属主状态 11 种 × 锁目录新旧 2 种）。
  // 属主进程已死或启动身份对不上 → 立即接管；属主活着且身份一致，或者身份读不出来 → 一直等；
  // 属主信息无效 → 只有锁目录足够旧才接管。
  // 进程身份用假模块顶替（另加载一份 storage），四种读取结果都能精确摆出来。
  const FAKE_IDENTITIES = {
    101: { status: 'found', identity: 'started-at-A' },
    102: { status: 'missing' },
    103: { status: 'unknown' },
  };
  const withFakeIdentity = (() => {
    const storagePath = require.resolve('../dist/lib/storage');
    const identityPath = require.resolve('../dist/lib/process-identity');
    const saved = [require.cache[storagePath], require.cache[identityPath]];
    delete require.cache[storagePath];
    require.cache[identityPath] = {
      id: identityPath,
      filename: identityPath,
      loaded: true,
      exports: {
        getProcessIdentity: async (pid) => FAKE_IDENTITIES[pid] || { status: 'found', identity: `self-${pid}` },
      },
    };
    try {
      return require(storagePath).withSourceUrlLock;
    } finally {
      require.cache[storagePath] = saved[0];
      require.cache[identityPath] = saved[1];
    }
  })();
  const OWNERS = [
    { name: '进程已死', recover: 'always', owner: { pid: 102, token: 'dead', processStartedAt: 'started-at-A' } },
    { name: 'pid 被别的进程复用', recover: 'always', owner: { pid: 101, token: 'reused', processStartedAt: 'started-at-B' } },
    { name: '属主仍在运行', recover: 'never', owner: { pid: 101, token: 'alive', processStartedAt: 'started-at-A' } },
    { name: '属主身份读不出来', recover: 'never', owner: { pid: 103, token: 'unknown', processStartedAt: 'started-at-A' } },
    { name: '缺 owner.json', recover: 'when-old', owner: undefined },
    { name: 'owner.json 不是 JSON', recover: 'when-old', raw: '{not json' },
    { name: 'owner.json 是数组', recover: 'when-old', raw: '[]' },
    { name: 'pid 为 0', recover: 'when-old', owner: { pid: 0, token: 't', processStartedAt: 's' } },
    { name: 'pid 是字符串', recover: 'when-old', owner: { pid: '101', token: 't', processStartedAt: 'started-at-A' } },
    { name: 'token 为空', recover: 'when-old', owner: { pid: 101, token: '', processStartedAt: 'started-at-A' } },
    { name: '启动身份为空', recover: 'when-old', owner: { pid: 101, token: 't', processStartedAt: '' } },
  ];
  const lockDir = tempDir();
  await Promise.all(OWNERS.flatMap((state, i) => [false, true].map(async (old) => {
    if (state.owner === undefined && !state.raw && !old) {
      return; // 空的新锁目录：见 KNOWN_COUNTEREXAMPLES
    }
    totalCases++;
    const url = `https://mp.weixin.qq.com/s/lock-${i}-${old ? 'old' : 'new'}`;
    const expectRecover = state.recover === 'always' || (state.recover === 'when-old' && old);
    // 该接管的给足时间（拿到即返回），该等的只观察 300ms
    assert.strictEqual(
      await contendLock(withFakeIdentity, lockDir, url, state, old, expectRecover ? 5000 : 300),
      expectRecover ? '立即接管' : '等属主释放',
      `${state.name} / ${old ? '旧锁' : '新锁'}`
    );
  })));
  // 读不出自己的启动身份时不上锁，直接报错
  FAKE_IDENTITIES[process.pid] = { status: 'unknown' };
  await assert.rejects(withFakeIdentity(tempDir(), 'https://mp.weixin.qq.com/s/self-unknown', async () => 'held'), /无法读取进程启动身份/);
  delete FAKE_IDENTITIES[process.pid];

  if (process.platform !== 'win32') {
    // 6a0ba00 + v0.4.2：同一篇文章的各种写法互斥；action 抛错也会放锁
    await forAll('6a0ba00 归档锁互斥', 3, () => ({ article: genArticle(), workers: range(4, 8), failing: range(0, 3) }),
      async ({ article, workers, failing }) => {
        const dir = tempDir();
        let inFlight = 0;
        let maxInFlight = 0;
        const results = await Promise.allSettled(Array.from({ length: workers }, (_, i) =>
          withSourceUrlLock(dir, longVariant(article), async () => {
            maxInFlight = Math.max(maxInFlight, ++inFlight);
            await new Promise((resolve) => setTimeout(resolve, 2));
            inFlight--;
            if (i === failing) {
              throw new Error('action failed');
            }
            return i;
          })));
        assert.strictEqual(maxInFlight, 1);
        results.forEach((result, i) => {
          if (i === failing) {
            assert.strictEqual(result.reason.message, 'action failed');
          } else {
            assert.strictEqual(result.value, i);
          }
        });
        assert.ok(!fs.existsSync(path.join(dir, '.alskai-notebank-locks')), '锁目录用完即清');
      });
  }

  // ---------------------------------------------------------------------------
  // 8bdf686 + c0aa260：进程身份读取。用假的 execFile 加载一份独立的模块实例，不真的起进程。
  async function withIdentityModule(platform, execFileStub, run) {
    const modulePath = require.resolve('../dist/lib/process-identity');
    const cached = require.cache[modulePath];
    const originalExecFile = childProcess.execFile;
    const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
    const stub = () => {
      throw new Error('只应通过 promisify 调用');
    };
    stub[promisify.custom] = execFileStub;
    delete require.cache[modulePath];
    childProcess.execFile = stub;
    Object.defineProperty(process, 'platform', { value: platform });
    try {
      await run(require(modulePath).getProcessIdentity);
    } finally {
      Object.defineProperty(process, 'platform', originalPlatform);
      childProcess.execFile = originalExecFile;
      delete require.cache[modulePath];
      if (cached) {
        require.cache[modulePath] = cached;
      }
    }
  }
  const failWith = (code) => Object.assign(new Error('exec failed'), code === undefined ? {} : { code });
  const ERROR_CODES = [0, 1, 2, 3, 4, 127, -1, '1', '3', 'ENOENT', 'EACCES', 'EPERM', null, undefined];

  // 8bdf686：ps 恒在 UTC + C 语言环境下执行，身份不随调用方的时区和语言变化；
  // 只有退出码 1（进程不存在）算"已死"，其他任何失败都不能让活着的锁看起来过期。
  const savedEnv = { TZ: process.env.TZ, LANG: process.env.LANG, LC_ALL: process.env.LC_ALL };
  let posixCall;
  let posixOutcome;
  await withIdentityModule('darwin', async (file, args, options) => {
    posixCall = { file, args, env: options.env };
    if (posixOutcome.error) {
      throw posixOutcome.error;
    }
    return { stdout: posixOutcome.stdout, stderr: '' };
  }, (identity) => forAll('8bdf686 POSIX 进程身份规范化', 800, () => {
    const kind = pick(['found', 'found', 'empty', 'error']);
    return {
      pid: range(1, 99999),
      env: { TZ: pick([undefined, 'UTC', 'Asia/Shanghai', 'America/New_York']), LANG: pick([undefined, 'zh_CN.UTF-8', 'de_DE.UTF-8']), LC_ALL: pick([undefined, 'ja_JP.UTF-8']) },
      kind,
      stdout: kind === 'found' ? `${pick(['', ' ', '\n'])}Thu Dec  3 0${range(0, 9)}:00:00 2026${pick(['\n', ' \n', ''])}` : pick(['', ' ', '\n']),
      code: pick(ERROR_CODES),
    };
  }, async ({ pid, env, kind, stdout, code }) => {
    for (const [name, value] of Object.entries(env)) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
    posixOutcome = kind === 'error' ? { error: failWith(code) } : { stdout };
    const result = await identity(pid, { fresh: true });
    assert.strictEqual(posixCall.file, '/bin/ps');
    assert.deepStrictEqual(posixCall.args, ['-p', String(pid), '-o', 'lstart=']);
    assert.deepStrictEqual(
      [posixCall.env.TZ, posixCall.env.LC_ALL, posixCall.env.LANG],
      ['UTC', 'C', 'C']
    );
    const expected = kind === 'found'
      ? { status: 'found', identity: stdout.trim() }
      : kind === 'error' && code === 1 ? { status: 'missing' } : { status: 'unknown' };
    assert.deepStrictEqual(result, expected);
  }));
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }

  // c0aa260：Windows 下 pid 只有合法 Int32 才会被拼进 PowerShell 命令；
  // 只有退出码 3 算"已死"，输出不是纯数字或其他失败一律 unknown。
  let windowsCalls = [];
  let windowsOutcome;
  await withIdentityModule('win32', async (file, args) => {
    windowsCalls.push({ file, args });
    if (windowsOutcome.error) {
      throw windowsOutcome.error;
    }
    return { stdout: windowsOutcome.stdout, stderr: '' };
  }, (identity) => forAll('c0aa260 Windows 进程身份', 1500, () => {
    const kind = pick(['found', 'garbage', 'error']);
    return {
      // 用字符串描述 pid，避免 NaN / Infinity 进不了 JSON
      pid: pick(['1', '4321', '2147483647', '2147483648', '0', '-1', '1.5', 'NaN', 'Infinity', '1e21',
        String(range(1, 2147483647)), '"1); Remove-Item C:\\\\ -Recurse #"', '"7"', 'null', 'undefined', '[7]', '4294967297']),
      kind,
      stdout: kind === 'found' ? `${range(1, 9)}${str(DIGITS, 5, 17)}${pick(['\n', '\r\n', ''])}` : pick(['', 'abc', '12 34', '-5', '1.5', 'Access denied']),
      code: pick(ERROR_CODES),
    };
  }, async ({ pid: pidSource, kind, stdout, code }) => {
    const pid = Function(`return (${pidSource});`)();
    windowsCalls = [];
    windowsOutcome = kind === 'error' ? { error: failWith(code) } : { stdout };
    const result = await identity(pid, { fresh: true });
    const valid = typeof pid === 'number' && Number.isInteger(pid) && pid > 0 && pid <= 2147483647;
    if (!valid) {
      assert.deepStrictEqual(result, { status: 'unknown' });
      assert.strictEqual(windowsCalls.length, 0, '非法 pid 不能进命令行');
      return;
    }
    assert.strictEqual(windowsCalls.length, 1);
    assert.match(windowsCalls[0].file, /powershell\.exe$/i);
    const command = windowsCalls[0].args[windowsCalls[0].args.length - 1];
    assert.deepStrictEqual(command.match(/GetProcessById\(([^)]*)\)/)[1], String(pid));
    assert.ok(windowsCalls[0].args.includes('-NonInteractive') && windowsCalls[0].args.includes('-NoProfile'));
    const expected = kind === 'found'
      ? { status: 'found', identity: stdout.trim() }
      : kind === 'error' && code === 3 ? { status: 'missing' } : { status: 'unknown' };
    assert.deepStrictEqual(result, expected);
  }));

  // ---------------------------------------------------------------------------
  // 44411d5：只放行 http/https；修复点名的内网 / 回环 / 链路本地地址不管怎么装饰都拒绝
  const octet = () => range(0, 255);
  const BLOCKED_IPV4 = [
    () => `127.${octet()}.${octet()}.${octet()}`,
    () => `10.${octet()}.${octet()}.${octet()}`,
    () => `192.168.${octet()}.${octet()}`,
    () => `169.254.${octet()}.${octet()}`,
    () => `172.${range(16, 31)}.${octet()}.${octet()}`,
    () => `0.${octet()}.${octet()}.${octet()}`,
    () => `192.0.2.${octet()}`,
  ];
  const BLOCKED_NAMES = ['localhost', 'LOCALHOST', 'LocalHost', 'api.localhost', 'a.b.localhost', '[::1]', '[::]',
    '[0:0:0:0:0:0:0:1]', '[fc00::1]', '[fd12:3456:789a::1]', '[fe80::1]', '[FE80::abcd]', '[febf::1]'];
  const isBlockedQuad = ([a, b, c]) => a === 127 || a === 10 || a === 0 || (a === 192 && b === 168)
    || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 0 && c === 2);
  const decorate = (host) => {
    const userinfo = pick(['', '', 'user@', 'user:pw@', 'mp.weixin.qq.com@', 'https%3A%2F%2Fmp.weixin.qq.com@']);
    const port = pick(['', '', ':80', ':8080', ':443']);
    const tail = pick(['', '/', '/s/abc', '/latest/meta-data/', '/?u=https://mp.weixin.qq.com/s/x', '/#@mp.weixin.qq.com']);
    return `${pick(['http', 'https', 'HTTP', 'hTTps'])}://${userinfo}${host}${port}${tail}`;
  };
  await forAll('44411d5 内网地址一律拒绝', 2000, () => decorate(chance(0.7) ? pick(BLOCKED_IPV4)() : pick(BLOCKED_NAMES)),
    (url) => {
      assert.throws(() => assertSafeArticleUrl(url), /内网|本地/);
      // allowPrivate 只给显式枚举的本地 feed 用，此时放行
      assert.doesNotThrow(() => assertSafeArticleUrl(url, { allowPrivate: true }));
    });
  await forAll('44411d5 公网地址放行', 2000, () => {
    let quad;
    do {
      quad = [range(1, 223), octet(), octet(), octet()];
    } while (isBlockedQuad(quad));
    return decorate(chance(0.7) ? quad.join('.') : pick(['mp.weixin.qq.com', 'example.com', 'mmbiz.qpic.cn', 'localhost.example.com', 'notlocalhost']));
  }, (url) => {
    assert.strictEqual(assertSafeArticleUrl(url).hostname, new URL(url).hostname);
  });
  await forAll('44411d5 非 http(s) 协议一律拒绝', 1000, () => ({
    scheme: pick(['file', 'ftp', 'gopher', 'javascript', 'data', 'ws', 'wss', 'chrome', 'view-source', 'blob', 'about', 'mailto', 'FILE', 'jar', 'smb']),
    rest: pick(['///etc/passwd', '//example.com/x', '//127.0.0.1/', ':alert(1)', '//mp.weixin.qq.com/s/abc', ':text/html,x']),
    allowPrivate: chance(0.5),
  }), ({ scheme, rest, allowPrivate }) => {
    assert.throws(() => assertSafeArticleUrl(`${scheme}:${rest.replace(/^:/, '')}`, { allowPrivate }), /协议|无效的链接/);
  });

  // ---------------------------------------------------------------------------
  // 7b80e33：专栏页骨架只看有没有 /t/ 链接，和页面里出现"验证码"等字样无关；
  // 条目和下一页地址只会落在镜像站自己的 /t/ 与 /column/ 路径上（含 #p_next 分页）。
  const MIRROR_BASE = 'https://www.jintiankansha.me/column/abc123';
  const MIRROR_HOSTS = ['jintiankansha.me', 'www.jintiankansha.me'];
  const ITEM_HREFS = ['/t/a1', '/t/b2?from=column', 'https://jintiankansha.me/t/c3', 'http://www.jintiankansha.me/t/d4',
    'https://evil.com/t/e5', '//evil.com/t/f6', 'https://jintiankansha.me.evil.com/t/g7', '/tag/t/h8',
    'javascript:void(0)/t/', '/column/other', '/about', '', 't/relative'];
  const ITEM_TITLES = ['一篇足够长的文章标题', '另一篇足够长的标题', '  多  空格\n 的   标题  ', '短', 'abcd', 'abcde', '一篇足够长的文章标题'];
  const NOISE = ['', '<p>请输入验证码</p>', '<div class="antispider">访问过于频繁</div>', '<script>var antispider = 1;</script>', '<title>验证码</title>'];
  const normalizeText = (value) => value.replace(/\s+/g, ' ').trim();
  await forAll('7b80e33 专栏页骨架与条目', 1000, () => ({
    anchors: Array.from({ length: range(0, 6) }, () => ({ href: pick(ITEM_HREFS), title: pick(ITEM_TITLES) })),
    noise: pick(NOISE),
  }), ({ anchors, noise }) => {
    const html = `<html><body>${noise}${anchors.map((a) => `<div class="item"><a href="${a.href}">${a.title}</a></div>`).join('')}${noise}</body></html>`;
    const hasList = anchors.some((a) => a.href.includes('/t/'));
    assert.strictEqual(hasMirrorColumnPageSkeleton(html), hasList);
    const { items } = parseColumnPage(html, MIRROR_BASE);
    const expected = [];
    for (const anchor of anchors) {
      const title = normalizeText(anchor.title);
      const url = new URL(anchor.href, MIRROR_BASE);
      if (anchor.href.includes('/t/') && title.length >= 5 && !expected.some((item) => item.title === title)
        && /^https?:$/.test(url.protocol) && MIRROR_HOSTS.includes(url.hostname) && url.pathname.startsWith('/t/')) {
        expected.push({ title, url: url.toString() });
      }
    }
    assert.deepStrictEqual(items, expected);
    if (!hasList) {
      assert.strictEqual(items.length, 0);
    }
  });
  const NEXT_HREFS = [
    ['/column/abc123?page=2', true], ['?page=2', true], ['https://jintiankansha.me/column/abc123/2', true],
    ['/column/', false], ['https://evil.com/column/abc123?page=2', false], ['//evil.com/column/abc', false],
    ['https://www.jintiankansha.me.evil.com/column/abc', false], ['javascript:alert(1)', false], ['/t/abc', false],
    ['ftp://www.jintiankansha.me/column/abc', false],
  ];
  const NEXT_STYLES = [
    [(href) => `<a id="p_next" href="${href}">下一页</a>`, true],
    [(href) => `<div id="pager"><a id="p_prev" href="/column/abc123">上一页</a> <a id="p_next" href="${href}">下一页</a></div>`, true],
    [(href) => `<a rel="next" href="${href}">更多</a>`, true],
    [(href) => `<a rel="NEXT nofollow" href="${href}">更多</a>`, true],
    [(href) => `<li class="next"><a href="${href}">翻页</a></li>`, true],
    [(href) => `<div class="pagination"><a href="${href}"> 下一页 </a></div>`, true],
    [(href) => `<nav><a href="${href}">›</a></nav>`, true],
    [(href) => `<div class="pagination"><a href="${href}">2</a></div>`, false],
    [(href) => `<a id="p_prev" href="${href}">上一页</a>`, false],
    [(href) => `<a href="${href}">下一页</a>`, false],
  ];
  // 穷举：10 种分页写法 × 10 种 href
  for (const [render, isNextLink] of NEXT_STYLES) {
    for (const [href, onMirror] of NEXT_HREFS) {
      totalCases++;
      const html = `<html><body><a href="/t/x1">一篇足够长的文章标题</a>${render(href)}</body></html>`;
      const { nextPageUrl } = parseColumnPage(html, MIRROR_BASE);
      const expected = isNextLink && onMirror ? new URL(href, MIRROR_BASE).toString() : null;
      assert.strictEqual(nextPageUrl, expected, `${render(href)}`);
      assert.ok(nextPageUrl === null || isMirrorColumnUrl(nextPageUrl));
    }
  }

  // ---------------------------------------------------------------------------
  // da7fbeb：分层配置按字段继承，项目层有该字段就用项目层，否则用全局层（穷举 91 × 91 种组合）
  const layers = [null];
  for (const archivePath of [undefined, '/global/archive', '/project/archive']) {
    for (const processingGoal of [undefined, '', '   ', 'goal one', '  goal two  ']) {
      for (const autoProcess of [undefined, true, false]) {
        for (const name of [undefined, 'Notes']) {
          const layer = {};
          Object.entries({ archivePath, processingGoal, autoProcess, name }).forEach(([key, value]) => {
            if (value !== undefined) {
              layer[key] = value;
            }
          });
          layers.push(layer);
        }
      }
    }
  }
  for (const globalLayer of layers) {
    for (const projectLayer of layers) {
      totalCases++;
      const inherit = (key) => (projectLayer && key in projectLayer ? projectLayer[key] : globalLayer ? globalLayer[key] : undefined);
      const label = JSON.stringify({ globalLayer, projectLayer });
      if (!globalLayer && !projectLayer) {
        assert.strictEqual(resolveConfigLayers(globalLayer, projectLayer), null);
      } else if (!inherit('archivePath')) {
        assert.throws(() => resolveConfigLayers(globalLayer, projectLayer), /archivePath/, label);
      } else {
        const resolved = resolveConfigLayers(globalLayer, projectLayer);
        assert.strictEqual(resolved.archivePath, inherit('archivePath'), label);
        assert.strictEqual(resolved.name, inherit('name'), label);
        assert.strictEqual(resolved.autoProcess, inherit('autoProcess') ?? false, label);
        // 项目层写空目标 = 明确清空，不回落到全局层
        assert.strictEqual(resolved.processingGoal, (inherit('processingGoal') || '').trim() || undefined, label);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // 7c2db69：fetch 参数顺序任意，--json 只认精确写法；首个参数是公众号链接时等价于 fetch
  await forAll('7c2db69 fetch 参数解析', 1000, () => ({
    // 主机名统一小写：大小写混写的主机名不被识别，见 invariants.test.js 的已知反例
    url: chance(0.9)
      ? (chance(0.5) ? longVariant(genArticle()) : shortVariant(str(SHORT_ID, 6, 12))).replace(/^(https?:\/\/)[^/]+/, '$1mp.weixin.qq.com')
      : undefined,
    json: chance(0.5),
    noImages: chance(0.3),
    output: chance(0.5) ? [pick(['--output', '-o']), pick(['/tmp/out', '~/Notes', 'relative dir', '.'])] : undefined,
    junk: chance(0.1) ? pick(['--JSON', '--json=true', '-j', '--verbose']) : undefined,
  }), ({ url, json, noImages, output, junk }) => {
    const groups = shuffle([
      ...(url ? [[url]] : []), ...(json ? [['--json']] : []), ...(noImages ? [['--no-images']] : []),
      ...(output ? [output] : []), ...(junk ? [[junk]] : []),
    ]);
    const args = groups.flat();
    assert.strictEqual(isJsonOutputRequested(args), json);
    if (junk) {
      assert.throws(() => parseFetchArgs(args), /Unknown fetch option/);
      return;
    }
    assert.deepStrictEqual(parseFetchArgs(args), {
      url,
      outputPath: output ? output[1] : undefined,
      json,
      ...(noImages ? { noImages: true } : {}),
    });
    if (url && args[0] === url) {
      assert.deepStrictEqual(normalizeCliArgs(args), { command: 'fetch', args });
    } else {
      assert.deepStrictEqual(normalizeCliArgs(['fetch', ...args]), { command: 'fetch', args });
    }
  });

  // ---------------------------------------------------------------------------
  // 58976a0：发布日期不管页面写成哪种样式、本机在哪个时区，都归一成同一个 YYYY-MM-DD
  const ZONES = ['UTC', 'Asia/Shanghai', 'America/New_York', 'Pacific/Kiritimati', 'Pacific/Pago_Pago'];
  const pad = (value) => String(value).padStart(2, '0');
  const savedTz = process.env.TZ;
  for (const zone of ZONES) {
    process.env.TZ = zone;
    await forAll(`58976a0 发布日期归一化 (TZ=${zone})`, 200, () => ({
      y: range(2012, 2035), m: range(1, 12), d: range(1, 28), hh: range(0, 23), mm: range(0, 59), style: range(0, 5),
    }), dateStyleHolds);
    await forAll(`58976a0 ct 时间戳回退 (TZ=${zone})`, 200, () => ({
      ct: range(1262304000, 2082758399),
      quote: pick(['"', "'"]),
      spacing: pick([' = ', '=', '  =  ']),
      emptyTime: chance(0.5),
    }), ctFallbackHolds);
  }
  function dateStyleHolds({ y, m, d, hh, mm, style }) {
    const text = [
      `${y}年${m}月${d}日 ${pad(hh)}:${pad(mm)}`,
      `${y} 年 ${m} 月 ${d} 日`,
      `${y}-${pad(m)}-${pad(d)}`,
      `${y}-${m}-${d} ${pad(hh)}:${pad(mm)}`,
      `${y}/${pad(m)}/${pad(d)} ${pad(hh)}:${pad(mm)}`,
      `发布于 ${y}年${pad(m)}月${pad(d)}日`,
    ][style];
    const parsed = parseWechatArticle(wrapArticle('<p>x</p>', `<em id="publish_time">${text}</em>`), 'https://mp.weixin.qq.com/s/d');
    assert.strictEqual(parsed.pubDate, `${y}-${pad(m)}-${pad(d)}`);
  }
  // 页面没渲染发布时间时，用脚本里的 ct 时间戳，按北京时间取日期
  function ctFallbackHolds({ ct, quote, spacing, emptyTime }) {
    const html = wrapArticle('<p>x</p>', emptyTime ? '<em id="publish_time"></em>' : '', `<script>var ct${spacing}${quote}${ct}${quote};</script>`);
    assert.strictEqual(
      parseWechatArticle(html, 'https://mp.weixin.qq.com/s/d').pubDate,
      new Date((ct + 8 * 3600) * 1000).toISOString().slice(0, 10)
    );
  }
  if (savedTz === undefined) {
    delete process.env.TZ;
  } else {
    process.env.TZ = savedTz;
  }

  // 58976a0：导航超时不算失败（正文可能已经出来了），其他导航错误照常抛出（穷举 5 × 2）
  const timeoutError = Object.assign(new Error('waiting failed'), { name: 'TimeoutError' });
  const GOTO_OUTCOMES = [
    [null, true],
    [timeoutError, true],
    [new Error('Navigation timeout of 60000 ms exceeded'), true],
    [new Error('net::ERR_NAME_NOT_RESOLVED at https://mp.weixin.qq.com/s/x'), false],
    ['not an error object', false],
  ];
  for (const [gotoError, tolerated] of GOTO_OUTCOMES) {
    for (const selectorFails of [false, true]) {
      totalCases++;
      const page = {
        goto: async () => {
          if (gotoError) {
            throw gotoError;
          }
        },
        waitForSelector: async () => {
          if (selectorFails) {
            throw timeoutError;
          }
        },
        content: async () => '<html>ok</html>',
      };
      const pending = fetchArticleHtmlFromPage(page, 'https://mp.weixin.qq.com/s/x');
      if (tolerated) {
        assert.strictEqual(await pending, '<html>ok</html>');
      } else {
        await assert.rejects(pending, (error) => error === gotoError);
      }
    }
  }

  // 58976a0：保存目录里的 ~ 只在开头单独出现时展开
  await forAll('58976a0 归档目录 ~ 展开', 500, () => ({
    prefix: pick(['~', '~/', '~\\', '~user/', 'a~/', '/abs/', './', '', ' ~/']),
    rest: str([...ALNUM, '/', ' ', '中', '~', '.'], 0, 12),
    viaConfig: chance(0.5),
  }), ({ prefix, rest, viaConfig }) => {
    const input = prefix === '~' ? '~' : prefix + rest;
    if (!input) {
      return;
    }
    const resolved = viaConfig ? resolveArchivePath({ archivePath: input }) : resolveArchivePath(null, input);
    const expected = input === '~'
      ? os.homedir()
      : /^~[\\/]/.test(input) ? path.join(os.homedir(), input.slice(2)) : input;
    assert.strictEqual(resolved, expected);
  });
  assert.throws(() => resolveArchivePath(null), /未找到配置文件/);

  // ---------------------------------------------------------------------------
  // 39be11b：加工包清单的候选 ID 必须与位置一一对应（穷举 0–99 项与每个位置的错误写法），
  // 未知字段一律拒绝，校验结果是归一化后的独立副本。
  const SOURCE_FILE = path.resolve('/vault/L1_原文/WeChat/2026-05-08-T.md');
  const id2 = (prefix, n) => `${prefix}${String(n).padStart(2, '0')}`;
  const buildManifest = (count) => ({
    schemaVersion: 1,
    sourceFile: SOURCE_FILE,
    sourceUrl: ' https://mp.weixin.qq.com/s/abc ',
    processingGoal: '  goal  ',
    atomicNotes: Array.from({ length: count }, (_, i) => ({
      id: id2('L2-', i + 1), title: 't', claim: 'c', evidence: 'e', boundary: 'b', useCases: ['u'],
    })),
    materials: Array.from({ length: count }, (_, i) => ({
      id: id2('L3-', i + 1), kind: pick(['quote', 'paraphrase', 'case', 'data']), title: 't', content: 'c', sourceSection: 's',
    })),
    reviewQuestions: Array.from({ length: count }, (_, i) => ({ id: id2('L4-Q', i + 1), question: 'q' })),
  });
  const invalid = (manifest, validate = validateInitialManifest, label = '') => assert.throws(
    () => validate(manifest, SOURCE_FILE),
    (error) => error instanceof CommandError && error.code === 'MANIFEST_INVALID',
    label
  );
  const LISTS = [['atomicNotes', 'L2-'], ['materials', 'L3-'], ['reviewQuestions', 'L4-Q']];
  for (let count = 0; count <= 99; count++) {
    totalCases++;
    const manifest = buildManifest(count);
    const input = JSON.parse(JSON.stringify(manifest));
    const validated = validateInitialManifest(manifest, SOURCE_FILE);
    assert.deepStrictEqual(validated, { ...input, sourceUrl: 'https://mp.weixin.qq.com/s/abc', processingGoal: 'goal' });
    assert.deepStrictEqual(manifest, input, '不改调用方传入的对象');
    assert.deepStrictEqual(validateInitialManifest(validated, SOURCE_FILE), validated, '校验是幂等的');
    for (const [list, prefix] of LISTS) {
      for (let i = 0; i < count; i++) {
        const rightId = id2(prefix, i + 1);
        const wrongIds = [id2(prefix, i), id2(prefix, i + 2), `${prefix}${i + 1}x`, rightId.toLowerCase(), ` ${rightId}`];
        // 原地改错再还原，省掉每次深拷贝
        manifest[list][i].id = wrongIds[(count + i) % wrongIds.length];
        totalCases++;
        invalid(manifest, validateInitialManifest, `${count} 项，${list}[${i}].id = ${manifest[list][i].id}`);
        manifest[list][i].id = rightId;
      }
    }
  }
  for (const [list] of LISTS) {
    const tooMany = buildManifest(99);
    tooMany[list].push({ ...tooMany[list][98], id: tooMany[list][98].id.replace('99', '100') });
    invalid(tooMany);
  }
  await forAll('39be11b 清单未知字段与非法取值', 1500, () => ({
    count: range(1, 6),
    list: pick(LISTS)[0],
    mutation: pick(['extra-top', 'extra-item', 'blank-field', 'non-string', 'schema', 'source-file', 'blank-url',
      'goal-type', 'not-array', 'item-not-object', 'review-in-initial', 'answer-unknown-question', 'draft-without-answers',
      'empty-answers', 'bad-kind', 'bad-use-cases']),
    field: pick(['title', 'claim', 'question', 'content', 'evidence', 'boundary', 'sourceSection']),
    extraName: pick(['notes', 'score', '__proto__x', 'reviewAnswers ', 'ID']),
  }), ({ count, list, mutation, field, extraName }) => {
    const manifest = buildManifest(count);
    const item = manifest[list][int(count)];
    const target = field in item ? field : Object.keys(item).find((key) => key !== 'id' && typeof item[key] === 'string');
    let validate = validateInitialManifest;
    switch (mutation) {
      case 'extra-top': manifest[extraName] = 1; break;
      case 'extra-item': item[extraName] = 'x'; break;
      case 'blank-field': item[target] = pick(['', '   ', '\n']); break;
      case 'non-string': item[target] = pick([1, null, ['x'], {}, true]); break;
      case 'schema': manifest.schemaVersion = pick([0, 2, '1', null]); break;
      case 'source-file': manifest.sourceFile = pick([`${SOURCE_FILE}x`, '', path.dirname(SOURCE_FILE)]); break;
      case 'blank-url': manifest.sourceUrl = pick(['', '  ', 1, null]); break;
      case 'goal-type': manifest.processingGoal = pick([1, undefined, [], {}]); break;
      case 'not-array': manifest[list] = pick([{}, 'x', null, 1]); break;
      case 'item-not-object': manifest[list][int(count)] = pick([null, 'x', 1, []]); break;
      case 'review-in-initial': manifest.reviewAnswers = { 'L4-Q01': 'a' }; break;
      case 'answer-unknown-question': validate = validatePackManifest; manifest.reviewAnswers = { [id2('L4-Q', count + 1)]: 'a' }; break;
      case 'draft-without-answers': validate = validatePackManifest; manifest.reviewDraft = 'draft'; break;
      case 'empty-answers': validate = validatePackManifest; manifest.reviewAnswers = pick([{}, [], 'x', { 'L4-Q01': '' }]); break;
      case 'bad-kind': manifest.materials[int(count)].kind = pick(['Quote', 'image', '', null]); break;
      default: manifest.atomicNotes[int(count)].useCases = pick(['u', [''], [1], null]);
    }
    invalid(manifest, validate);
  });
  // 带用户回答的清单：回答只保留已知问题，顺序跟着问题走
  await forAll('39be11b 回答与草稿', 500, () => {
    const count = range(1, 8);
    const answered = shuffle(Array.from({ length: count }, (_, i) => id2('L4-Q', i + 1))).slice(0, range(1, count));
    return { count, answered, draft: chance(0.5) };
  }, ({ count, answered, draft }) => {
    const manifest = buildManifest(count);
    manifest.reviewAnswers = Object.fromEntries(answered.map((id) => [id, `answer ${id}`]));
    if (draft) {
      manifest.reviewDraft = 'draft';
    }
    const validated = validatePackManifest(manifest, SOURCE_FILE);
    assert.deepStrictEqual(Object.keys(validated.reviewAnswers), [...answered].sort());
    assert.strictEqual(validated.reviewDraft, draft ? 'draft' : undefined);
    assert.deepStrictEqual(validatePackManifest(validated, SOURCE_FILE), validated);
  });

  // ---------------------------------------------------------------------------
  // v0.4.2（a86c689）：同一篇文章的任意写法 → 同一个去重键；biz / mid / idx 任一不同 → 不同键
  await forAll('a86c689 去重键：同篇同键、异篇异键', 3000, () => {
    const article = genArticle();
    const field = pick(['biz', 'mid', 'idx']);
    const other = { ...article, [field]: field === 'idx' ? String(Number(article.idx) + 1) : `${article[field].replace(/=+$/, '')}7` };
    return { a: longVariant(article), b: longVariant(article), other: longVariant(other) };
  }, ({ a, b, other }) => {
    assert.strictEqual(wechatArticleKey(a), wechatArticleKey(b));
    assert.notStrictEqual(wechatArticleKey(a), wechatArticleKey(other));
    assert.ok(looksLikeWechatArticleUrl(a.replace(/^(https?:\/\/)[^/]+/, '$1mp.weixin.qq.com')));
  });
  await forAll('a86c689 去重键：短链只看路径', 2000, () => {
    const id = str(SHORT_ID, 6, 22);
    const flip = int(id.length);
    const swapped = id[flip] === id[flip].toUpperCase() ? id[flip].toLowerCase() : id[flip].toUpperCase();
    return { a: shortVariant(id), b: shortVariant(id), other: shortVariant(swapped === id[flip] ? `${id}x` : id.slice(0, flip) + swapped + id.slice(flip + 1)) };
  }, ({ a, b, other }) => {
    assert.strictEqual(wechatArticleKey(a), wechatArticleKey(b));
    // 短链 ID 区分大小写
    assert.notStrictEqual(wechatArticleKey(a), wechatArticleKey(other));
  });

  // v0.4.2：从任意文本里抽链接。文档列出的分隔符（空白、引号、括号、中文标点）都能截断，
  // 按首次出现的顺序去重，&amp; 还原成 &。
  const AFTER_URL = [' ', '\n', '\t', '\r\n', '"', "'", '<', '>', '(', ')', '（', '）', '[', ']', '，', '。', '；', '！', '？', '、', '\u3000'];
  const FILLER = ['看看这篇', '写得好', 'see this', '标题', '- ', '1. ', '> ', '## ', 'https://example.com/s/x', 'mp.weixin.qq.com/s/nohttp',
    'https://mp.weixin.qq.com/mp/profile_ext?action=home', 'http', '：', '@某人'];
  const canonicalLong = (article) => `https://mp.weixin.qq.com/s?__biz=${article.biz}&mid=${article.mid}&idx=${article.idx}&sn=${str(ALNUM, 4, 10)}${pick(['', '#rd'])}`;
  const genUrlPool = () => Array.from({ length: range(1, 5) }, () => (chance(0.5)
    ? canonicalLong(genArticle())
    : `${pick(['http', 'https'])}://mp.weixin.qq.com/s/${str(SHORT_ID, 6, 22)}`));
  // 生成一段文本，同时记下每个链接落在第几行
  const genText = () => {
    const pool = genUrlPool();
    const placed = [];
    let text = '';
    let line = 1;
    const append = (piece) => {
      text += piece;
      line += (piece.match(/\n/g) || []).length;
    };
    for (let i = range(0, 8); i > 0; i--) {
      append(pick(FILLER));
      append(pick([' ', '', '\n', '（', '[', '<', '"']));
      if (chance(0.7)) {
        const url = pick(pool);
        placed.push({ url, line });
        append(chance(0.3) ? url.replace(/&/g, '&amp;') : url);
        append(pick(AFTER_URL));
      }
    }
    return { text, placed };
  };
  const firstSeen = (placed) => placed.filter((entry, i) => placed.findIndex((other) => other.url === entry.url) === i);
  await forAll('a86c689 文本抽链接', 3000, genText, ({ text, placed }) => {
    const urls = extractWechatArticleUrls(text);
    assert.deepStrictEqual(urls, firstSeen(placed).map((entry) => entry.url));
    urls.forEach((url) => assert.ok(looksLikeWechatArticleUrl(url)));
  });
  // v0.4.2：文本导入的行号是链接首次出现的那一行，跨行去重；一个链接都没有时报用法错误
  await forAll('a86c689 文本导入行号', 3000, genText, ({ text, placed }) => {
    if (placed.length === 0) {
      assert.throws(() => readTextImportRows(text), (error) => error.code === 'CLI_USAGE_ERROR');
      return;
    }
    assert.deepStrictEqual(
      readTextImportRows(text).map((row) => [row.rowNumber, ...row.values]),
      firstSeen(placed).map((entry) => [entry.line, '', entry.url, ''])
    );
  });
  // v0.4.2：只有 mp.weixin.qq.com 的 /s/<id> 与 /s?<参数> 算文章链接
  const NOT_ARTICLE = ['https://mp.weixin.qq.com/mp/profile_ext?action=home', 'https://mp.weixin.qq.com/s', 'https://mp.weixin.qq.com/sx/abc',
    'https://mp.weixin.qq.com/S/abc', 'https://mp.weixin.qq.com.evil.com/s/abc', 'https://evil.com/?u=https://mp.weixin.qq.com/s/abc',
    'https://evil.com/s/abc', 'ftp://mp.weixin.qq.com/s/abc', ' https://mp.weixin.qq.com/s/abc', 'mp.weixin.qq.com/s/abc',
    'https://weixin.qq.com/s/abc', 'https://mp.weixin.qq.com@evil.com/s/abc', '', undefined, 'fetch', 'import', '--json'];
  for (const value of NOT_ARTICLE) {
    totalCases++;
    assert.strictEqual(looksLikeWechatArticleUrl(value), false, String(value));
    if (value !== undefined) {
      assert.notStrictEqual(normalizeCliArgs([value, '--json']).args.length, 2, `${value} 不该被当成 fetch 的链接`);
    }
  }

  // ---------------------------------------------------------------------------
  for (const known of KNOWN_COUNTEREXAMPLES.filter((entry) => !entry.skip)) {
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
      `已知反例不再复现（${known.invariant}；输入: ${known.input}；现在得到 ${JSON.stringify(actual)}）。`
        + `如果是 ${known.srcLocation} 修好了，请把它挪进上面的通过属性，并从 KNOWN_COUNTEREXAMPLES 删除。`
    );
    assert.notDeepStrictEqual(actual, known.expected);
  }

  fs.rmSync(tempRoot, { recursive: true, force: true });
  console.log(`property tests passed (${totalCases} cases, ${KNOWN_COUNTEREXAMPLES.filter((entry) => !entry.fixed).length} known counterexamples open, ${KNOWN_COUNTEREXAMPLES.filter((entry) => entry.fixed).length} fixed and pinned, seed ${SEED})`);
})().catch((error) => {
  fs.rmSync(tempRoot, { recursive: true, force: true });
  console.error(error);
  console.error(`复现: PROP_SEED=${SEED} node tests/properties.test.js`);
  process.exit(1);
});
