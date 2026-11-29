// "チームの記憶を使った" (SC-32): one line, built from what the pack actually returned, only when something was found.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { connect, reset, type Db } from '../src/db';
import type { FolderAdapter } from '../src/adapters/folder';
import { buildContextPack, memoryLine } from '../src/contextPack';
import { renderCopyText } from '../src/renderers/copyText';
import { seedBase, seedPriceHistory } from '../src/seed';

const dest = { id: 'claude-desktop', ceiling: 'confidential' as const };
let db: Db;
let folder: FolderAdapter;
const ask = (query: string, userId = 'suzuki') => buildContextPack(db, [folder], { userId, query, destination: dest, asOf: '2026-11-30' });

beforeAll(async () => {
  db = await connect();
  await reset(db);
  folder = await seedBase(db);
  await seedPriceHistory(db, { approve120: true });
});
afterAll(async () => { await db.close(); });

describe('使った記録のまとめ（1行）', () => {
  test('価格の場面：現行の決定と承認日、資料の数、使わなかった古い値', async () => {
    const p = await ask('田中さんに送る見積のメールを書いて');
    expect(p.memoryLine).toBe('チームの記録から：提案価格 月額120,000円（税別）（11/24承認）、資料3件。資料にある古い月額100,000円（税別）は現行として使っていません');
    const text = renderCopyText(p);
    expect(text).toContain('■ 使った記録のまとめ（1行）\n- チームの記録から：');
    expect(text).not.toMatch(/Coheads|台帳/);
  });

  test('経緯の場面：これまでの記録の数と期間、資料の数（経緯の資料も数える）', async () => {
    const p = await ask('A社とはこれまでどういう経緯？');
    const docs = p.history!.entries.filter(e => e.kind === 'document').length;
    expect(p.memoryLine).toStartWith('チームの記録から：提案価格 月額120,000円（税別）（11/24承認）、');
    expect(p.memoryLine).toContain(`これまでの記録${p.history!.entries.length}件（10/20〜`);
    expect(p.memoryLine).toContain(`資料${docs}件`);
  });

  test('関係のない仕事・案件が分からないときは出さない', async () => {
    for (const q of ['来週の定例会議のアジェンダを作って', 'Excelで重複を消す方法は？']) {
      const p = await ask(q);
      expect(p.memoryLine).toBeUndefined();
      expect(renderCopyText(p)).not.toContain('チームの記録から');
    }
  });

  test('見られない案件の話（区分・権限）では出さない', async () => {
    const p = await ask('A社の見積', 'nobody');
    expect(p.memoryLine).toBeUndefined();
  });

  test('決定も経緯も資料もなければ出さない。資料だけなら「承認済みの決定はまだなし」', () => {
    const none = { current: [], previous: [], documents: [], docCandidates: [], candidates: [] };
    expect(memoryLine(none)).toBeUndefined();
    const doc = { source: { adapterId: 'folder', uri: 'doc:x', title: 'x' }, snippet: '', annotations: [] };
    expect(memoryLine({ ...none, documents: [doc] })).toBe('チームの記録から：承認済みの決定はまだなし、資料1件');
  });
});
