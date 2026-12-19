import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { buildNewCommands, buildResumeCommands, posixQuote, psQuote } from '../src/server/launch/commands.js';
import { tempDir } from './helpers.js';

const exec = promisify(execFile);
const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await fs.rm(d, { recursive: true, force: true });
});

describe('command generation', () => {
  it('quotes PowerShell values without allowing embedded commands', () => {
    expect(psQuote("it's")).toBe("'it''s'");
    expect(psQuote('a; Write-Output PWNED')).toBe("'a; Write-Output PWNED'");
    expect(psQuote('$(whoami) `n')).toBe("'$(whoami) `n'");
  });

  it('quotes POSIX values without closing the single-quoted string', () => {
    expect(posixQuote("it's")).toBe("'it'\\''s'");
    expect(posixQuote('a; rm -rf /')).toBe("'a; rm -rf /'");
    expect(posixQuote('$(whoami)')).toBe("'$(whoami)'");
  });

  it('builds resume and new-session commands around cd and explicit arguments', () => {
    const resume = buildResumeCommands('D:\\work space\\项目', 'C:\\Tools\\claude.cmd', 'abc-123');
    expect(resume.powershell).toContain("Set-Location -LiteralPath 'D:\\work space\\项目'");
    expect(resume.powershell).toContain("& 'C:\\Tools\\claude.cmd' '--resume' 'abc-123'");
    expect(resume.posix).toContain("cd -- 'D:/work space/项目' && 'C:/Tools/claude.cmd' '--resume' 'abc-123'");

    const fresh = buildNewCommands('/tmp/a b', '/usr/local/bin/claude', 'new-id', "don't; echo bad");
    expect(fresh.powershell).toContain("'--session-id' 'new-id' '--' 'don''t; echo bad'");
    expect(fresh.posix).toContain("'--session-id' 'new-id' '--' 'don'\\''t; echo bad'");
  });

  it('does not run an injected PowerShell command when locating a hostile directory', async () => {
    if (process.platform !== 'win32') return;
    const base = await tempDir('cmd');
    dirs.push(base);
    const hostile = path.join(base, `a b; Write-Output PWNED 'quoted' 中文`);
    await fs.mkdir(hostile);
    const command = buildResumeCommands(hostile, 'C:\\fake\\claude.exe', 'id-1').powershell;
    const setLocation = command.slice(0, command.indexOf('; &'));
    expect(setLocation).toContain('Set-Location');
    const { stdout } = await exec('powershell.exe', [
      '-NoProfile',
      '-Command',
      `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; ${setLocation}; [Console]::Out.Write((Get-Location).Path)`,
    ]);
    expect(stdout.trim().toLowerCase()).toBe(hostile.toLowerCase());
    expect(stdout).not.toContain('PWNED\n');
  });
});
