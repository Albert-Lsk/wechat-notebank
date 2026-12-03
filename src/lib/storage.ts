import * as fs from 'fs-extra';
import { createHash, randomUUID } from 'crypto';
import * as path from 'path';
import matter from './frontmatter';
import { ArticleMeta } from '../types';
import { getProcessIdentity } from './process-identity';
import { wechatArticleKey } from './url';

const MAX_FILENAME_BYTES = 240;
const SOURCE_LOCK_RETRY_MS = 25;
const SOURCE_LOCK_TIMEOUT_MS = 60_000;
const INVALID_OWNER_STALE_MS = 45_000;
const SOURCE_LOCK_OWNER_FILE = 'owner.json';
interface SourceLockOwner {
  pid: number;
  token: string;
  processStartedAt: string;
}

export const FOLDER_L1 = 'L1_原文';      // 公众号文章原文
export const FOLDER_L2 = 'L2_原子卡片';  // 文章的原子想法卡片
export const FOLDER_L3 = 'L3_引用素材';  // 可以直接引用的素材
export const FOLDER_L4 = 'L4_阅读复盘';  // 保留出处，记录自己的理解

export async function ensureDirectories(basePath: string): Promise<void> {
  const dirs = [
    basePath,
    path.join(basePath, FOLDER_L1, 'WeChat'),
    path.join(basePath, FOLDER_L2),
    path.join(basePath, FOLDER_L3),
    path.join(basePath, FOLDER_L4),
  ];

  for (const dir of dirs) {
    await fs.ensureDir(dir);
  }
}

export function generateFilename(title: string, pubDate: string): string {
  const datePrefix = /^\d{4}-\d{2}-\d{2}$/.test(pubDate)
    ? pubDate
    : new Date().toISOString().split('T')[0];
  const safeTitle = title
    .replace(/[^\u4e00-\u9fa5a-zA-Z0-9]/g, '');
  const filenamePrefix = `${datePrefix}-`;
  const filenameExt = '.md';
  const titleByteLimit = MAX_FILENAME_BYTES - Buffer.byteLength(filenamePrefix + filenameExt);
  const safeTitleForFilename = truncateUtf8(safeTitle || 'untitled', titleByteLimit);

  return `${filenamePrefix}${safeTitleForFilename}.md`;
}

function truncateUtf8(value: string, maxBytes: number): string {
  let result = '';

  for (const char of Array.from(value)) {
    if (Buffer.byteLength(result + char) > maxBytes) {
      break;
    }
    result += char;
  }

  return result;
}

export async function saveArticle(
  archivePath: string,
  title: string,
  content: string,
  meta: ArticleMeta
): Promise<string> {
  const filePath = await reserveArticleFilePath(archivePath, title, meta.pubDate);
  await writeArticleFile(filePath, content, meta);

  return filePath;
}

// 原子预留最终文件路径（创建空占位文件），目录存在时才能正确检测同名文件冲突。
export async function reserveArticleFilePath(
  archivePath: string,
  title: string,
  pubDate: string
): Promise<string> {
  await fs.ensureDir(archivePath);

  const filename = generateFilename(title, pubDate);
  return getAvailableFilePath(archivePath, filename);
}

// 将文章正文和元数据写入指定文件。
export async function writeArticleFile(
  filePath: string,
  content: string,
  meta: ArticleMeta
): Promise<void> {
  const fileContent = matter.stringify(content, meta);
  await fs.writeFile(filePath, fileContent, 'utf-8');
}

export async function articleExistsBySourceUrl(
  archivePath: string,
  sourceUrl: string
): Promise<boolean> {
  return (await findArticleBySourceUrl(archivePath, sourceUrl)) !== null;
}

// archivePath → (文件名 → 去重键)。只缓存读到了 sourceUrl 的文件：
// 其他进程刚预留的空占位文件、没有 frontmatter 的笔记每次都重读，避免把“还没写完”记成“没有”。
const sourceKeyCache = new Map<string, Map<string, string>>();
const FRONTMATTER_HEAD_BYTES = 4096;

export async function findArticleBySourceUrl(
  archivePath: string,
  sourceUrl: string
): Promise<string | null> {
  let entries: string[];
  try {
    entries = await fs.readdir(archivePath);
  } catch {
    return null;
  }

  const key = wechatArticleKey(sourceUrl);
  let cache = sourceKeyCache.get(archivePath);
  if (!cache) {
    cache = new Map();
    sourceKeyCache.set(archivePath, cache);
  }

  // 每次都重新列目录，所以别的进程新增或删除的文件都看得到；
  // ponytail: 已缓存文件的 sourceUrl 在本进程运行期间被人手改成另一篇时不会察觉，真遇到再按 mtime 失效
  for (const entry of entries) {
    if (path.extname(entry).toLowerCase() !== '.md') {
      continue;
    }

    const filePath = path.join(archivePath, entry);
    let existing = cache.get(entry);
    if (existing === undefined || existing === key) {
      // 没缓存的要读；命中的再读一次，确认文件没被改掉或删掉
      const fresh = await readSourceKey(filePath);
      if (fresh === null) {
        cache.delete(entry);
        continue;
      }
      cache.set(entry, fresh);
      existing = fresh;
    }
    if (existing === key) {
      return filePath;
    }
  }

  return null;
}

