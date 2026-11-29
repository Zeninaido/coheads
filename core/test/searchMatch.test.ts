// Guessing the project from the documents when the request names none (#54), and the words for a kept note (#55).
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { cpSync, mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect, reset, type Db } from '../src/db';
import { FolderAdapter } from '../src/adapters/folder';
import { buildContextPack, distinctivePart } from '../src/contextPack';
import { grant } from '../src/permissions';
import { whatHappened } from '../src/approvalPage';

describe('どの会社でも使う言葉を除く（#54）', () => {
  test('会議・アジェンダ・日付・「作って」だけの依頼には、何も残らない', () => {
    for (const q of ['来週の定例会議のアジェンダを作って', '定例会議のメモをまとめて', '今週の進捗報告を書いて', '社内ミーティングの議題を考えて']) {
      expect(distinctivePart(q)).toBe('');
    }
  });
  test('中身を表す言葉は残る', () => {
    expect(distinctivePart('問い合わせ対応の自動化の見積を作って')).toContain('問い合わせ対応');
    expect(distinctivePart('問い合わせ対応の自動化の見積を作って')).toContain('自動化');
  });
});

describe('資料から案件を推測する（資料フォルダを選んでいるとき）', () => {
  const root = mkdtempSync(join(tmpdir(), 'coheads-match-'));
  let db: Db;
  let folder: FolderAdapter;
  const ask = (query: string) => buildContextPack(db, [folder], { userId: '鈴木', query, destination: { id: 'x', ceiling: 'confidential' }, asOf: '2026-11-30', matchBySearch: true });
  beforeAll(async () => {
    // A社 has a document titled 「A社案件 定例会議メモ」.
    cpSync(join(import.meta.dir, '..', '..', 'eval', 'behavior', 'fixtures', 'a-sha-docs'), root, { recursive: true });
    db = await connect();
    await reset(db);
    await db.query(`insert into workspaces values ('w', 'team', 'w') on conflict do nothing`);
    await db.query(`insert into projects values ('A社', 'w', 'A社', $1::text[], 'internal') on conflict do nothing`, [[]]);
    await grant(db, { subject: { type: 'user', id: '鈴木' }, relation: 'member', resource: { type: 'project', id: 'A社' } });
    folder = new FolderAdapter(db, root, Object.fromEntries(readdirSync(root).filter(n => !n.startsWith('.')).map(n => [n, n])), { prefixIds: true });
    await folder.ingest();
  });
  afterAll(async () => { await db.close(); });

  test('「来週の定例会議のアジェンダを作って」は、A社の「定例会議メモ」があっても A社にしない', async () => {
    for (const q of ['来週の定例会議のアジェンダを作って', '定例会議のメモをまとめて']) {
      const p = await ask(q);
      expect(p.project).toBeUndefined();
      expect(p.memoryLine).toBeUndefined();
    }
  });
  test('案件の中身を表す言葉があれば、これまでどおり推測する', async () => {
    const p = await ask('社内の問い合わせ対応を自動化する件の見積を作って');
    expect(p.project?.id).toBe('A社');
    expect(p.project?.matchedBy).toBe('search');
  });
});

describe('「AI に渡したもの」の言葉（#55）', () => {
  test('メモは、見せただけと、残したときで分けて出す。「その他」にしない', () => {
    expect(whatHappened('save_note', { preview: true })).toBe('AI が残すメモの文面を見せた（まだ保存していない）');
    expect(whatHappened('save_note', { saved: 'A社/2026-11-30-メモ-x.md' })).toBe('AI がチームのメモを残した');
    expect(whatHappened('get_context', {})).toBe('AI がチームの決定と資料を確かめた');
  });
});
