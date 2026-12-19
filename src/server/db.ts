import { createRequire } from 'node:module';
import type { DatabaseSync as DatabaseSyncType } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

// Loaded through require so older Vite/Vitest versions don't mistake node:sqlite for a package.
const requireBuiltin = createRequire(import.meta.url);
const { DatabaseSync } = requireBuiltin('node:sqlite') as { DatabaseSync: typeof DatabaseSyncType };

export class Db {
  readonly sql: DatabaseSyncType;

  constructor(dataDir: string) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.sql = new DatabaseSync(path.join(dataDir, 'hub.db'));
    this.sql.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 3000;');
    this.migrate();
  }

  private migrate() {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS source_files (
        path TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT 'claude',
        project_dir TEXT NOT NULL DEFAULT '',
        size_bytes INTEGER NOT NULL DEFAULT 0,
        mtime_ms INTEGER NOT NULL DEFAULT 0,
        offset INTEGER NOT NULL DEFAULT 0,
        head_hash TEXT NOT NULL DEFAULT '',
        state_json TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL DEFAULT 0,
        message_count INTEGER NOT NULL DEFAULT 0,
        user_message_count INTEGER NOT NULL DEFAULT 0,
        tool_call_count INTEGER NOT NULL DEFAULT 0,
        native_title TEXT,
        first_prompt TEXT,
        revision TEXT NOT NULL DEFAULT '',
        parse_status TEXT NOT NULL DEFAULT 'ok',
        parse_error TEXT,
        missing INTEGER NOT NULL DEFAULT 0,
        parser_version INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS source_session ON source_files(session_id);
      CREATE TABLE IF NOT EXISTS session_index (
        session_id TEXT PRIMARY KEY,
        source TEXT NOT NULL DEFAULT 'claude',
        project_dir TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL DEFAULT 0,
        message_count INTEGER NOT NULL DEFAULT 0,
        user_message_count INTEGER NOT NULL DEFAULT 0,
        tool_call_count INTEGER NOT NULL DEFAULT 0,
        size_bytes INTEGER NOT NULL DEFAULT 0,
        native_title TEXT,
        first_prompt TEXT,
        revision TEXT NOT NULL DEFAULT '',
        parse_status TEXT NOT NULL DEFAULT 'ok',
        parse_error TEXT,
        health TEXT NOT NULL DEFAULT 'ok',
        health_checked_at INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS user_data (
        session_id TEXT PRIMARY KEY,
        title TEXT,
        title_is_manual INTEGER NOT NULL DEFAULT 0,
        summary TEXT,
        summary_is_manual INTEGER NOT NULL DEFAULT 0,
        manual_tags TEXT NOT NULL DEFAULT '[]',
        archived INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS ai_cache (
        session_id TEXT PRIMARY KEY,
        title TEXT,
        title_revision TEXT NOT NULL DEFAULT '',
        title_generated_at INTEGER,
        summary TEXT,
        summary_revision TEXT NOT NULL DEFAULT '',
        tags TEXT NOT NULL DEFAULT '[]',
        outcome TEXT,
        summary_generated_at INTEGER,
        model TEXT,
        error TEXT
      );
      CREATE TABLE IF NOT EXISTS trash (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        title TEXT NOT NULL,
        project_dir TEXT NOT NULL,
        trash_dir TEXT NOT NULL,
        items_json TEXT NOT NULL,
        size_bytes INTEGER NOT NULL DEFAULT 0,
        deleted_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS launches (
        session_id TEXT PRIMARY KEY,
        prompt TEXT,
        tags TEXT NOT NULL DEFAULT '[]',
        project_dir TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
    `);
    const columns = this.sql.prepare('PRAGMA table_info(source_files)').all() as unknown as { name: string }[];
    if (!columns.some((c) => c.name === 'parser_version')) {
      this.sql.exec('ALTER TABLE source_files ADD COLUMN parser_version INTEGER NOT NULL DEFAULT 0');
    }
  }

  getSetting<T>(key: string, fallback: T): T {
    const row = this.sql.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
    if (!row) return fallback;
    try {
      return JSON.parse(row.value) as T;
    } catch {
      return fallback;
    }
  }

  setSetting(key: string, value: unknown) {
    this.sql
      .prepare('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, JSON.stringify(value));
  }

  close() {
    this.sql.close();
  }
}

export function nowMs() {
  return Date.now();
}

export function parseJson<T>(text: string | null | undefined, fallback: T): T {
  if (!text) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}