// frontmatter 在文件最前面，只读文件头；头部没读到结束标记时才读整个文件。
async function readSourceKey(filePath: string): Promise<string | null> {
  let text: string;
  try {
    const handle = await fs.promises.open(filePath, 'r');
    try {
      const buffer = Buffer.alloc(FRONTMATTER_HEAD_BYTES);
      const { bytesRead } = await handle.read(buffer, 0, FRONTMATTER_HEAD_BYTES, 0);
      text = buffer.toString('utf-8', 0, bytesRead);
      const end = text.startsWith('---') ? text.indexOf('\n---', 3) : -1;
      if (end !== -1) {
        text = text.slice(0, end + 4);
      } else if (bytesRead === FRONTMATTER_HEAD_BYTES) {
        text = await handle.readFile('utf-8'); // 按位置读不移动文件指针，这里是从头读整个文件
      }
    } finally {
      await handle.close();
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EISDIR' || code === 'ENOENT') {
      return null; // 名字像文章的目录，或刚被删掉
    }
    throw error;
  }

  // frontmatter 损坏时让它抛出去：读不出来源就无法保证不重复存档，宁可失败
  const existing: unknown = matter(text).data?.sourceUrl;
  return typeof existing === 'string' ? wechatArticleKey(existing) : null;
}

export async function withSourceUrlLock<T>(
  archivePath: string,
  sourceUrl: string,
  action: () => Promise<T>
): Promise<T> {
  const lockDirectory = path.join(archivePath, '.alskai-notebank-locks');
  const lockName = createHash('sha256').update(wechatArticleKey(sourceUrl)).digest('hex');
  const lockPath = path.join(lockDirectory, `${lockName}.lock`);
  await ensureSafeLockDirectory(archivePath, lockDirectory);

  const currentProcessIdentity = await getProcessIdentity(process.pid);
  if (currentProcessIdentity.status !== 'found') {
    throw new Error(`无法读取进程启动身份: ${process.pid}`);
  }
  const owner: SourceLockOwner = {
    pid: process.pid,
    token: randomUUID(),
    processStartedAt: currentProcessIdentity.identity,
  };
  const candidatePath = `${lockPath}.candidate-${owner.token}`;
  try {
    await fs.ensureDir(candidatePath);
    await fs.writeJson(path.join(candidatePath, SOURCE_LOCK_OWNER_FILE), owner);
  } catch (error) {
    await fs.remove(candidatePath);
    throw error;
  }

  const startedAt = Date.now();
  let acquired = false;
  try {
    while (!acquired) {
      try {
        await fs.rename(candidatePath, lockPath);
        acquired = true;
      } catch (error) {
        if (!isLockConflict(error)) {
          throw error;
        }
        if (await quarantineAbandonedLock(lockPath)) {
          continue;
        }
        if (Date.now() - startedAt >= SOURCE_LOCK_TIMEOUT_MS) {
          throw new Error(`等待来源归档锁超时: ${sourceUrl}`);
        }
        await delay(SOURCE_LOCK_RETRY_MS);
      }
    }
  } finally {
    if (!acquired) {
      await fs.remove(candidatePath);
    }
  }

  try {
    return await action();
  } finally {
    try {
      await releaseOwnedLock(lockPath, owner);
    } catch {
      // action 的结果不应因锁清理残留被伪装成失败。
    }
    try {
      await removeEmptyLockDirectory(lockDirectory);
    } catch {
      // 保留残留锁目录，下一次调用仍可安全复用或诊断。
    }
  }
}

async function ensureSafeLockDirectory(
  archivePath: string,
  lockDirectory: string
): Promise<void> {
  await fs.ensureDir(archivePath);
  if (await fs.pathExists(lockDirectory)) {
    const stat = await fs.lstat(lockDirectory);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error(`来源归档锁目录无效: ${lockDirectory}`);
    }
    return;
  }
  await fs.ensureDir(lockDirectory);
  const stat = await fs.lstat(lockDirectory);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`来源归档锁目录无效: ${lockDirectory}`);
  }
}

