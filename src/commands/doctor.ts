import * as fs from 'fs-extra';
import * as path from 'path';
import { constants } from 'fs';
import { spawnSync } from 'child_process';
import { readConfig } from '../lib/config';
import { CommandErrorCode, getErrorMessage } from '../lib/command-error';
import { chromeCandidatesFor, inspectPlatform, resolveHomeDir } from '../lib/environment';
import { getPackageRoot, getPackageVersion } from '../lib/package-info';
import {
  getAgentSkillTarget,
  getClaudeCommandTarget,
  matchesBundledClaudeCommand,
  matchesBundledSkill,
} from '../lib/agent-integration';
import { inferVaultRoot, inspectPackIntegrity } from '../lib/pack-integrity';

export type DoctorStatus = 'passed' | 'warning' | 'failed';

export interface DoctorCheck {
  id: string;
  status: DoctorStatus;
  message: string;
  errorCode?: CommandErrorCode;
}

export interface DoctorResult {
  version: string;
  status: DoctorStatus;
  checks: DoctorCheck[];
  error?: {
    code: CommandErrorCode;
    message: string;
  };
}

export async function doctorCommand(): Promise<DoctorResult> {
  const version = await getPackageVersion();
  const checks: DoctorCheck[] = [];
  checks.push(checkPlatform());
  checks.push(checkNode());
  checks.push(checkNpm());
  checks.push(await checkChrome());
  checks.push({
    id: 'cli',
    status: 'passed',
    message: `CLI ${version}`,
  });
  const installRoot = process.env.WECHAT_NOTEBANK_INSTALL_ROOT || getPackageRoot();
  checks.push(await checkInstallIntegrity(installRoot, version));

  const homePath = resolveHomeDir();
  checks.push(await checkSkill(homePath, 'codex', version));
  checks.push(await checkSkill(homePath, 'claude', version));
  checks.push(await checkClaudeCommand(homePath));
  checks.push(...await checkConfigAndArchive());

  const status = summarizeChecks(checks);
  const failed = checks.find((check) => check.status === 'failed');
  return {
    version,
    status,
    checks,
    ...(failed ? {
      error: {
        code: failed.errorCode || 'CONFIG_INVALID',
        message: failed.message,
      },
    } : {}),
  };
}

async function checkClaudeCommand(homePath: string): Promise<DoctorCheck> {
  const installedPath = getClaudeCommandTarget(homePath);
  if (!(await fs.pathExists(installedPath))) {
    return {
      id: 'command:claude',
      status: 'warning',
      message: 'Claude Code 斜杠命令尚未安装',
    };
  }

  let matches = false;
  try {
    matches = await matchesBundledClaudeCommand(installedPath, getPackageRoot());
  } catch {
    // A present but unreadable integration is inconsistent, not a doctor crash.
  }
  return matches
    ? {
      id: 'command:claude',
      status: 'passed',
      message: 'Claude Code 斜杠命令已安装',
    }
    : {
      id: 'command:claude',
      status: 'warning',
      message: 'Claude Code 斜杠命令与当前 CLI 版本不一致',
    };
}

function reinstallGuidance(detail: string): string {
  return (
    `安装不完整：${detail}。请先清理当前损坏的安装，再按 README「安装或更新」的` +
    '标准安装序列重新安装固定 Release' +
    '（npm install -g --prefix "$HOME/.local" <固定 Release tgz> --force），' +
    '完成后重新运行 doctor --json 复检'
  );
}

async function checkInstallIntegrity(
  installRoot: string,
  cliVersion: string
): Promise<DoctorCheck> {
  let packageJson: { bin?: Record<string, string>; version?: string };
  try {
    packageJson = await fs.readJson(path.join(installRoot, 'package.json'));
  } catch {
    return {
      id: 'install',
      status: 'failed',
      message: reinstallGuidance(
        `安装目录缺少可读的 package.json：${path.join(installRoot, 'package.json')}`
      ),
    };
  }
  if (!packageJson.version) {
    return {
      id: 'install',
      status: 'failed',
      message: reinstallGuidance(
        `安装目录 ${installRoot} 的 package.json 缺少 version 字段`
      ),
    };
  }
  if (packageJson.version !== cliVersion) {
    return {
      id: 'install',
      status: 'failed',
      message: reinstallGuidance(
        `安装版本 ${packageJson.version} 与 CLI 版本 ${cliVersion} 不一致`
      ),
    };
  }
  for (const binName of Object.keys(packageJson.bin || {})) {
    const binPath = packageJson.bin![binName];
    const entryPath = path.join(installRoot, binPath);
    if (!(await fs.pathExists(entryPath))) {
      return {
        id: 'install',
        status: 'failed',
        message: reinstallGuidance(`缺少可执行入口 ${entryPath}（bin ${binName}）`),
      };
    }
  }
  return {
    id: 'install',
    status: 'passed',
    message: `安装完整 ${cliVersion}`,
  };
}

function checkPlatform(): DoctorCheck {
  const platform = inspectPlatform();
  if (!platform.runtimeSupported) {
    return {
      id: 'platform',
      status: 'failed',
      message: `暂不支持的平台 ${platform.platform}/${platform.arch}（核心命令支持 Windows / macOS / Linux）`,
      errorCode: 'ENV_UNSUPPORTED',
    };
  }
  return {
    id: 'platform',
    status: 'passed',
    message: platform.setupSupported
      ? `${platform.platform}/${platform.arch}`
      : `${platform.platform}/${platform.arch}（核心命令可用；Agent 集成 setup 仅支持 macOS Apple Silicon）`,
  };
}

