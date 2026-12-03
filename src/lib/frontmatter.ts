import grayMatter from 'gray-matter';

/**
 * 全项目统一从这里解析 frontmatter。
 *
 * gray-matter 不传 options 时会按“文件内容”缓存结果，带来三个坑：
 * 解析失败的内容第二次不再报错而是返回空 data；多次解析同一内容拿到的是同一个 data 对象，
 * 一处改动会污染另一处；读过的每个文件全文都留在内存里。传 {} 即可关闭缓存。
 */
function matter(content: string): grayMatter.GrayMatterFile<string> {
  return grayMatter(content, {});
}

// eslint-disable-next-line @typescript-eslint/no-namespace
namespace matter {
  export type GrayMatterFile<T extends grayMatter.Input> = grayMatter.GrayMatterFile<T>;

  /**
   * 把正文和元数据拼成文件内容。
   * 传对象而不是字符串：gray-matter 收到字符串会先把它当成“带 frontmatter 的文档”解析一遍，
   * 正文以 --- 开头（文章用分割线开头很常见）时，第一段正文会被吞进元数据。
   */
  export function stringify(content: string, data: object): string {
    return grayMatter.stringify({ content } as grayMatter.GrayMatterFile<string>, data);
  }
}

export default matter;