async function removeEmptyLockDirectory(lockDirectory: string): Promise<void> {
  try {
    await fs.rmdir(lockDirectory);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTEMPTY' && code !== 'EEXIST') {
      throw error;
    }
  }
}

async function quarantineAbandonedLock(lockPath: string): Promise<boolean> {
  const inspection = await inspectSourceLock(lockPath);
  if (!inspection) {
    return true;
  }

  const { owner, stat } = inspection;
  if (owner) {
    const currentProcessIdentity = await getProcessIdentity(owner.pid);
    if (currentProcessIdentity.status === 'unknown') {
      return false;
    }
    if (
      currentProcessIdentity.status === 'found' &&
      currentProcessIdentity.identity === owner.processStartedAt
    ) {
      return false;
    }
  } else if (Date.now() - stat.mtimeMs < INVALID_OWNER_STALE_MS) {
    return false;
  }

  const lockIdentity = owner?.token || createHash('sha256')
    .update(`${stat.dev}:${stat.ino}:${stat.birthtimeMs}`)
    .digest('hex');
  const quarantinePath = `${lockPath}.stale-${lockIdentity}`;
  try {
    await fs.rename(lockPath, quarantinePath);
    return true;
  } catch (error) {
    if (hasErrorCode(error, 'ENOENT')) {
      return true;
    }
    if (isLockConflict(error)) {
      return false;
    }
    throw error;
  }
}

async function inspectSourceLock(
  lockPath: string
): Promise<{
  owner: SourceLockOwner | null;
  stat: fs.Stats;
} | null> {
  try {
    const stat = await fs.stat(lockPath);
    const owner = await readSourceLockOwner(lockPath);
    return { owner, stat };
  } catch (error) {
    if (hasErrorCode(error, 'ENOENT')) {
      return null;
    }
    throw error;
  }
}

async function releaseOwnedLock(
  lockPath: string,
  expectedOwner: SourceLockOwner
): Promise<void> {
  const currentOwner = await readSourceLockOwner(lockPath);
  if (!currentOwner || currentOwner.token !== expectedOwner.token) {
    return;
  }

  const releasedPath = `${lockPath}.released-${expectedOwner.token}`;
  try {
    await fs.rename(lockPath, releasedPath);
  } catch (error) {
    if (hasErrorCode(error, 'ENOENT')) {
      return;
    }
    throw error;
  }
  await fs.remove(releasedPath);
}

async function readSourceLockOwner(lockPath: string): Promise<SourceLockOwner | null> {
  try {
    const data: unknown = await fs.readJson(
      path.join(lockPath, SOURCE_LOCK_OWNER_FILE)
    );
    if (!isSourceLockOwner(data)) {
      return null;
    }
    return data;
  } catch (error) {
    if (hasErrorCode(error, 'ENOENT') || hasErrorCode(error, 'ENOTDIR')) {
      return null;
    }
    if (error instanceof SyntaxError) {
      return null;
    }
    throw error;
  }
}

function isSourceLockOwner(value: unknown): value is SourceLockOwner {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const owner = value as Record<string, unknown>;
  return (
    Number.isInteger(owner.pid) &&
    (owner.pid as number) > 0 &&
    typeof owner.token === 'string' &&
    owner.token.length > 0 &&
    typeof owner.processStartedAt === 'string' &&
    owner.processStartedAt.length > 0
  );
}

function hasErrorCode(error: unknown, code: string): boolean {
  return Boolean(
    error &&
    typeof error === 'object' &&
    'code' in error &&
    (error as NodeJS.ErrnoException).code === code
  );
}

function isLockConflict(error: unknown): boolean {
  return (
    hasErrorCode(error, 'EEXIST') ||
    hasErrorCode(error, 'ENOTEMPTY') ||
    hasErrorCode(error, 'ENOTDIR')
  );
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

// 用 'wx' 独占创建做原子占位：EEXIST 说明名字已被占用（含其他进程刚预留的
// 占位文件），换下一个名字重试；创建成功即锁死该文件名，同名 .assets 目录
// 也随之一并独占，后续 writeArticleFile 覆盖自己的占位文件即可。
async function getAvailableFilePath(archivePath: string, filename: string): Promise<string> {
  const parsed = path.parse(filename);
  let filePath = path.join(archivePath, filename);
  let counter = 2;

  for (;;) {
    try {
      const fd = await fs.open(filePath, 'wx');
      await fs.close(fd);
      return filePath;
    } catch (error) {
      if (!hasErrorCode(error, 'EEXIST')) {
        throw error;
      }
      filePath = path.join(archivePath, `${parsed.name}-${counter}${parsed.ext}`);
      counter++;
    }
  }
}

export function getL1Path(basePath: string): string {
  return path.join(basePath, FOLDER_L1, 'WeChat');
}
