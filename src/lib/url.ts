/**
 * 抓取地址的安全校验：只允许 http/https 公网地址，
 * 阻断 file://、内网 / 回环 / 链路本地地址以及云元数据端点，避免 SSRF 与本地文件读取。
 */

// 私有 / 回环 / 链路本地等不应被抓取的网段
const BLOCKED_IPV4_PATTERNS: RegExp[] = [
  /^127\./, // 回环
  /^10\./, // 私有 A
  /^192\.168\./, // 私有 C
  /^169\.254\./, // 链路本地 / 云元数据 169.254.169.254
  /^0\./, // 当前网络
  /^192\.0\.2\./, // TEST-NET
];

function isBlockedIpv4(host: string): boolean {
  // 172.16.0.0 – 172.31.255.255（私有 B）
  const privateB = host.match(/^172\.(\d{1,3})\./);
  if (privateB) {
    const second = Number(privateB[1]);
    if (second >= 16 && second <= 31) {
      return true;
    }
  }

  return BLOCKED_IPV4_PATTERNS.some((pattern) => pattern.test(host));
}

function isBlockedHostname(hostname: string): boolean {
  // 末尾的点是 DNS 根域写法，localhost. 与 localhost 是同一台机器
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');

  if (host === 'localhost' || host.endsWith('.localhost')) {
    return true;
  }

  // IPv6 回环 / 未指定地址
  if (host === '::1' || host === '::') {
    return true;
  }

  // 内嵌 IPv4 的 IPv6（IPv4 映射 ::ffff:、IPv4 兼容 ::、NAT64 64:ff9b::）。
  // URL 解析后是十六进制写法（::ffff:127.0.0.1 → ::ffff:7f00:1），要还原成点分十进制再判断。
  const embedded = host.match(/^(?:::ffff:|::|64:ff9b::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (embedded) {
    const high = parseInt(embedded[1], 16);
    const low = parseInt(embedded[2], 16);
    return isBlockedIpv4(`${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`);
  }

  // IPv6 唯一本地地址 (fc00::/7) 与链路本地 (fe80::/10)
  if (/^f[cd][0-9a-f]{2}:/.test(host) || /^fe[89ab][0-9a-f]:/.test(host)) {
    return true;
  }

  // 网段规则只对 IP 字面量生效；10.example.com 这类域名是公网主机
  return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) && isBlockedIpv4(host);
}

/**
 * 校验抓取地址；不合法时抛出带原因的错误。
 *
 * allowPrivate 仅用于显式枚举自建本地 feed 源（如本机 wewe-rss）的
 * import-rss 场景：fetch/search 等面向任意 URL 的命令不得传它。
 */
export function assertSafeArticleUrl(
  rawUrl: string,
  options?: { allowPrivate?: boolean }
): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`无效的链接: ${rawUrl}`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`不支持的协议 "${parsed.protocol}"，只允许 http/https 链接`);
  }

  if (!options?.allowPrivate && isBlockedHostname(parsed.hostname)) {
    throw new Error(`拒绝抓取内网 / 本地地址: ${parsed.hostname}`);
  }

  return parsed;
}

/** 公众号文章链接：短链 /s/xxx 与带参数的 /s?__biz=... 两种形态都算。 */
export function looksLikeWechatArticleUrl(value: string | undefined): boolean {
  return /^https?:\/\/mp\.weixin\.qq\.com\/s[/?]/.test(value || '');
}

/** 从任意文本里抽出公众号文章链接，按出现顺序去重；遇到空白、中英文引号、括号、书名号、中文标点和 Markdown 的 * ` 即截断。 */
export function extractWechatArticleUrls(text: string): string[] {
  const matches = text.match(/https?:\/\/mp\.weixin\.qq\.com\/s[/?][^\s"'<>()（）[\]，。；！？、：“”‘’《》〈〉【】「」『』*`]*/g) || [];
  // 链接后面紧跟的英文句读（"see url." "url, next"）不属于链接；去掉后不再像文章链接的（如光秃秃的 /s?）丢弃
  const urls = matches
    .map((url) => url.replace(/&amp;/g, '&').replace(/[.,;:!?]+$/, ''))
    .filter(looksLikeWechatArticleUrl);
  return [...new Set(urls)];
}

/**
 * 同一篇文章的去重键：长链只看 __biz + mid + idx（忽略协议、sn/chksm/scene 等追踪参数和 #rd），
 * 短链 /s/<id> 只看路径。短链与长链之间无法离线换算，仍会各存一份。
 * 认不出文章身份的链接（例如搜狗给的 /s?src=…&signature=… 临时链接）用整条链接当键：
 * 宁可多存一份，也不能把两篇不同的文章当成同一篇而漏存。
 */
export function wechatArticleKey(rawUrl: string): string {
  try {
    const url = new URL(rawUrl);
    const biz = url.searchParams.get('__biz');
    const mid = url.searchParams.get('mid');
    if (biz && mid) {
      return JSON.stringify([url.hostname, biz, mid, url.searchParams.get('idx') || '1']);
    }
    if (/^\/s\/[^/]+$/.test(url.pathname)) {
      return `${url.hostname}${url.pathname}`;
    }
    url.hash = '';
    return url.href; // 规范化后的整条链接，同一链接的不同写法（大小写、空白、转义）仍得到同一个键
  } catch {
    return rawUrl;
  }
}
