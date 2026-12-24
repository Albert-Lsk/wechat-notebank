import * as cheerio from 'cheerio';
import type { Browser, LaunchOptions, Page } from 'puppeteer-core';
import { ParseResult, ArticleMeta } from '../types';
import { CommandError } from './command-error';
import { readPositiveIntegerEnv } from './environment';
import { assertSafeArticleUrl } from './url';

const DEFAULT_NAVIGATION_TIMEOUT_MS = 60000;
const DEFAULT_CONTENT_TIMEOUT_MS = 30000;
const LOADED_GRACE_MS = 3000;

/** 与真实浏览器一致的 UA，fetch / search / 图片下载共用，避免各入口各自漂移。 */
export const BROWSER_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

/**
 * 构造 Puppeteer 启动配置（fetch 与 search 共用）。
 *
 * search 会在返回值上追加自己的反爬 args / headful 开关；本函数保持
 * fetch 原有行为不变。
 */
export function buildBrowserLaunchOptions(): LaunchOptions {
  const launchOptions: LaunchOptions = {
    headless: true,
    args: [
      '--disable-dev-shm-usage',
      '--disable-accelerated-2d-canvas',
      '--disable-gpu',
      // 仅在 root / 容器等无法使用沙箱的环境才关闭 Chrome 沙箱。
      ...(shouldDisableSandbox() ? ['--no-sandbox', '--disable-setuid-sandbox'] : []),
    ],
  };

  if (process.env.WECHAT_NOTEBANK_CHROME_PATH) {
    launchOptions.executablePath = process.env.WECHAT_NOTEBANK_CHROME_PATH;
  } else {
    launchOptions.channel = 'chrome';
  }

  return launchOptions;
}

interface ArticleBrowserPage {
  goto(
    url: string,
    options: { waitUntil: 'domcontentloaded'; timeout: number }
  ): Promise<unknown>;
  waitForSelector(selector: string, options: { timeout: number }): Promise<unknown>;
  waitForFunction?(pageFunction: string, options: { timeout: number }): Promise<unknown>;
  content(): Promise<string>;
}

/**
 * 使用 Puppeteer 获取微信公众号文章 HTML
 * 微信公众号有较强的反爬机制，需要使用无头浏览器
 */
export async function fetchArticleHtml(url: string): Promise<string> {
  assertSafeArticleUrl(url);

  const shared = sharedBrowserDepth > 0;
  const browser = await (shared ? (sharedBrowser ??= launchBrowser()) : launchBrowser());
  let page: Page | undefined;

  try {
    page = await browser.newPage();

    // 设置 User-Agent
    await page.setUserAgent(BROWSER_USER_AGENT);

    // 设置额外的请求头
    await page.setExtraHTTPHeaders({
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    });

    return await fetchArticleHtmlFromPage(page, url);
  } finally {
    if (!shared) {
      await browser.close();
    } else if (browser.connected === false) {
      sharedBrowser = null; // 浏览器中途挂了：下一篇重新启动，不让整批跟着失败
    } else {
      await page?.close().catch(() => {});
    }
  }
}

let sharedBrowser: Promise<Browser> | null = null;
let sharedBrowserDepth = 0;

async function launchBrowser(): Promise<Browser> {
  const { default: puppeteer } = await import('puppeteer-core'); // 真要开浏览器时才加载
  return puppeteer.launch(buildBrowserLaunchOptions());
}

/**
 * 批量归档时让 action 里的所有 fetchArticleHtml 共用一个浏览器，省掉每篇约 2 秒的启动；
 * 第一次真的要抓文章时才启动，全部跳过的批次不会开浏览器。
 */
export async function withSharedBrowser<T>(action: () => Promise<T>): Promise<T> {
  sharedBrowserDepth += 1;
  try {
    return await action();
  } finally {
    sharedBrowserDepth -= 1;
    if (sharedBrowserDepth === 0 && sharedBrowser) {
      const browser = sharedBrowser;
      sharedBrowser = null;
      await browser.then((instance) => instance.close()).catch(() => {});
    }
  }
}

