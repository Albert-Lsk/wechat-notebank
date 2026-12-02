import { execFileSync } from 'child_process';
import { CommandError } from './command-error';

// ponytail: 只支持 macOS / Windows；Linux 有人要时再接 wl-paste / xclip
export function readClipboardText(): string {
  try {
    if (process.platform === 'darwin') {
      return execFileSync('pbpaste', { encoding: 'utf8' });
    }
    if (process.platform === 'win32') {
      return execFileSync('powershell', ['-NoProfile', '-Command', 'Get-Clipboard'], { encoding: 'utf8' });
    }
  } catch (error) {
    throw new CommandError('CLI_USAGE_ERROR', `读取剪贴板失败: ${(error as Error).message}`);
  }
  throw new CommandError('ENV_UNSUPPORTED', '当前系统不支持读取剪贴板，请直接传入链接或文件');
}
