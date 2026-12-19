import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseFile, toParsedSource, readConversation, buildSummaryMaterial } from '../src/server/sessions/transcript.js';
import { assistantRecord, tempDir, userBlocks, userRecord } from './helpers.js';

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await fs.rm(d, { recursive: true, force: true });
});

async function setup(content: string) {
  const dir = await tempDir('transcript');
  dirs.push(dir);
  const file = path.join(dir, '11111111-1111-4111-8111-111111111111.jsonl');
  await fs.writeFile(file, content, 'utf8');
  return { dir, file };
}

describe('transcript parser', () => {
  it('extracts metadata and logical messages, ignoring tool results, meta and commands', async () => {
    const t = 1_760_000_000_000;
    const lines = [
      { type: 'mode', mode: 'normal', sessionId: 's' },
      { type: 'permission-mode', permissionMode: 'default' },
      userRecord('请修复支付回调超时', 'u1', t, { cwd: 'D:\\demo\\project' }),
      userRecord('ignored meta', 'u-meta', t + 100, { isMeta: true }),
      userRecord('<command-name>/model</command-name>', 'u-cmd', t + 200),
      userRecord('sidechain', 'u-side', t + 300, { isSidechain: true }),
      userBlocks([{ type: 'tool_result', tool_use_id: 'tool1', content: 'big output' }], 'u-tool', t + 400),
      assistantRecord(
        'msg-a1',
        [
          { type: 'text', text: '我先定位回调处理。' },
          { type: 'tool_use', id: 'tool1', name: 'Read', input: {} },
        ],
        t + 500,
        'a1',
      ),
      // Same logical assistant message recorded again for another content block.
      assistantRecord('msg-a1', [{ type: 'tool_use', id: 'tool1', name: 'Read', input: {} }], t + 600, 'a2'),
      { type: 'ai-title', aiTitle: '修复支付回调超时', sessionId: 's' },
      userRecord('   ', 'u-empty', t + 700),
    ];
    const { file } = await setup(lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
    const stat = await fs.stat(file);
    const parsed = await parseFile(file, 'claude', undefined, { size: stat.size, mtimeMs: stat.mtimeMs });
    expect(parsed.sessionId).toBe('11111111-1111-4111-8111-111111111111');
    expect(parsed.projectDir).toBe('D:\\demo\\project');
    expect(parsed.userMessageCount).toBe(1);
    expect(parsed.parseStatus).toBe('ok');
    expect(parsed.nativeTitle).toBe('修复支付回调超时');
    expect(parsed.messageCount).toBe(2);
    expect(parsed.toolCallCount).toBe(1);
    expect(parsed.firstPrompt).toBe('请修复支付回调超时');
    expect(parsed.createdAt).toBe(t);
    expect(parsed.offset).toBe(stat.size);
  });

  it('ignores an unterminated tail but flags genuinely broken lines', async () => {
    const t = 1_760_000_000_000;
    const fullSecond = JSON.stringify(userRecord('继续', 'u2', t + 1000));
    const partial = fullSecond.slice(0, 25);
    const { file } = await setup(JSON.stringify(userRecord('开始', 'u1', t)) + '\n' + partial);
    let stat = await fs.stat(file);
    let parsed = await parseFile(file, 'claude', undefined, { size: stat.size, mtimeMs: stat.mtimeMs });
    expect(parsed.parseStatus).toBe('ok');
    expect(parsed.userMessageCount).toBe(1);
    expect(parsed.offset).toBeLessThan(stat.size);

    await fs.appendFile(file, fullSecond.slice(25) + '\n');
    stat = await fs.stat(file);
    const prev = toParsedSource(file, parsed);
    parsed = await parseFile(file, 'claude', prev, { size: stat.size, mtimeMs: stat.mtimeMs });
    expect(parsed.parseStatus).toBe('ok');
    expect(parsed.userMessageCount).toBe(2);

    await fs.appendFile(file, '{not json}\n');
    stat = await fs.stat(file);
    parsed = await parseFile(file, 'claude', toParsedSource(file, parsed), { size: stat.size, mtimeMs: stat.mtimeMs });
    expect(parsed.parseStatus).toBe('abnormal');
    expect(parsed.parseError).toContain('无法解析');
    expect(parsed.userMessageCount).toBe(2);
  });

  it('does not change the content revision when only native title records are added', async () => {
    const t = 1_760_000_000_000;
    const { file } = await setup(
      JSON.stringify(userRecord('同一个任务', 'u1', t)) +
        '\n' +
        JSON.stringify(assistantRecord('m1', [{ type: 'text', text: '回答' }], t + 1, 'a1')) +
        '\n',
    );
    let stat = await fs.stat(file);
    const first = await parseFile(file, 'claude', undefined, { size: stat.size, mtimeMs: stat.mtimeMs });
    // Native auto-title and rename records are metadata updates, not new work.
    await fs.appendFile(
      file,
      JSON.stringify({ type: 'ai-title', aiTitle: 'Claude 自己改的标题' }) +
        '\n' +
        JSON.stringify({ type: 'custom-title', customTitle: '用户重命名' }) +
        '\n',
    );
    stat = await fs.stat(file);
    const titled = await parseFile(file, 'claude', toParsedSource(file, first), { size: stat.size, mtimeMs: stat.mtimeMs });
    expect(titled.revision).toBe(first.revision);
    expect(titled.nativeTitle).toBe('用户重命名');

    await fs.appendFile(
      file,
      JSON.stringify({ ...userRecord('又追加了一轮', 'u2', t + 10), cwd: 'D:\\demo' }) + '\n',
    );
    stat = await fs.stat(file);
    const changed = await parseFile(file, 'claude', toParsedSource(file, titled), { size: stat.size, mtimeMs: stat.mtimeMs });
    expect(changed.revision).not.toBe(first.revision);
    expect(changed.userMessageCount).toBe(2);
  });

  it('parses only appended bytes and re-parses fully after a rewrite', async () => {
    const t = 1_760_000_000_000;
    const { file } = await setup(JSON.stringify(userRecord('第一问', 'u1', t)) + '\n' + JSON.stringify(assistantRecord('m1', [{ type: 'text', text: '第一答' }], t + 1, 'a1')) + '\n');
    let stat = await fs.stat(file);
    const first = await parseFile(file, 'claude', undefined, { size: stat.size, mtimeMs: stat.mtimeMs });
    const firstOffset = first.offset;

    const appended = [userRecord('第二问', 'u2', t + 100), assistantRecord('m2', [{ type: 'text', text: '第二答' }], t + 101, 'a2')]
      .map((r) => JSON.stringify(r))
      .join('\n') + '\n';
    await fs.appendFile(file, appended);
    stat = await fs.stat(file);
    const second = await parseFile(file, 'claude', toParsedSource(file, first), { size: stat.size, mtimeMs: stat.mtimeMs });
    expect(second.offset).toBe(firstOffset + Buffer.byteLength(appended));
    expect(second.userMessageCount).toBe(2);
    expect(second.messageCount).toBe(4);
    expect(second.revision).not.toBe(first.revision);

    // Rewrite with entirely different content of a different size: must not trust the old offset.
    const rewritten = [userRecord('重写后的问题', 'n1', t + 500), assistantRecord('n2', [{ type: 'text', text: '重写后的回答' }], t + 501, 'na')]
      .map((r) => JSON.stringify(r))
      .join('\n') + '\n';
    await fs.writeFile(file, rewritten);
    stat = await fs.stat(file);
    const third = await parseFile(file, 'claude', toParsedSource(file, second), { size: stat.size, mtimeMs: stat.mtimeMs });
    expect(third.userMessageCount).toBe(1);
    expect(third.firstPrompt).toBe('重写后的问题');
    expect(third.offset).toBe(stat.size);
  });

  it('treats a metadata-only session as a valid empty session and a garbage-only file as abnormal', async () => {
    const t = 1_760_000_000_000;
    const { file: meta } = await setup('{"type":"mode","mode":"normal"}\n');
    const stat = await fs.stat(meta);
    const parsed = await parseFile(meta, 'claude', undefined, { size: stat.size, mtimeMs: stat.mtimeMs });
    expect(parsed.parseStatus).toBe('ok');
    expect(parsed.messageCount).toBe(0);

    const { file: garbage } = await setup('not json at all\n');
    const stat2 = await fs.stat(garbage);
    const bad = await parseFile(garbage, 'claude', undefined, { size: stat2.size, mtimeMs: stat2.mtimeMs });
    expect(bad.parseStatus).toBe('abnormal');
  });

  it('reads a bounded conversation for previews and summaries', async () => {
    const t = 1_760_000_000_000;
    const records: unknown[] = [];
    for (let i = 0; i < 12; i++) {
      records.push(userRecord(`问题 ${i} ` + 'x'.repeat(200), `u${i}`, t + i * 10));
      records.push(assistantRecord(`m${i}`, [{ type: 'text', text: `回答 ${i} ` + 'y'.repeat(200) }, { type: 'tool_use', id: `t${i}`, name: 'Bash' }], t + i * 10 + 1, `a${i}`));
    }
    const { file } = await setup(records.map((r) => JSON.stringify(r)).join('\n') + '\n');
    const view = await readConversation(file, { maxTurns: 6, maxCharsPerTurn: 50 });
    expect(view.truncated).toBe(true);
    expect(view.turns).toHaveLength(6);
    expect(view.turns[0].text).toContain('问题 0');
    expect(view.turns[5].text).toContain('回答 11');
    const material = await buildSummaryMaterial(file, 1800);
    expect(material.length).toBeLessThanOrEqual(1800);
    expect(material).toContain('已省略');
  });
});
