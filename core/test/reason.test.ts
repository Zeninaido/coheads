// Why a decision was made (SC-30): recorded with the candidate, kept through the shared folder, shown to the AI.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect, reset, type Db } from '../src/db';
import type { FolderAdapter } from '../src/adapters/folder';
import { candidateDraft } from '../src/conflicts';
import { buildContextPack } from '../src/contextPack';
import { approve, decisionsFor, propose } from '../src/ledger';
import { renderCopyText } from '../src/renderers/copyText';
import { seedBase } from '../src/seed';
import { recordAndApply, syncSharedLedger } from '../src/sharedLedger';

const dest = { id: 'claude-desktop', ceiling: 'confidential' as const };
let db: Db;
let folder: FolderAdapter;

beforeAll(async () => {
  db = await connect();
  await reset(db);
  folder = await seedBase(db);
});
afterAll(async () => { await db.close(); });

describe('決定の理由', () => {
  test('候補と一緒に記録し、承認したあと、現行の決定に出る（経緯には日付と値だけ）', async () => {
    const c = await propose(db, { projectId: 'a-sha', topicKey: 'support.onboarding', label: '導入支援', value: { type: 'text', text: '初期設定の代行を無償' },
      sources: [{ adapterId: 'folder', uri: 'doc:x' }], reason: { text: '他社が初期費用を無料にしているため', docId: 'doc:x', title: '導入支援の方針' }, by: { type: 'user', id: 'suzuki' } });
    expect(c.reason).toEqual({ text: '他社が初期費用を無料にしているため', docId: 'doc:x', title: '導入支援の方針' });
    await approve(db, c.id, 'sato', new Date('2026-11-26T10:00:00+09:00'));
    const pack = await buildContextPack(db, [folder], { userId: 'suzuki', query: 'A社のこれまでの経緯', destination: dest, asOf: '2026-11-30' });
    const text = renderCopyText(pack);
    expect(text).toContain('- 導入支援：初期設定の代行を無償／2026-11-26から有効（チームで11/26に承認）／理由：他社が初期費用を無料にしているため（導入支援の方針）');
    // The history lists it briefly; its reason is under the current decisions only (#65, SC-38).
    expect(text).toContain('チームの決定（導入支援）：初期設定の代行を無償（satoが承認、2026-11-26から有効）');
    expect(text.split('他社が初期費用を無料にしているため')).toHaveLength(2);
  });

  test('理由のない決定は、理由の欄なし（作らない）', async () => {
    const c = await propose(db, { projectId: 'a-sha', topicKey: 'delivery.date', label: '納期', value: { type: 'text', text: '2027年1月' }, sources: [], by: { type: 'user', id: 'suzuki' } });
    expect(c.reason).toBeUndefined();
  });

  test('共有フォルダの記録に理由が残り、別のパソコンでも読める。理由のない古い記録もそのまま読める', async () => {
    const root = mkdtempSync(join(tmpdir(), 'coheads-reason-'));
    await recordAndApply(db, root, { v: 1, type: 'proposed', at: '2026-11-27T01:00:00.000Z', by: 'suzuki', decisionId: 'r-1', projectId: 'a-sha', topicKey: 'account.owner', label: '営業担当',
      value: { type: 'text', text: '山本' }, sources: [], reason: { text: '鈴木がB社専任となるため', docId: 'doc:h', title: '担当変更の連絡' } }, ['a-sha']);
    await recordAndApply(db, root, { v: 1, type: 'proposed', at: '2026-11-27T02:00:00.000Z', by: 'suzuki', decisionId: 'r-2', projectId: 'a-sha', topicKey: 'topic.x', label: 'x',
      value: { type: 'text', text: 'y' }, sources: [] }, ['a-sha']);
    const files = readdirSync(join(root, '.coheads', 'events')).map(n => JSON.parse(readFileSync(join(root, '.coheads', 'events', n), 'utf8')));
    expect(files.find(e => e.decisionId === 'r-1').reason.text).toBe('鈴木がB社専任となるため');
    // Another computer: a fresh store replays the folder.
    const other = await connect();
    await reset(other);
    await seedBase(other);
    await syncSharedLedger(other, root, ['a-sha'], 'yamamoto');
    const ds = await decisionsFor(other, 'a-sha');
    expect(ds.find(d => d.id === 'r-1')?.reason).toEqual({ text: '鈴木がB社専任となるため', docId: 'doc:h', title: '担当変更の連絡' });
    expect(ds.find(d => d.id === 'r-2')?.reason).toBeUndefined();
    await other.close();
  });

  test('資料の「理由：」の行を、候補の下書きに入れる', () => {
    const m = { amount: 140000, docId: 'doc:p', title: 'p', updatedAt: '2026-11-28', line: '決定：提案価格を月額140,000円に改定する', signal: 'decided' as const };
    expect(candidateDraft('a-sha', m, '- 決定：提案価格を月額140,000円に改定する\n- 理由：保守の範囲を広げるため\n- 承認者：佐藤').reason).toBe('保守の範囲を広げるため');
    expect(candidateDraft('a-sha', m, '- 決定：…').reason).toBeUndefined();
  });
});

describe('候補を記録する案件の指定', () => {
  test('案件ID・案件名・別名のどれでも、同じ案件になる', async () => {
    const { resolveProjectId } = await import('../src/ledger');
    expect(await resolveProjectId(db, 'a-sha')).toBe('a-sha');
    expect(await resolveProjectId(db, 'A社')).toBe('a-sha');
    expect(await resolveProjectId(db, 'エー社')).toBe('a-sha');
    expect(await resolveProjectId(db, '知らない案件')).toBe('知らない案件'); // left as is; propose then refuses it
  });
});
