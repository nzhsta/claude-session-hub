import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { saveConfig } from '../src/server/settings.js';
import { assistantRecord, createWorkspace, userRecord, writeFixture } from './helpers.js';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

async function workspace() {
  const w = await createWorkspace('scan');
  cleanups.push(w.cleanup);
  await w.projectDir;
  return w;
}

describe('scanner', () => {
  it('discovers sessions, ignores subagent files, and reacts to append and directory loss', async () => {
    const w = await workspace();
    const t = 1_760_000_000_000;
    const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const fixture = await writeFixture(w.scanRoot, w.projectDir, id, [
      userRecord('修复登录问题', 'u1', t),
      assistantRecord('m1', [{ type: 'text', text: '好的' }], t + 10, 'a1'),
    ]);
    // A subagent transcript lives below the session's companion directory and must not be listed.
    await fs.mkdir(path.join(fixture.dir, id, 'subagents'), { recursive: true });
    await fs.writeFile(
      path.join(fixture.dir, id, 'subagents', 'agent-1.jsonl'),
      JSON.stringify(userRecord('subagent task', 's1', t)) + '\n',
    );

    await w.scanner.run();
    expect(w.read.list({}).items.map((i) => i.id)).toEqual([id]);
    let item = w.read.getItem(id)!;
    expect(item.messageCount).toBe(2);
    expect(item.status).toBe('recoverable');
    expect(item.title).toBe('修复登录问题');
    const before = w.db.sql.prepare('SELECT offset, state_json FROM source_files WHERE path = ?').get(fixture.filePath) as {
      offset: number;
      state_json: string;
    };

    // Unchanged file: no reparse, checkpoint stays byte-identical.
    await w.scanner.run();
    const afterIdle = w.db.sql.prepare('SELECT offset, state_json FROM source_files WHERE path = ?').get(fixture.filePath) as {
      offset: number;
      state_json: string;
    };
    expect(afterIdle.state_json).toBe(before.state_json);

    // Append a new turn: only the new bytes are parsed.
    const appended =
      [userRecord('再检查一下注册', 'u2', t + 100), assistantRecord('m2', [{ type: 'text', text: '已检查' }], t + 101, 'a2')]
        .map((r) => JSON.stringify({ ...r, cwd: w.projectDir }))
        .join('\n') + '\n';
    await fs.appendFile(fixture.filePath, appended);
    await w.scanner.run();
    item = w.read.getItem(id)!;
    expect(item.messageCount).toBe(4);
    const after = w.db.sql.prepare('SELECT offset FROM source_files WHERE path = ?').get(fixture.filePath) as { offset: number };
    expect(after.offset).toBe(before.offset + Buffer.byteLength(appended));

    // Directory vanishes, then comes back.
    await fs.rename(w.projectDir, `${w.projectDir}-moved`);
    await w.scanner.run();
    expect(w.read.getItem(id)!.health).toBe('orphan');
    expect(w.read.getItem(id)!.status).toBe('issue');
    await fs.rename(`${w.projectDir}-moved`, w.projectDir);
    await w.scanner.run();
    expect(w.read.getItem(id)!.health).toBe('ok');
    expect(w.read.getItem(id)!.status).toBe('recoverable');

    // Transcript removed outside the app disappears from the index.
    await fs.rm(fixture.filePath);
    await w.scanner.run();
    expect(w.read.getItem(id)).toBeNull();
  });

  it('merges duplicate files for the same session ID and keeps one item', async () => {
    const w = await workspace();
    const t = 1_760_000_000_000;
    const id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const a = await writeFixture(w.scanRoot, w.projectDir, id, [
      userRecord('任务', 'u1', t),
      assistantRecord('m1', [{ type: 'text', text: '完成' }], t + 2, 'a1'),
    ]);
    const root2 = path.join(w.base, 'second', 'projects');
    await fs.mkdir(root2, { recursive: true });
    await writeFixture(root2, w.projectDir, id, [
      userRecord('任务', 'u1', t),
      assistantRecord('m1', [{ type: 'text', text: '完成' }], t + 2, 'a1'),
      userRecord('补充', 'u2', t + 10),
      assistantRecord('m2', [{ type: 'text', text: '继续' }], t + 12, 'a2'),
    ]);
    saveConfig(w.db, { scanRoots: [w.scanRoot, root2] });
    await w.scanner.run();
    const items = w.read.list({}).items;
    expect(items).toHaveLength(1);
    expect(items[0].messageCount).toBe(4);
    const rows = w.db.sql.prepare('SELECT path FROM source_files WHERE session_id = ?').all(id);
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => (r as { path: string }).path)).toContain(a.filePath);
  });

  it('marks damaged files as issues without blocking the list', async () => {
    const w = await workspace();
    const t = 1_760_000_000_000;
    const id = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    await writeFixture(
      w.scanRoot,
      w.projectDir,
      id,
      [userRecord('还能读出的问题', 'u1', t)],
      { rawSuffix: '{"broken":\n' },
    );
    await w.scanner.run();
    const item = w.read.getItem(id)!;
    expect(item.messageCount).toBe(1);
    expect(item.status).toBe('issue');
    expect(item.health).toBe('abnormal');
    expect(item.parseError).toContain('无法解析');
    expect(w.read.list({}).items).toHaveLength(1);
  });
});