export async function fetchArticleHtmlFromPage(
  page: ArticleBrowserPage,
  url: string
): Promise<string> {
  try {
    await page.goto(url, {
      waitUntil: 'domcontentloaded',
      timeout: readPositiveIntegerEnv(
        'WECHAT_NOTEBANK_NAVIGATION_TIMEOUT_MS',
        DEFAULT_NAVIGATION_TIMEOUT_MS
      ),
    });
  } catch (error) {
    if (!isNavigationTimeoutError(error)) {
      throw error;
    }
  }

  // 微信文章的图片和统计请求可能很久不结束；正文出现后即可解析。
  // 正文在首屏 HTML 里：页面加载完成后再宽限几秒还没有，就是错误页或验证页，不必等满超时。
  const timeout = readPositiveIntegerEnv('WECHAT_NOTEBANK_CONTENT_TIMEOUT_MS', DEFAULT_CONTENT_TIMEOUT_MS);
  const found = page.waitForSelector('#js_content', { timeout }).catch(() => {
    // 继续返回页面内容，让解析层给出统一的文章结构错误。
  });
  const loadedWithoutContent = page.waitForFunction
    ? page.waitForFunction('document.readyState === "complete"', { timeout })
      .then(() => new Promise<void>((resolve) => setTimeout(resolve, LOADED_GRACE_MS).unref()))
      .catch(() => found)
    : found;
  await Promise.race([found, loadedWithoutContent]);

  return await page.content();
}

/**
 * 默认保留 Chrome 沙箱。仅当显式 opt-in，或以 root 身份运行
 * （沙箱无法在 root 下启动）时才关闭。
 */
function shouldDisableSandbox(): boolean {
  if (process.env.WECHAT_NOTEBANK_NO_SANDBOX === '1') {
    return true;
  }

  return typeof process.getuid === 'function' && process.getuid() === 0;
}

function isNavigationTimeoutError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }

  return error.name === 'TimeoutError' || /Navigation timeout/i.test(error.message);
}

/**
 * 解析微信公众号 HTML，提取文章内容
 */
export function parseWechatArticle(html: string, url: string): ParseResult {
  const $ = cheerio.load(html);

  // 图片模式文章的图片列表在页面脚本里，#js_content 只有标题和文字说明；
  // 照常保存会得到一份缺图、缺作者的“成功”文件，所以写文件之前就明确拒绝（#19 决策）。
  if ($('#js_image_content').length) {
    throw new CommandError(
      'ARTICLE_UNSUPPORTED',
      '这是微信“图片模式”文章，正文是一组图片，当前版本还不能完整保存。已停止，没有写入文件，请先保留原链接'
    );
  }

  // 尝试多种选择器来获取标题
  let title = '';
  if ($('#activity-name').length) {
    title = $('#activity-name').text().trim();
  } else if ($('h1').length) {
    title = $('h1').first().text().trim();
  } else if ($('.article-title').length) {
    title = $('.article-title').text().trim();
  }

  // 获取作者
  let author = '';
  if ($('#js_name').length) {
    author = $('#js_name').text().trim();
  } else if ($('.account_nickname').length) {
    author = $('.account_nickname').text().trim();
  } else if ($('[itemprop="author"]').length) {
    author = $('[itemprop="author"]').text().trim();
  }

  // 获取公众号名称
  let wechatName = author;

  // 获取发布时间：页面文字可能是“6月11日”“昨天”这种没有年份的写法，认不出来就用脚本里的时间戳
  const timeText = ($('#publish_time').length ? $('#publish_time') : $('.time')).text().trim();
  const pubDate = parseDateText(timeText) || extractWechatTimestampDate(html) || formatLocalDate(new Date());

  // 获取正文内容
  let content = '';
  if ($('#js_content').length) {
    content = $('#js_content').html() || '';
  } else if ($('.article-content').length) {
    content = $('.article-content').html() || '';
  } else if ($('article').length) {
    content = $('article').html() || '';
  }

  // 如果解析失败，抛出错误
  if (!title || !content) {
    throw new Error('解析失败：无法提取文章标题或内容。可能是反爬机制或页面结构变化。');
  }

  // 清理 HTML
  content = cleanHtml(content);

  return {
    title,
    author,
    wechatName,
    pubDate,
    content,
  };
}

