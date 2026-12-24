#!/usr/bin/env node

// 命令按需加载：--version / --help / doctor 不必为 Chrome 驱动、Excel 解析这些重依赖付启动时间
const initCommand: typeof import('./commands/init').initCommand = (...args) => require('./commands/init').initCommand(...args);
const fetchCommand: typeof import('./commands/fetch').fetchCommand = (...args) => require('./commands/fetch').fetchCommand(...args);
const importCommand: typeof import('./commands/import').importCommand = (...args) => require('./commands/import').importCommand(...args);
const searchCommand: typeof import('./commands/search').searchCommand = (...args) => require('./commands/search').searchCommand(...args);
const importRssCommand: typeof import('./commands/import-rss').importRssCommand = (...args) => require('./commands/import-rss').importRssCommand(...args);
const setupCommand: typeof import('./commands/setup').setupCommand = (...args) => require('./commands/setup').setupCommand(...args);
const doctorCommand: typeof import('./commands/doctor').doctorCommand = (...args) => require('./commands/doctor').doctorCommand(...args);
const createPackCommand: typeof import('./commands/pack').createPackCommand = (...args) => require('./commands/pack').createPackCommand(...args);
const approvePackCommand: typeof import('./commands/pack-approve').approvePackCommand = (...args) => require('./commands/pack-approve').approvePackCommand(...args);
const updatePackCommand: typeof import('./commands/pack-update').updatePackCommand = (...args) => require('./commands/pack-update').updatePackCommand(...args);
const rejectPackCommand: typeof import('./commands/pack-reject').rejectPackCommand = (...args) => require('./commands/pack-reject').rejectPackCommand(...args);
const revokePackCommand: typeof import('./commands/pack-revoke').revokePackCommand = (...args) => require('./commands/pack-revoke').revokePackCommand(...args);
import { configExists } from './lib/config';
import {
  isJsonOutputRequested,
  normalizeCliArgs,
  parseFetchArgs,
  parseDoctorArgs,
  parseInitArgs,
  parseImportArgs,
  parsePackCreateArgs,
  parsePackApproveArgs,
  parsePackUpdateArgs,
  parsePackRejectArgs,
  parsePackRevokeArgs,
  parseSearchArgs,
  parseImportRssArgs,
  parseSetupArgs,
} from './lib/cli';
import { writeJsonOutput } from './lib/command-output';
import { CommandError, getErrorMessage } from './lib/command-error';
import { getPackageVersion } from './lib/package-info';
import { readClipboardText } from './lib/clipboard';
import { extractWechatArticleUrls } from './lib/url';

