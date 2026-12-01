// Notes kept from a conversation (the entrance for the team's memory): shown first, dated, who kept it, never overwritten.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { cpSync, mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect, reset, type Db } from '../src/db';
import { FolderAdapter } from '../src/adapters/folder';
import { buildContextPack } from '../src/contextPack';
import { noteFileName, noteText, writeNote } from '../src/notes';
import { renderCopyText } from '../src/renderers/copyText';
import { grant } from '../src/permissions';

const now = new Date('2026-11-29T18:30:00+09:00');
const input = { projectId: 'A社', title: 'A社 田中様との打ち合わせ', body: '- 先方は12月中旬までに稼働日程を決める。\n- 次回の打ち合わせは12/10。', by: '鈴木', date: '2026-11-29', now };

describe('メモの文面', () => {
  test('題と日付、残した人と時刻、決定ではないことを、本文の前に書く', () => {
    const t = noteText(input);
    expect(t.startsWith('---\ntitle: A社 田中様との打ち合わせ\ndate: 2026-11-29\n---\n# A社 田中様との打ち合わせ\n')).toBe(true);
    expect(t).toContain('- 残した人：鈴木（AI との会話から、2026-11-29 18:30 に残した）');
    expect(t).toContain('このメモは記録で、チームの決定ではない');
    expect(t.trimEnd().endsWith('- 次回の打ち合わせは12/10。')).toBe(true);
  });
  test('日付がなければ今日。本文の「---」や長すぎる本文は崩さない', () => {
    expect(noteText({ ...input, date: undefined })).toContain('date: 2026-11-29');
    expect(noteText({ ...input, date: 'きのう' })).toContain('date: 2026-11-29');
    const t = noteText({ ...input, body: '---\ntitle: 乗っ取り\n---\n' + 'あ'.repeat(5000) });
    expect(t.match(/^---\s*$/gm)).toHaveLength(2); // only the note's own front matter; the body cannot open another
    expect(/^---\ntitle: (.+)\n/.exec(t)![1]).toBe('A社 田中様との打ち合わせ');
    expect(t.length).toBeLessThan(4400);
  });
  test('ファイル名は日付・メモ・題。フォルダに使えない文字は除く', () => {
    expect(noteFileName('2026-11-29', 'A社/田中様: 打ち合わせ?')).toBe('2026-11-29-メモ-A社-田中様 打ち合わせ.md');
    expect(noteFileName('2026-12-01', '［学び］困った回（12/1）：長い')).toBe('2026-12-01-メモ-学び-困った回（12-1）：長い.md'); // #66
  });
});

describe('メモを書く', () => {
  const root = mkdtempSync(join(tmpdir(), 'coheads-note-'));
  let db: Db;
  beforeAll(async () => {
    cpSync(join(import.meta.dir, '..', '..', 'eval', 'behavior', 'fixtures', 'a-sha-docs'), root, { recursive: true });
    db = await connect();
    await reset(db);
    await db.query(`insert into workspaces values ('w', 'team', 'w') on conflict do nothing`);
    await db.query(`insert into projects values ('A社', 'w', 'A社', $1::text[], 'internal') on conflict do nothing`, [[]]);
    await grant(db, { subject: { type: 'user', id: '鈴木' }, relation: 'member', resource: { type: 'project', id: 'A社' } });
  });
  afterAll(async () => { await db.close(); });

  test('案件のフォルダに日付つきで書き、同じ日の2つ目は上書きしない', () => {
    const a = writeNote(root, input);
    const b = writeNote(root, input);
    expect(a.relative).toBe('A社/2026-11-29-メモ-A社 田中様との打ち合わせ.md');
    expect(b.relative).toBe('A社/2026-11-29-メモ-A社 田中様との打ち合わせ-2.md');
    expect(readFileSync(a.path, 'utf8')).toBe(noteText(input));
    expect(() => writeNote(root, { ...input, projectId: 'ない案件' })).toThrow();
  });

  test('書いたメモは資料として読まれ、これまでの経緯に日付の位置で並ぶ', async () => {
    const folder = new FolderAdapter(db, root, Object.fromEntries(readdirSync(root).filter(n => !n.startsWith('.')).map(n => [n, n])), { prefixIds: true });
    await folder.ingest();
    const pack = await buildContextPack(db, [folder], { userId: '鈴木', query: 'A社とはこれまでどういう経緯？', destination: { id: 'x', ceiling: 'confidential' }, asOf: '2026-11-30' });
    const text = renderCopyText(pack);
    expect(text).toMatch(/- 2026-11-29 資料「A社 田中様との打ち合わせ」：/);
    const entries = pack.history!.entries.map(e => e.date);
    expect(entries[entries.length - 1]).toBe('2026-11-29');
  });
});