function cleanHtml(html: string): string {
  const $ = cheerio.load(html);

  // 移除可能存在的脚注、版权信息等
  $('[class*="copyright"], [class*="footer"], [id*="copyright"]').remove();

  // 处理懒加载图片：将 data-src 转为 src（如果 src 是占位符）
  $('img[data-src]').each((_, img) => {
    const $img = $(img);
    const dataSrc = $img.attr('data-src');
    const currentSrc = $img.attr('src') || '';

    // 如果 src 是 data URI 占位符，用 data-src 替换
    if (currentSrc.startsWith('data:') || currentSrc === '') {
      if (dataSrc) {
        $img.attr('src', dataSrc);
      }
    }
    $img.removeAttr('data-src');
  });

  // 微信编辑器常把加粗套加粗（<strong><strong>），转成 Markdown 会多出没配平的 **；只留最外层
  $(':is(strong, b) :is(strong, b), :is(em, i) :is(em, i)').each((_, nested) => {
    $(nested).replaceWith($(nested).contents());
  });

  normalizeCodeBlocks($);
  replaceVideoPlayers($);

  // 保留段落和基本格式
  return $.html();
}

/** 渲染后的视频播放器整块换成一行占位，避免按钮文字混进正文。 */
function replaceVideoPlayers($: cheerio.CheerioAPI): void {
  $('.video_iframe:not(iframe)').each((_, player) => {
    const duration = $(player).find('.js_total_time').first().text().trim();
    $(player).replaceWith(`<p>${/[1-9]/.test(duration) ? `【视频 ${duration}】` : '【视频】'}</p>`);
  });
}

function normalizeCodeBlocks($: cheerio.CheerioAPI): void {
  $('.code-snippet__fix').each((_, snippet) => {
    const $snippet = $(snippet);
    const $pre = $snippet.is('pre') ? $snippet : $snippet.find('pre').first();

    if (!$pre.length) {
      return;
    }

    $snippet.replaceWith(createCleanCodeBlock($, $pre));
  });

  $('pre').each((_, pre) => {
    const $pre = $(pre);
    if (isCleanCodeBlock($pre)) {
      return;
    }

    $pre.replaceWith(createCleanCodeBlock($, $pre));
  });
}

function isCleanCodeBlock($pre: cheerio.Cheerio<any>): boolean {
  const attrs = $pre.attr() || {};
  const $code = $pre.children('code');

  return Object.keys(attrs).length === 0 && $code.length === 1 && $code.children().length === 0;
}

function createCleanCodeBlock(
  $: cheerio.CheerioAPI,
  $pre: cheerio.Cheerio<any>
): cheerio.Cheerio<any> {
  const language = extractCodeLanguage($pre);
  const $cleanPre = $('<pre></pre>');
  const $cleanCode = $('<code></code>');

  if (language) {
    $cleanCode.attr('class', `language-${language}`);
  }

  $cleanCode.text(extractCodeText($, $pre));
  $cleanPre.append($cleanCode);

  return $cleanPre;
}

/** Inserted at generated br/block boundaries; consecutive runs collapse to one \n. */
const CODE_BREAK_SENTINEL = '\u0001';
const CODE_BLOCK_TAGS = new Set(['p', 'div', 'section', 'li', 'tr']);

function extractCodeText($: cheerio.CheerioAPI, $pre: cheerio.Cheerio<any>): string {
  const $codeLines = $pre.children('code');
  const rawText = $codeLines.length > 1
    ? $codeLines
        .toArray()
        .map((code) => $(code).text())
        .join('\n')
    : extractCodeTextPreservingBreaks($, $pre);

  return normalizeCodeText(rawText);
}