async function main() {
  const normalized = normalizeCliArgs(process.argv.slice(2));
  const { command, args } = normalized;

  // 帮助信息
  if (command === '--help' || command === '-h' || !command) {
    console.log(`
wechat-notebank / alskai-notebank - 微信公众号文章存档工具 🏦

使用方法:
  alskai-notebank init                    初始化知识库
  alskai-notebank init --scope <global|project> --archive-path <folder> [options]
                                          配置全局默认或项目覆盖
  alskai-notebank setup --agents <codex|claude|codex,claude> [--dry-run] [--json]
                                          安装或更新 Agent 集成（macOS Apple Silicon）
  alskai-notebank doctor [--json]          只读诊断环境、配置与加工包完整性
  alskai-notebank pack create --source <file> --manifest <manifest.json> [--dry-run] [--json]
                                          创建或修订待审核加工包（--dry-run 只校验不落盘）
  alskai-notebank pack update <pack> --manifest <manifest.json> [--json]
                                          记录 L4 用户回答与 Agent 整理稿
  alskai-notebank pack approve <pack> --items <ids> [--json]
                                          选择性发布 L2/L3/L4 候选内容
  alskai-notebank pack reject <pack> [--json]
                                          拒绝待审核加工包
  alskai-notebank pack revoke <pack> --items <ids> [--json]
                                          撤销已发布的候选内容
  alskai-notebank <url> [--output <folder>] [--no-images] [--json]
                                          存档文章
  alskai-notebank fetch                   存档剪贴板里的公众号链接
  alskai-notebank import <文件> [--no-images] [--json]
                                          批量导入文章（Excel / Numbers / 任意含链接的文本文件）
  alskai-notebank import                  批量存档剪贴板里的所有公众号链接
  alskai-notebank --version               显示版本号
  alskai-notebank search "<文章链接或合集链接>" [--limit N] [--json]
                                          列出这篇文章所属合集里的全部文章（作者的往期文章）
  alskai-notebank search "<公众号名或专栏URL>" [--source sogou|mirror] [--limit N] [--account <name>] [--json]
                                          发现文章（搜狗 / 今天看啥；两个源目前都不可用，找往期文章请用上一条）
  alskai-notebank import-rss <feed-url> [--limit N] [--allow-local] [--json]
                                          读取 RSS/Atom/JSON Feed 订阅源，枚举文章列表（只读，不落盘）

兼容命令:
  wechat-notebank fetch <url> [--output <folder>] [--no-images] [--json]
                                          存档文章
  wechat-notebank import <Excel文件地址> [--no-images] [--json]
                                          批量导入文章
  wechat-notebank --help                  显示帮助

示例:
  alskai-notebank https://mp.weixin.qq.com/s/xxx -o ~/WeChatArticles
  alskai-notebank setup --agents codex --dry-run --json
  alskai-notebank doctor --json
  alskai-notebank pack create --source ./原文.md --manifest ./manifest.json --json
  alskai-notebank pack update ./Inbox/待审核加工包.md --manifest ./manifest.json --json
  alskai-notebank pack approve ./Inbox/待审核加工包.md --items L2-01,L3-02 --json
  alskai-notebank pack reject ./Inbox/待审核加工包.md --json
  alskai-notebank pack revoke ./Inbox/待审核加工包.md --items L2-01 --json
  alskai-notebank import ./articles.xlsx
  alskai-notebank import ~/inbox.txt
  alskai-notebank search "https://mp.weixin.qq.com/s/xxx" --limit 300 > 作者.md && alskai-notebank import 作者.md
  alskai-notebank search "饼干哥哥AGI" --limit 3 --json
  alskai-notebank search "https://www.jintiankansha.me/column/xxx" --json
  alskai-notebank import-rss "http://localhost:4000/feeds/all.atom" --limit 5 --allow-local --json
  wechat-notebank fetch https://mp.weixin.qq.com/s/xxx

首次使用会自动引导初始化设置。
    `);
    return;
  }

  // 版本信息
  if (command === '--version') {
    const version = await getPackageVersion();
    if (isJsonOutputRequested(args)) {
      writeJsonOutput({
        ok: true,
        command: 'version',
        status: 'ok',
        result: {
          version,
        },
      });
    } else {
      console.log(version);
    }
    return;
  }

  // 初始化命令
  if (command === 'init') {
    const jsonRequested = isJsonOutputRequested(args);
    let initArgs;
    try {
      initArgs = parseInitArgs(args);
    } catch (error) {
      const commandError = new CommandError('CLI_USAGE_ERROR', getErrorMessage(error));
      if (jsonRequested) {
        writeCommandJsonFailure('init', commandError);
        return;
      }
      console.error(`❌ ${commandError.message}`);
      process.exitCode = 1;
      return;
    }

    try {
      const result = await initCommand(initArgs);
      if (initArgs.json && result) {
        writeJsonOutput({
          ok: true,
          command: 'init',
          status: 'configured',
          result,
        });
      } else if (result) {
        console.log('✅ 配置已保存');
        console.log(`📍 范围: ${result.scope}`);
        console.log(`📄 配置: ${result.configFile}`);
        console.log(`📁 归档: ${result.archivePath}`);
      }
    } catch (error) {
      const commandError = error instanceof CommandError
        ? error
        : new CommandError('CONFIG_INVALID', getErrorMessage(error));
      if (initArgs.json) {
        writeCommandJsonFailure('init', commandError);
        return;
      }
      console.error(`❌ ${commandError.message}`);
      process.exitCode = 1;
    }
    return;
  }

  if (command === 'setup') {
    const jsonRequested = isJsonOutputRequested(args);
    try {
      const setupArgs = parseSetupArgs(args);
      const result = await setupCommand(setupArgs);
      if (setupArgs.json) {
        const unchanged = result.actions.every((action) => action.status === 'unchanged');
        writeJsonOutput({
          ok: true,
          command: 'setup',
          status: unchanged ? 'unchanged' : setupArgs.dryRun ? 'planned' : 'installed',
          result,
        });
      } else {
        for (const action of result.actions) {
          const label = action.status === 'planned'
            ? '预演'
            : action.status === 'unchanged'
              ? '无需更新'
              : action.status === 'updated'
                ? '已更新'
                : '已安装';
          console.log(`${label}: ${action.agent} -> ${action.target}`);
        }
        if (result.restartRequired) {
          const agentNames = result.agents.map(
            (agent) => agent === 'codex' ? 'Codex' : 'Claude Code'
          );
          console.log(`请重启 ${agentNames.join(' 和 ')} 以重新发现 Skill。`);
        }
      }
    } catch (error) {
      const commandError = error instanceof CommandError
        ? error
        : new CommandError('CLI_USAGE_ERROR', getErrorMessage(error));
      if (jsonRequested) {
        writeCommandJsonFailure('setup', commandError);
        return;
      }
      console.error(`❌ ${commandError.message}`);
      process.exitCode = 1;
    }
    return;
  }

  if (command === 'doctor') {
    const jsonRequested = isJsonOutputRequested(args);
    try {
      const doctorArgs = parseDoctorArgs(args);
      const result = await doctorCommand();
      if (doctorArgs.json) {
        writeJsonOutput({
          ok: result.status !== 'failed',
          command: 'doctor',
          status: result.status,
          result: {
            version: result.version,
            checks: result.checks,
          },
          ...(result.error ? { error: result.error } : {}),
        });
      } else {
        for (const check of result.checks) {
          console.log(`${check.status}: ${check.id} - ${check.message}`);
        }
      }
      if (result.status === 'failed') {
        process.exitCode = 1;
      }
    } catch (error) {
      const commandError = error instanceof CommandError
        ? error
        : new CommandError('CLI_USAGE_ERROR', getErrorMessage(error));
      if (jsonRequested) {
        writeCommandJsonFailure('doctor', commandError);
        return;
      }
      console.error(`❌ ${commandError.message}`);
      process.exitCode = 1;
    }
    return;
  }

  if (command === 'pack') {
    const jsonRequested = isJsonOutputRequested(args);
    const operation = args[0];
    const commandName = operation === 'approve'
      ? 'pack.approve'
      : operation === 'update'
        ? 'pack.update'
        : operation === 'reject'
          ? 'pack.reject'
          : operation === 'revoke'
            ? 'pack.revoke'
          : 'pack.create';
    try {
      if (operation === 'approve') {
        const packArgs = parsePackApproveArgs(args);
        const result = await approvePackCommand(packArgs);
        if (packArgs.json) {
          writeJsonOutput({
            ok: true,
            command: 'pack.approve',
            status: result.action === 'reuse' ? 'unchanged' : result.status,
            result,
          });
        } else {
          console.log(`✅ 已发布加工包内容: ${result.publishedFiles.join(', ')}`);
        }
        return;
      }
      if (operation === 'update') {
        const packArgs = parsePackUpdateArgs(args);
        const result = await updatePackCommand(packArgs);
        if (packArgs.json) {
          writeJsonOutput({
            ok: true,
            command: 'pack.update',
            status: result.action === 'reuse' ? 'unchanged' : 'updated',
            result,
          });
        } else {
          console.log(`✅ 加工包审核回答已更新: ${result.packFile}`);
        }
        return;
      }
      if (operation === 'reject') {
        const packArgs = parsePackRejectArgs(args);
        const result = await rejectPackCommand(packArgs);
        if (packArgs.json) {
          writeJsonOutput({
            ok: true,
            command: 'pack.reject',
            status: result.action === 'reuse' ? 'unchanged' : 'rejected',
            result,
          });
        } else {
          console.log(`✅ 加工包已拒绝: ${result.packFile}`);
        }
        return;
      }
      if (operation === 'revoke') {
        const packArgs = parsePackRevokeArgs(args);
        const result = await revokePackCommand(packArgs);
        if (packArgs.json) {
          writeJsonOutput({
            ok: true,
            command: 'pack.revoke',
            status: result.action === 'reuse' ? 'unchanged' : 'revoked',
            result,
          });
        } else {
          console.log(`✅ 已撤销加工包候选: ${result.revokedItems.join(', ')}`);
        }
        return;
      }
      const packArgs = parsePackCreateArgs(args);
      const result = await createPackCommand(packArgs);
      if (packArgs.json) {
        writeJsonOutput({
          ok: true,
          command: 'pack.create',
          status: result.action === 'reuse'
            ? 'unchanged'
            : packArgs.dryRun
              ? 'planned'
              : result.action === 'revise'
                ? 'revised'
                : 'created',
          result,
        });
      } else if (packArgs.dryRun) {
        console.log(`✅ 校验通过（dry-run 预演，未写入磁盘）: ${result.packFile}`);
      } else {
        console.log(`✅ 待审核加工包已创建: ${result.packFile}`);
      }
    } catch (error) {
      const commandError = error instanceof CommandError
        ? error
        : new CommandError('CLI_USAGE_ERROR', getErrorMessage(error));
      if (jsonRequested) {
        writeCommandJsonFailure(commandName, commandError);
        return;
      }
      console.error(`❌ ${commandError.message}`);
      process.exitCode = 1;
    }
    return;
  }

  // fetch 命令
  if (command === 'fetch') {
    const jsonRequested = isJsonOutputRequested(args);
    let fetchArgs;
    try {
      fetchArgs = parseFetchArgs(args);
    } catch (error) {
      const message = error instanceof Error ? error.message : '参数错误';
      if (jsonRequested) {
        writeCommandJsonFailure('fetch', new CommandError('CLI_USAGE_ERROR', message));
        return;
      }

      console.error(`❌ ${message}`);
      console.error('   用法: alskai-notebank <url> [--output <folder>] [--no-images] [--json]');
      process.exitCode = 1;
      return;
    }

    const { outputPath, json, noImages = false } = fetchArgs;
    let url = fetchArgs.url;
    // 人工模式没给链接时读剪贴板；--json 给 Agent 用，不碰用户剪贴板
    if (!url && !json) {
      try {
        const urls = extractWechatArticleUrls(readClipboardText());
        if (urls.length > 1) {
          console.error(`❌ 剪贴板里有 ${urls.length} 个公众号链接，要全部存档请运行: alskai-notebank import`);
          process.exitCode = 1;
          return;
        }
        url = urls[0];
        if (url) {
          console.log(`📋 从剪贴板读取链接: ${url}`);
        }
      } catch (error) {
        console.error(`❌ ${getErrorMessage(error)}`);
        process.exitCode = 1;
        return;
      }
    }
    if (!url) {
      if (json) {
        writeCommandJsonFailure('fetch', new CommandError('CLI_USAGE_ERROR', '请提供文章链接'));
        return;
      }

      console.error(json ? '❌ 请提供文章链接' : '❌ 请提供文章链接（剪贴板里也没有找到公众号链接）');
      console.error('   用法: alskai-notebank <url> [--output <folder>] [--no-images] [--json]');
      process.exitCode = 1;
      return;
    }

    // 未指定输出目录时，沿用默认配置；不存在则引导初始化
    if (!json && !outputPath && !(await configExists())) {
      console.log('🤖 首次使用，正在引导初始化...\n');
      await initCommand();
      console.log('');
    }

    try {
      const result = await fetchCommand(url, outputPath, { json, noImages });
      if (json) {
        writeJsonOutput({
          ok: true,
          command: 'fetch',
          status: result.reason === 'SOURCE_URL_EXISTS' ? 'skipped' : 'saved',
          result,
        });
      }
    } catch (error) {
      const commandError = error instanceof CommandError
        ? error
        : new CommandError('ARTICLE_UNAVAILABLE', getErrorMessage(error));

      if (json) {
        writeCommandJsonFailure('fetch', commandError);
        return;
      }

      console.error(`\n❌ 错误: ${commandError.message}`);
      process.exitCode = 1;
    }
    return;
  }

  // import 命令
  if (command === 'import') {
    const jsonRequested = isJsonOutputRequested(args);
    let importArgs;
    try {
      importArgs = parseImportArgs(args);
    } catch (error) {
      const commandError = new CommandError('CLI_USAGE_ERROR', getErrorMessage(error));
      if (jsonRequested) {
        writeCommandJsonFailure('import', commandError);
        return;
      }
      console.error(`❌ ${commandError.message}`);
      console.error('   用法: alskai-notebank import [文件] [--no-images] [--json]');
      process.exitCode = 1;
      return;
    }

    try {
      const result = await importCommand(importArgs.filePath, {
        json: importArgs.json,
        noImages: importArgs.noImages,
        ...(importArgs.filePath ? {} : { text: readClipboardText() }),
      });
      if (importArgs.json) {
        if (result.summary.failure > 0) {
          const message = `批量导入完成，但有 ${result.summary.failure} 行失败`;
          writeJsonOutput({
            ok: false,
            command: 'import',
            status: 'partial',
            result,
            error: {
              code: 'TRANSACTION_FAILED',
              message,
            },
          });
          process.exitCode = 1;
        } else {
          writeJsonOutput({
            ok: true,
            command: 'import',
            status: 'completed',
            result,
          });
        }
      }
    } catch (error) {
      const commandError = error instanceof CommandError
        ? error
        : new CommandError('TRANSACTION_FAILED', getErrorMessage(error));
      if (importArgs.json) {
        writeCommandJsonFailure('import', commandError);
        return;
      }
      console.error(`\n❌ 导入失败: ${commandError.message}`);
      process.exitCode = 1;
    }
    return;
  }

  // search 命令
  if (command === 'search') {
    const jsonRequested = isJsonOutputRequested(args);
    let searchArgs;
    try {
      searchArgs = parseSearchArgs(args);
    } catch (error) {
      const commandError = new CommandError('CLI_USAGE_ERROR', getErrorMessage(error));
      if (jsonRequested) {
        writeCommandJsonFailure('search', commandError);
        return;
      }
      console.error(`❌ ${commandError.message}`);
      console.error('   用法: alskai-notebank search "<文章链接、合集链接、公众号名或专栏URL>" [--source sogou|mirror|album] [--limit N] [--account <name>] [--json]');
      process.exitCode = 1;
      return;
    }

    try {
      const outcome = await searchCommand(searchArgs);
      if (searchArgs.json) {
        if (outcome.error) {
          // 部分失败：已解析条目随 result 保留（沿用 import 的 partial 信封先例）
          writeJsonOutput({
            ok: false,
            command: 'search',
            status: 'partial',
            result: outcome.result,
            error: {
              code: outcome.error.code,
              message: outcome.error.message,
            },
          });
          process.exitCode = 1;
        } else {
          writeJsonOutput({
            ok: true,
            command: 'search',
            status: 'completed',
            result: outcome.result,
          });
        }
      } else {
        for (const item of outcome.result.items) {
          const date = item.pubDate ? ` (${item.pubDate})` : '';
          console.log(`- ${item.title}${date}`);
          console.log(`  ${item.sourceUrl ?? '未能还原直链'}`);
        }
        if (outcome.result.source === 'album' && outcome.result.items.length > 0) {
          // 提示走 stderr：把列表重定向进文件时，文件里只有标题和链接
          console.error(`\n共 ${outcome.result.items.length} 篇。要批量保存：把这份列表存成文件（命令后加 > 作者.md），删掉不要的行，再运行 alskai-notebank import 作者.md`);
        }
        if (outcome.error) {
          console.error(`❌ ${outcome.error.message}`);
          process.exitCode = 1;
        }
      }
    } catch (error) {
      const commandError = error instanceof CommandError
        ? error
        : new CommandError('SEARCH_UNAVAILABLE', getErrorMessage(error));
      if (searchArgs.json) {
        writeCommandJsonFailure('search', commandError);
        return;
      }
      console.error(`❌ ${commandError.message}`);
      process.exitCode = 1;
    }
    return;
  }

  // import-rss 命令
  if (command === 'import-rss') {
    const jsonRequested = isJsonOutputRequested(args);
    let importRssArgs;
    try {
      importRssArgs = parseImportRssArgs(args);
    } catch (error) {
      const commandError = new CommandError('CLI_USAGE_ERROR', getErrorMessage(error));
      if (jsonRequested) {
        writeCommandJsonFailure('import-rss', commandError);
        return;
      }
      console.error(`❌ ${commandError.message}`);
      console.error('   用法: alskai-notebank import-rss <feed-url> [--limit N] [--json]');
      process.exitCode = 1;
      return;
    }

    try {
      const result = await importRssCommand(importRssArgs);
      if (importRssArgs.json) {
        writeJsonOutput({
          ok: true,
          command: 'import-rss',
          status: 'completed',
          result,
        });
      } else {
        for (const item of result.items) {
          const date = item.pubDate ? ` (${item.pubDate})` : '';
          const tag = item.resolvable ? '' : '（不可归档）';
          console.log(`- ${item.title}${date}${tag}`);
          console.log(`  ${item.link}`);
        }
        if (result.note) {
          console.log(`ℹ️ ${result.note}`);
        }
      }
    } catch (error) {
      const commandError = error instanceof CommandError
        ? error
        : new CommandError('FEED_UNAVAILABLE', getErrorMessage(error));
      if (importRssArgs.json) {
        writeCommandJsonFailure('import-rss', commandError);
        return;
      }
      console.error(`❌ ${commandError.message}`);
      process.exitCode = 1;
    }
    return;
  }

  // 未知命令
  console.error(`❌ 未知命令: ${command}`);
  console.error('   使用 alskai-notebank --help 查看帮助');
  process.exit(1);
}

function writeCommandJsonFailure(command: string, error: CommandError): void {
  console.error(`❌ ${error.message}`);
  writeJsonOutput({
    ok: false,
    command,
    status: 'failed',
    error: {
      code: error.code,
      message: error.message,
    },
  });
  process.exitCode = 1;
}

main();