function checkNode(): DoctorCheck {
  const version = process.versions.node;
  const [major, minor] = version.split('.').map(Number);
  return major > 22 || (major === 22 && minor >= 12) // 与 package.json 的 engines.node 一致
    ? { id: 'node', status: 'passed', message: `Node.js ${version}` }
    : {
      id: 'node',
      status: 'failed',
      message: `需要 Node.js 22.12+，当前为 ${version}`,
      errorCode: 'NODE_VERSION_UNSUPPORTED',
    };
}

function checkNpm(): DoctorCheck {
  // Windows 上的 npm 是 npm.cmd，不经过 shell 会找不到
  const result = spawnSync('npm --version', { encoding: 'utf8', shell: true });
  if (result.status === 0) {
    return {
      id: 'npm',
      status: 'passed',
      message: `npm ${result.stdout.trim()}`,
    };
  }
  return {
    id: 'npm',
    status: 'failed',
    message: '未找到可用的 npm，请安装 Node.js 22.12+（包含 npm）',
    errorCode: 'NPM_NOT_FOUND',
  };
}

async function checkChrome(): Promise<DoctorCheck> {
  const configured = process.env.WECHAT_NOTEBANK_CHROME_PATH;
  const candidates = configured
    ? [configured]
    : chromeCandidatesFor();
  for (const candidate of candidates) {
    try {
      const stat = await fs.stat(candidate);
      if (!stat.isFile()) {
        continue;
      }
      await fs.access(candidate, constants.X_OK);
      return { id: 'chrome', status: 'passed', message: candidate };
    } catch {
      // Try the next supported Chrome location.
    }
  }
  return {
    id: 'chrome',
    status: 'failed',
    message: '未找到可执行的 Google Chrome；安装 Chrome，或用 WECHAT_NOTEBANK_CHROME_PATH 指定路径',
    errorCode: 'CHROME_NOT_FOUND',
  };
}

async function checkSkill(
  homePath: string,
  agent: 'codex' | 'claude',
  version: string
): Promise<DoctorCheck> {
  const skillPath = getAgentSkillTarget(homePath, agent);
  if (!(await fs.pathExists(path.join(skillPath, 'SKILL.md')))) {
    return {
      id: `skill:${agent}`,
      status: 'warning',
      message: `${agent} skill 尚未安装`,
    };
  }

  try {
    const receipt = await fs.readJson(
      path.join(skillPath, '.alskai-notebank-install.json')
    ) as { version?: string };
    if (
      receipt.version === version &&
      await matchesBundledSkill(skillPath, getPackageRoot(), version)
    ) {
      return {
        id: `skill:${agent}`,
        status: 'passed',
        message: `${agent} skill ${version}`,
      };
    }
    return {
      id: `skill:${agent}`,
      status: 'warning',
      message: receipt.version === version
        ? `${agent} skill 文件不完整或与 CLI ${version} 不一致`
        : `${agent} skill 版本 ${receipt.version || '未知'}，CLI 版本 ${version}`,
    };
  } catch {
    return {
      id: `skill:${agent}`,
      status: 'warning',
      message: `${agent} skill 缺少版本信息，请重新运行 setup`,
    };
  }
}

async function checkConfigAndArchive(): Promise<DoctorCheck[]> {
  try {
    const config = await readConfig();
    if (!config) {
      return [
        { id: 'config', status: 'warning', message: '尚未配置知识库' },
        { id: 'archive', status: 'warning', message: '未检查归档目录' },
      ];
    }

    const archivePath = expandHome(config.archivePath);
    const checks: DoctorCheck[] = [
      { id: 'config', status: 'passed', message: '配置有效' },
    ];
    try {
      const stat = await fs.stat(archivePath);
      if (!stat.isDirectory()) {
        throw new Error('归档路径不是目录');
      }
      await fs.access(archivePath, constants.W_OK);
      checks.push({ id: 'archive', status: 'passed', message: archivePath });
      try {
        checks.push(...await inspectPackIntegrity(inferVaultRoot(archivePath)));
      } catch (error) {
        checks.push({
          id: 'integrity',
          status: 'warning',
          message: `无法完成加工包完整性扫描: ${getErrorMessage(error)}`,
        });
      }
    } catch {
      checks.push({
        id: 'archive',
        status: 'failed',
        message: `归档目录不存在或不可写: ${archivePath}`,
        errorCode: 'CONFIG_INVALID',
      });
    }
    return checks;
  } catch (error) {
    return [
      {
        id: 'config',
        status: 'failed',
        message: getErrorMessage(error),
        errorCode: 'CONFIG_INVALID',
      },
      { id: 'archive', status: 'warning', message: '配置无效，未检查归档目录' },
    ];
  }
}

function expandHome(value: string): string {
  if (value === '~') {
    return resolveHomeDir();
  }
  if (/^~[\\/]/.test(value)) {
    return path.join(resolveHomeDir(), value.slice(2));
  }
  return value;
}

function summarizeChecks(checks: DoctorCheck[]): DoctorStatus {
  if (checks.some((check) => check.status === 'failed')) {
    return 'failed';
  }
  if (checks.some((check) => check.status === 'warning')) {
    return 'warning';
  }
  return 'passed';
}
