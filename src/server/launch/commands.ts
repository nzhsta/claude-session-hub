import type { CommandSet } from '../../shared/types.js';

export function psQuote(value: string) {
  return `'${value.replace(/\u0000/g, '').replace(/'/g, "''")}'`;
}

export function posixQuote(value: string) {
  return `'${value.replace(/\u0000/g, '').replace(/'/g, `'\\''`)}'`;
}

function posixPath(value: string) {
  return process.platform === 'win32' ? value.replace(/\\/g, '/') : value;
}

function build(dir: string, executable: string, args: string[]): CommandSet {
  const psArgs = args.map(psQuote).join(' ');
  const posixArgs = args.map(posixQuote).join(' ');
  return {
    powershell: `Set-Location -LiteralPath ${psQuote(dir)}; & ${psQuote(executable)}${psArgs ? ` ${psArgs}` : ''}`,
    posix: `cd -- ${posixQuote(posixPath(dir))} && ${posixQuote(posixPath(executable))}${posixArgs ? ` ${posixArgs}` : ''}`,
    executable,
  };
}

export function buildResumeCommands(dir: string, executable: string, sessionId: string): CommandSet {
  return build(dir, executable, ['--resume', sessionId]);
}

export function buildNewCommands(dir: string, executable: string, sessionId: string, prompt?: string): CommandSet {
  const args = ['--session-id', sessionId];
  if (prompt && prompt.trim()) args.push('--', prompt.trim());
  return build(dir, executable, args);
}
