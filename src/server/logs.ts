import fs from 'node:fs';
import path from 'node:path';
import type { LogEntry } from '../shared/types.js';

type Level = 'info' | 'warn' | 'error';

export class Logger {
  private entries: LogEntry[] = [];
  private file: string;
  private writing = false;

  constructor(dataDir: string) {
    const dir = path.join(dataDir, 'logs');
    fs.mkdirSync(dir, { recursive: true });
    this.file = path.join(dir, 'app.log');
    try {
      const text = fs.readFileSync(this.file, 'utf8');
      for (const line of text.split('\n').slice(-300)) {
        if (!line.trim()) continue;
        try {
          this.entries.push(JSON.parse(line) as LogEntry);
        } catch {
          // Ignore a torn last line.
        }
      }
      if (this.entries.length > 300) this.entries = this.entries.slice(-300);
    } catch {
      // First run.
    }
  }

  write = (level: Level, category: string, message: string) => {
    const entry: LogEntry = { at: new Date().toISOString(), level, category, message: message.slice(0, 1000) };
    this.entries.push(entry);
    if (this.entries.length > 300) this.entries = this.entries.slice(-300);
    const line = JSON.stringify(entry) + '\n';
    try {
      try {
        if (fs.statSync(this.file).size > 2 * 1024 * 1024) {
          if (fs.existsSync(`${this.file}.2`)) fs.rmSync(`${this.file}.2`);
          if (fs.existsSync(`${this.file}.1`)) fs.renameSync(`${this.file}.1`, `${this.file}.2`);
          fs.renameSync(this.file, `${this.file}.1`);
        }
      } catch {
        // No file yet.
      }
      fs.appendFile(this.file, line, () => {});
    } catch {
      // Logging must never break an operation.
    }
    if (level === 'error') console.error(`[${category}] ${message}`);
    void this.writing;
  };

  info = (category: string, message: string) => this.write('info', category, message);
  warn = (category: string, message: string) => this.write('warn', category, message);
  error = (category: string, message: string) => this.write('error', category, message);

  list(limit = 150): LogEntry[] {
    const max = Math.max(1, Math.min(300, limit));
    return this.entries.slice(-max).reverse();
  }
}
