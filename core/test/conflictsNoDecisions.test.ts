// A project where the team has never approved anything: its amounts may be examples (an article), not prices (#80).
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { connect, reset, type Db } from '../src/db';
import type { FolderAdapter } from '../src/adapters/folder';
import { buildContextPack } from '../src/contextPack';
import { renderCopyText } from '../src/renderers/copyText';
import { seedBase } from '../src/seed';

const dest = { id: 'claude-desktop', ceiling: 'confidential' as const };
let db: Db;
let folder: FolderAdapter;
const ask = (query: string) => buildContextPack(db, [folder], { userId: 'suzuki', query, destination: dest, asOf: '2026-11-26' });

beforeAll(async () => {
  db = await connect();
  await reset(db);
  folder = await seedBase(db); // documents only; nothing approved
});
afterAll(async () => { await db.close(); });

test('決め事のない案件では、金額の話でない依頼に、金額の食い違いを出さない', async () => {
  const p = await ask('A社とのこれまでの経緯をまとめて');
  expect(p.conflicts ?? []).toEqual([]);
  expect(p.cautions.join('\n')).not.toContain('食い違い');
  expect(renderCopyText(p)).not.toContain('■ 資料どうしの食い違い');
  expect(p.memoryLine ?? '').not.toContain('食い違って');
});

test('決め事のない案件でも、見積を頼んだら今までどおり出す（入れた初日、S7）', async () => {
  const p = await ask('A社に送る見積のメールを書いて');
  expect(p.conflicts?.length).toBe(1);
  expect(p.cautions.join('\n')).toContain('資料どうしで食い違いがある');
});

test('決め事のない案件では、日付の食い違いも、日付の話の依頼のときだけ出す', async () => {
  await db.query(`insert into documents (id, project_id, adapter_id, uri, title, body, body_norm, updated_at, classification)
    values ('n80-1', 'a-sha', 'folder', 'n80-1', '打ち合わせ', '- 納期は2027年3月末の案。', '- 納期は2027年3月末の案。', '2026-11-20', 'internal'),
           ('n80-2', 'a-sha', 'folder', 'n80-2', '見直し', '- 納期は2027年4月末に延ばす案。', '- 納期は2027年4月末に延ばす案。', '2026-11-25', 'internal')`);
  expect((await ask('A社とのこれまでの経緯をまとめて')).dateConflicts).toBeUndefined();
  expect((await ask('A社の納期はいつ？')).dateConflicts?.map(c => c.label)).toEqual(['納期']);
});
