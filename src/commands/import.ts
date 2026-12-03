import { archiveArticle } from './fetch';
import { ArchiveRow, ImportItemResult, importText, importWorkbook } from '../lib/importer';
import { findArticleBySourceUrl, withSourceUrlLock } from '../lib/storage';
import { readConfig } from '../lib/config';
import { withSharedBrowser } from '../lib/parser';
import { CommandError, getErrorMessage } from '../lib/command-error';
import { resolveArchivePath } from './fetch';
import * as path from 'path';

export interface ImportCommandOptions {
  json?: boolean;
  noImages?: boolean;
  /** 不给文件时直接导入这段文本（剪贴板） */
  text?: string;
}

export interface ImportCommandResult {
  sourceFile: string;
  processingGoal: string | null;
  autoProcess: boolean;
  summary: {
    success: number;
    failure: number;
    skipped: number;
  };
  items: ImportItemResult[];
}

export async function importCommand(
  filePath: string | undefined,
  options: ImportCommandOptions = {}
): Promise<ImportCommandResult> {
  const log = options.json ? console.error : console.log;
  let config;
  try {
    config = await readConfig();
  } catch (error) {
    throw new CommandError('CONFIG_INVALID', getErrorMessage(error));
  }

  log(filePath ? `📚 正在导入: ${filePath}` : '📋 正在导入剪贴板里的链接');

  const archiveRow: ArchiveRow = async (row) => {
    let archivePath: string;
    try {
      archivePath = resolveArchivePath(config, row.outputPath || undefined);
    } catch (error) {
      return {
        status: 'failed',
        error: {
          code: 'CONFIG_INVALID',
          message: getErrorMessage(error),
        },
      };
    }

    try {
      return await withSourceUrlLock(archivePath, row.url, async () => {
        const existingFile = await findArticleBySourceUrl(archivePath, row.url);
        if (existingFile) {
          log(`⏭️  [第 ${row.rowNumber} 行] 已存在，跳过: ${row.url}`);
          return {
            status: 'skipped' as const,
            archiveRoot: archivePath,
            savedFile: existingFile,
            reason: 'SOURCE_URL_EXISTS',
          };
        }

        log(`📥 [第 ${row.rowNumber} 行] 正在获取文章: ${row.url}`);
        const result = await archiveArticle(row.url, archivePath, {
          noImages: options.noImages,
        });
        log(`✅ [第 ${row.rowNumber} 行] 已保存: ${result.filePath}`);
        return {
          status: 'archived' as const,
          archiveRoot: archivePath,
          savedFile: result.filePath,
          images: result.images,
        };
      });
    } catch (error) {
      const commandError = error instanceof CommandError
        ? error
        : new CommandError('TRANSACTION_FAILED', getErrorMessage(error));
      log(`❌ [第 ${row.rowNumber} 行] ${commandError.message}`);
      return {
        status: 'failed',
        archiveRoot: archivePath,
        error: {
          code: commandError.code,
          message: commandError.message,
        },
      };
    }
  };

  let summary;
  try {
    summary = await withSharedBrowser(() => filePath
      ? importWorkbook(filePath, archiveRow, { collectItems: true })
      : importText(options.text || '', archiveRow, { collectItems: true }));
  } catch (error) {
    throw error instanceof CommandError
      ? error
      : new CommandError('TRANSACTION_FAILED', getErrorMessage(error));
  }

  log('导入完成');
  log(`✅ 成功: ${summary.success}`);
  log(`❌ 失败: ${summary.failure}`);
  log(`⏭️  跳过: ${summary.skipped}`);

  if (summary.failures.length > 0 && !options.json) {
    console.log('失败详情:');
    for (const failure of summary.failures) {
      console.log(
        `❌ [第 ${failure.rowNumber} 行] 序号: ${failure.sequence}, 链接: ${failure.url}, 输出: ${failure.outputPath}, 原因: ${failure.message}`
      );
    }
  }

  const result: ImportCommandResult = {
    sourceFile: filePath ? path.resolve(filePath) : 'clipboard',
    processingGoal: config?.processingGoal ?? null,
    autoProcess: config?.autoProcess ?? false,
    summary: {
      success: summary.success,
      failure: summary.failure,
      skipped: summary.skipped,
    },
    items: summary.items || [],
  };

  if (summary.failure > 0 && !options.json) {
    throw new CommandError(
      'TRANSACTION_FAILED',
      `批量导入完成，但有 ${summary.failure} 行失败`
    );
  }

  return result;
}
