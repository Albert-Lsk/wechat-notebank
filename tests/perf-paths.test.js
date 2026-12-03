const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { findArticleBySourceUrl } = require('../dist/lib/storage');
const { localizeImages } = require('../dist/lib/images');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wechat-notebank-perf-'));
const urlFor = (mid) => `https://mp.weixin.qq.com/s?__biz=MzPerf==&mid=${mid}&idx=1&sn=x`;
const article = (url, extra = '') =>
  `---\ntitle: t\n${extra}sourceUrl: >-\n  ${url}\ntags: []\n---\n正文\n`;

(async () => {
  // —— 去重缓存：缓存只是加速，结果必须和每次全量重读一致 ——
  const archive = path.join(tempDir, 'archive');
  fs.mkdirSync(archive);
  fs.mkdirSync(path.join(archive, '目录.md')); // 名字像文章的目录要忽略
  fs.writeFileSync(path.join(archive, 'note.md'), '没有 frontmatter 的笔记\n');
  fs.writeFileSync(path.join(archive, 'placeholder.md'), ''); // 别的进程刚预留的空占位
  fs.writeFileSync(path.join(archive, 'a.md'), article(urlFor(1)));

  assert.strictEqual(await findArticleBySourceUrl(archive, urlFor(2)), null);
  assert.strictEqual(await findArticleBySourceUrl(archive, urlFor(1)), path.join(archive, 'a.md'));

  // 第一次查的时候还是空占位，之后别的进程写完了：必须能查到
  fs.writeFileSync(path.join(archive, 'placeholder.md'), article(urlFor(2)));
  assert.strictEqual(await findArticleBySourceUrl(archive, urlFor(2)), path.join(archive, 'placeholder.md'));

  // 新增文件看得到
  fs.writeFileSync(path.join(archive, 'c.md'), article(urlFor(3)));
  assert.strictEqual(await findArticleBySourceUrl(archive, urlFor(3)), path.join(archive, 'c.md'));

  // 命中的文件被删掉或 sourceUrl 被改掉：不能凭缓存说“已存在”
  fs.rmSync(path.join(archive, 'c.md'));
  assert.strictEqual(await findArticleBySourceUrl(archive, urlFor(3)), null);
  fs.writeFileSync(path.join(archive, 'a.md'), article(urlFor(9)));
  assert.strictEqual(await findArticleBySourceUrl(archive, urlFor(1)), null);
  assert.strictEqual(await findArticleBySourceUrl(archive, urlFor(9)), path.join(archive, 'a.md'));

  // frontmatter 比只读的文件头（4KB）还长：退回读整个文件
  fs.writeFileSync(path.join(archive, 'long.md'), article(urlFor(4), `summary: "${'长'.repeat(3000)}"\n`));
  assert.strictEqual(await findArticleBySourceUrl(archive, urlFor(4)), path.join(archive, 'long.md'));
  assert.strictEqual(await findArticleBySourceUrl(path.join(tempDir, 'missing'), urlFor(1)), null);

  // frontmatter 损坏的文件：每次都要报错（不缓存、不吞掉），否则可能重复存档
  fs.writeFileSync(path.join(archive, 'zz-corrupt.md'), '---\ntags: [\n---\n损坏内容');
  await assert.rejects(findArticleBySourceUrl(archive, urlFor(404)));
  await assert.rejects(findArticleBySourceUrl(archive, urlFor(404)));
  fs.rmSync(path.join(archive, 'zz-corrupt.md'));

  // —— 图片并发下载：后发先至也不能打乱编号 ——
  const originalFetch = globalThis.fetch;
  let inFlight = 0;
  let maxInFlight = 0;
  globalThis.fetch = async (url) => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    const n = Number(new URL(url).searchParams.get('n'));
    await new Promise((resolve) => setTimeout(resolve, (20 - n) * 3)); // 越靠后的图越先回来
    inFlight -= 1;
    return n === 7
      ? new Response('no', { status: 403 })
      : new Response(Buffer.from(`image-${n}`), { status: 200, headers: { 'content-type': 'image/png' } });
  };
  try {
    // 开头混入空 src 的头像和 data: 内联图：都不算图片，也不占编号
    const html = '<img src="" class="account_avatar"><img src="data:image/gif;base64,R0lGOD">'
      + Array.from({ length: 20 }, (_, i) => `<p><img src="https://mmbiz.qpic.cn/x?n=${i + 1}"></p>`).join('');
    const assets = path.join(tempDir, 'post.assets');
    const result = await localizeImages(html, assets, 'post.assets');
    assert.deepStrictEqual([result.total, result.downloaded], [20, 19]);
    assert.ok(maxInFlight > 1 && maxInFlight <= 6, `并发数应在 2..6，实际 ${maxInFlight}`);
    for (let n = 1; n <= 20; n += 1) {
      if (n === 7) {
        assert.ok(result.content.includes('https://mmbiz.qpic.cn/x?n=7'), '失败的图保留远程地址');
        continue;
      }
      assert.ok(result.content.includes(`src="./post.assets/img${n}.png"`));
      assert.strictEqual(fs.readFileSync(path.join(assets, `img${n}.png`), 'utf8'), `image-${n}`);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }

  // —— 批量导入共用一个浏览器；全部跳过时一次都不启动 ——
  const home = path.join(tempDir, 'home');
  fs.mkdirSync(path.join(home, '.config', 'alskai-notebank'), { recursive: true });
  fs.writeFileSync(
    path.join(home, '.config', 'alskai-notebank', 'config.json'),
    JSON.stringify({ archivePath: path.join(home, 'archive') })
  );
  fs.writeFileSync(path.join(home, 'inbox.txt'), [1, 2, 3].map((n) => `https://mp.weixin.qq.com/s/batch-${n}`).join('\n'));
  const launchLog = path.join(home, 'launches.log');
  const runImport = () => {
    fs.writeFileSync(launchLog, '');
    const result = spawnSync(process.execPath, [path.join(__dirname, '..', 'dist', 'index.js'), 'import', 'inbox.txt', '--json'], {
      cwd: home,
      encoding: 'utf8',
      env: {
        ...process.env,
        HOME: home,
        NODE_OPTIONS: `--require=${path.join(__dirname, 'helpers', 'mock-puppeteer.js')}`,
        WECHAT_NOTEBANK_TEST_HTML_FILE: path.join(__dirname, 'fixtures', 'wechat-article.html'),
        WECHAT_NOTEBANK_TEST_LAUNCH_LOG: launchLog,
      },
    });
    assert.strictEqual(result.status, 0, result.stderr || result.stdout);
    return [JSON.parse(result.stdout).result.summary, fs.readFileSync(launchLog, 'utf8').length];
  };
  assert.deepStrictEqual(runImport(), [{ success: 3, failure: 0, skipped: 0 }, 1]);
  assert.deepStrictEqual(runImport(), [{ success: 0, failure: 0, skipped: 3 }, 0]);

  fs.rmSync(tempDir, { recursive: true, force: true });
  console.log('perf path tests passed');
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
