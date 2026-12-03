/**
 * 公众号合集（appmsgalbum）：作者自己把文章编进去的公开列表，不登录就能读，带标题、日期和直链。
 * 这是纯解析模块，不发请求。合集只覆盖作者放进去的文章，不等于公众号的全部历史。
 */

export interface AccountInfo {
  /** 公众号名称 */
  name: string | null;
  /** 公众号的 __biz */
  biz: string | null;
  /** 公众号原始 ID（gh_ 开头） */
  ghId: string | null;
  /** 这篇文章所属的合集 */
  albumIds: string[];
}

export interface AlbumRef {
  biz: string;
  albumId: string;
}

export interface AlbumArticle {
  title: string;
  url: string;
  /** 北京时间的发布日期 YYYY-MM-DD */
  pubDate: string | null;
}

export interface AlbumPage {
  title: string | null;
  total: number | null;
  articles: AlbumArticle[];
  /** 下一页的翻页参数；没有下一页时为 null */
  next: { msgid: string; itemidx: string } | null;
}

/** 从文章页面 HTML 里读出公众号身份和这篇文章所属的合集。 */
export function parseAccountFromArticleHtml(html: string): AccountInfo {
  const grab = (pattern: RegExp): string | null => html.match(pattern)?.[1] || null;
  return {
    name: grab(/var nickname = htmlDecode\("([^"]+)"\)/),
    biz: grab(/var biz = (?:"" \|\| )?"([A-Za-z0-9+/=]+)"/),
    ghId: grab(/var user_name = "(gh_[0-9a-z]+)"/),
    albumIds: [...new Set([...html.matchAll(/album_id=(\d+)/g)].map((match) => match[1]))],
  };
}

/** 合集页链接（mp.weixin.qq.com/mp/appmsgalbum?__biz=…&album_id=…）→ 合集标识；不是合集链接时返回 null。 */
export function parseAlbumUrl(rawUrl: string): AlbumRef | null {
  try {
    const url = new URL(rawUrl);
    const biz = url.searchParams.get('__biz');
    const albumId = url.searchParams.get('album_id');
    if (url.hostname !== 'mp.weixin.qq.com' || url.pathname !== '/mp/appmsgalbum' || !biz || !/^\d+$/.test(albumId || '')) {
      return null;
    }
    return { biz, albumId: albumId as string };
  } catch {
    return null;
  }
}

/** 合集列表接口地址；next 为上一页最后一条的翻页参数。 */
export function buildAlbumApiUrl(ref: AlbumRef, next: AlbumPage['next']): string {
  const params = new URLSearchParams({
    action: 'getalbum',
    __biz: ref.biz,
    album_id: ref.albumId,
    count: '20',
    f: 'json',
    ...(next ? { begin_msgid: next.msgid, begin_itemidx: next.itemidx } : {}),
  });
  return `https://mp.weixin.qq.com/mp/appmsgalbum?${params}`;
}

/** 解析合集列表接口的一页 JSON；结构不对或接口报错时抛错（区别于“合集是空的”）。 */
export function parseAlbumPage(body: string): AlbumPage {
  let payload: any;
  try {
    payload = JSON.parse(body);
  } catch {
    throw new Error('合集接口返回的不是 JSON');
  }
  const ret = payload?.base_resp?.ret;
  const resp = payload?.getalbum_resp;
  if (ret !== 0 || !resp || typeof resp !== 'object') {
    throw new Error(`合集接口返回异常（ret=${ret ?? '缺失'}）`);
  }

  // 只有一篇时接口给的是对象而不是数组
  const rawList = resp.article_list;
  const list: any[] = Array.isArray(rawList) ? rawList : rawList ? [rawList] : [];
  const articles = list
    .filter((item) => typeof item?.title === 'string' && typeof item?.url === 'string')
    .map((item) => ({
      title: item.title.trim(),
      url: item.url.replace(/&amp;/g, '&'),
      pubDate: toShanghaiDate(Number(item.create_time)),
    }));
  const last = list[list.length - 1];
  const total = Number(resp.base_info?.article_count);
  return {
    title: typeof resp.base_info?.title === 'string' ? resp.base_info.title : null,
    total: Number.isInteger(total) ? total : null,
    articles,
    next: resp.continue_flag === '1' && last?.msgid && last?.itemidx
      ? { msgid: String(last.msgid), itemidx: String(last.itemidx) }
      : null,
  };
}

function toShanghaiDate(epochSeconds: number): string | null {
  if (!Number.isFinite(epochSeconds) || epochSeconds <= 0) {
    return null;
  }
  return new Date((epochSeconds + 8 * 3600) * 1000).toISOString().slice(0, 10);
}