function extractCodeTextPreservingBreaks(
  $: cheerio.CheerioAPI,
  $pre: cheerio.Cheerio<any>
): string {
  const $clone = $pre.clone();
  dropInterBlockWhitespace($, $clone);
  $clone.find('br').replaceWith(CODE_BREAK_SENTINEL);

  for (const el of $clone.find([...CODE_BLOCK_TAGS].join(',')).toArray()) {
    $(el).before(CODE_BREAK_SENTINEL);
    $(el).after(CODE_BREAK_SENTINEL);
  }

  return $clone.text().replace(new RegExp(`${CODE_BREAK_SENTINEL}+`, 'g'), '\n');
}

function dropInterBlockWhitespace($: cheerio.CheerioAPI, $root: cheerio.Cheerio<any>): void {
  const elements = [$root.get(0), ...$root.find('*').toArray()].filter(Boolean);

  for (const el of elements) {
    for (const child of $(el).contents().toArray()) {
      if (!isWhitespaceTextNode(child)) {
        continue;
      }

      if (isCodeBlockTag(child.prev) || isCodeBlockTag(child.next)) {
        $(child).remove();
      }
    }
  }
}

function isWhitespaceTextNode(node: { type?: string; data?: string }): boolean {
  return node.type === 'text' && typeof node.data === 'string' && /^\s*$/.test(node.data);
}

function isCodeBlockTag(node: { type?: string; name?: string } | null | undefined): boolean {
  return node?.type === 'tag' && typeof node.name === 'string' && CODE_BLOCK_TAGS.has(node.name);
}

function normalizeCodeText(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/\u00a0/g, ' ')
    .replace(/^\n+/, '')
    .replace(/\n+$/, '');
}

function extractCodeLanguage($pre: cheerio.Cheerio<any>): string {
  const dataLang = sanitizeCodeLanguage($pre.attr('data-lang') || '');
  if (dataLang) {
    return dataLang;
  }

  const className = $pre.attr('class') || '';
  const classLang = className.match(/\b(?:language-|code-snippet__)([a-zA-Z0-9_+-]+)/);

  return sanitizeCodeLanguage(classLang?.[1] || '');
}

function sanitizeCodeLanguage(language: string): string {
  return language
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_+-]/g, '');
}

/** 页面上的日期文字转成 YYYY-MM-DD；没有四位年份或认不出来时返回空串，由调用方换别的来源。 */
function parseDateText(text: string): string {
  const parts = text.match(/(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/)
    || text.match(/(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
  if (parts) {
    return formatDateParts(Number(parts[1]), Number(parts[2]), Number(parts[3]));
  }

  const date = new Date(/\d{4}/.test(text) ? text : NaN);
  return isNaN(date.getTime()) ? '' : formatLocalDate(date);
}

function formatLocalDate(date: Date): string {
  return formatDateParts(date.getFullYear(), date.getMonth() + 1, date.getDate());
}

function extractWechatTimestampDate(html: string): string {
  const match = html.match(/\b(?:var\s+|window\.)ct\s*=\s*["'](\d{10})["']/);
  if (!match) return '';

  const timestamp = Number(match[1]) * 1000;
  const date = new Date(timestamp);
  if (isNaN(date.getTime())) return '';

  return formatDateInTimeZone(date, 'Asia/Shanghai');
}

function formatDateParts(year: number, month: number, day: number): string {
  return [
    String(year).padStart(4, '0'),
    String(month).padStart(2, '0'),
    String(day).padStart(2, '0'),
  ].join('-');
}

function formatDateInTimeZone(date: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);

  const values = Object.fromEntries(
    parts
      .filter((part) => part.type !== 'literal')
      .map((part) => [part.type, part.value])
  );

  return `${values.year}-${values.month}-${values.day}`;
}

export function buildMeta(result: ParseResult, url: string): ArticleMeta {
  return {
    title: result.title,
    author: result.author,
    wechatName: result.wechatName,
    pubDate: result.pubDate,
    sourceUrl: url,
    archivedAt: new Date().toISOString(),
    tags: [],
  };
}
