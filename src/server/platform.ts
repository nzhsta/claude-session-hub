import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execa } from 'execa';
import { psQuote } from './launch/commands.js';
import { resolveExecutable } from './settings.js';

export async function pickFolder(): Promise<string | null> {
  if (process.platform === 'win32') {
    const script = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$owner = New-Object System.Windows.Forms.Form
$owner.TopMost = $true
$owner.WindowState = [System.Windows.Forms.FormWindowState]::Minimized
$owner.ShowInTaskbar = $false
$dialog = New-Object System.Windows.Forms.FolderBrowserDialog
$dialog.Description = '选择要在其中新建 Claude Code 会话的文件夹'
$dialog.ShowNewFolderButton = $true
if ($dialog.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) {
  [Console]::Out.Write($dialog.SelectedPath)
}
$owner.Dispose()
`;
    const result = await execa('powershell.exe', ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-Command', script], {
      timeout: 15 * 60 * 1000,
      reject: false,
      windowsHide: true,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    if (result.timedOut) return null;
    if (result.exitCode !== 0) throw new Error((result.stderr || '无法打开文件夹选择窗口').slice(0, 300));
    const picked = result.stdout.trim();
    return picked || null;
  }
  if (process.platform === 'darwin') {
    const result = await execa(
      'osascript',
      ['-e', 'POSIX path of (choose folder with prompt "选择项目文件夹")'],
      { timeout: 15 * 60 * 1000, reject: false },
    );
    if (result.exitCode !== 0) return null;
    return result.stdout.trim() || null;
  }
  for (const [bin, args] of [
    ['zenity', ['--file-selection', '--directory', '--title=选择项目文件夹']],
    ['kdialog', ['--getexistingdirectory']],
  ] as [string, string[]][]) {
    if (!resolveExecutable(bin)) continue;
    const result = await execa(bin, args, { timeout: 15 * 60 * 1000, reject: false });
    if (result.exitCode === 0) return result.stdout.trim() || null;
    return null;
  }
  throw new Error('当前系统没有可用的文件夹选择器，请直接输入路径。');
}

function waitForSpawn(child: ReturnType<typeof spawn>): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(), 1500);
    child.once('spawn', () => {
      clearTimeout(timer);
      resolve();
    });
    child.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

/** Write the PowerShell script a terminal will run, with UTF-8 BOM for Windows PowerShell 5.1. */
export async function writeLaunchScript(commandPs: string, title: string, dir: string): Promise<string> {
  await fs.mkdir(dir, { recursive: true });
  const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const script = path.join(dir, `launch-${id}.ps1`);
  const content = `\uFEFF$ErrorActionPreference = 'Continue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
try { $Host.UI.RawUI.WindowTitle = ${psQuote(title.slice(0, 80))} } catch {}
${commandPs}
`;
  await fs.writeFile(script, content, 'utf8');
  return script;
}

/**
 * Open a new terminal window running a generated PowerShell script. Arguments are
 * never concatenated into a shell command line here; the script itself holds the
 * already-quoted launch line.
 */
export async function openTerminal(commandPs: string, title: string, dataDir: string): Promise<{ via: 'wt' | 'powershell' }> {
  if (process.platform !== 'win32') throw new Error('自动打开终端目前仅支持 Windows，请复制命令后粘贴到终端。');
  const script = await writeLaunchScript(commandPs, title, path.join(dataDir, 'launches'));
  const psArgs = ['-NoProfile', '-NoExit', '-ExecutionPolicy', 'Bypass', '-File', script];
  const wt = resolveExecutable('wt.exe');
  if (wt) {
    try {
      const child = spawn(wt, ['-w', '0', 'nt', '--title', title.slice(0, 80), 'powershell.exe', ...psArgs], {
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
      });
      await waitForSpawn(child);
      child.unref();
      return { via: 'wt' };
    } catch {
      // Windows Terminal is optional; fall through to a plain PowerShell window.
    }
  }
  // Launching powershell.exe directly with DETACHED_PROCESS exits without running the
  // script on some Windows setups. Start-Process (ShellExecute) reliably opens a new
  // console window. The path travels through an environment variable, never through
  // command-string interpolation.
  const launcher =
    `Start-Process -FilePath 'powershell.exe' -ArgumentList ` +
    `('-NoProfile -NoExit -ExecutionPolicy Bypass -File "' + $env:HUB_LAUNCH_SCRIPT + '"')`;
  const result = await execa('powershell.exe', ['-NoProfile', '-Command', launcher], {
    env: { ...process.env, HUB_LAUNCH_SCRIPT: script },
    reject: false,
    windowsHide: true,
    timeout: 15_000,
  });
  if (result.exitCode !== 0) {
    throw new Error((result.stderr || 'PowerShell 无法打开新窗口').slice(0, 300));
  }
  return { via: 'powershell' };
}
