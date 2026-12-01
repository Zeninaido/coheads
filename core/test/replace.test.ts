// A decision that held several (a・b・c) is replaced part by part, never dropped as a whole (#82).
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect, reset, type Db } from '../src/db';
import { approve, decisionsFor, propose, reject, replace } from '../src/ledger';
import { grant } from '../src/permissions';
import { recordAndApply, syncSharedLedger, writeEvent } from '../src/sharedLedger';

const P = '連載';
const by = { type: 'user' as const, id: 'Hiroto' };
let db: Db;
const text = (label: string, t: string, extra: object = {}) => ({ projectId: P, topicKey: `topic.${label}`, label, value: { type: 'text' as const, text: t }, sources: [], by, ...extra });
const ok = async (input: Parameters<typeof propose>[1], at: string) => approve(db, (await propose(db, input)).id, 'Hiroto', new Date(at));
const state = async () => new Map((await decisionsFor(db, P)).map(d => [d.label, d]));

beforeAll(async () => {
  db = await connect();
  await reset(db);
  await db.query(`insert into workspaces values ('local', 'personal', 'self')`);
  await db.query(`insert into projects values ($1, 'local', $1, $2::text[], 'internal')`, [P, []]);
  await grant(db, { subject: { type: 'user', id: 'Hiroto' }, relation: 'approver', resource: { type: 'project', id: P } });
});
afterAll(async () => { await db.close(); });

describe('一部だけ変える（a・b・c に not-b）', () => {
  test('a と c は別々の決め事として残り、b だけが変わる。全部の候補が決まるまで、まとめた1件はそのまま', async () => {
    const abc = await ok(text('進め方', '月2回出す。1回1500字。図は1枚まで。'), '2026-12-01T10:00:00+09:00');
    const a = await propose(db, text('出す回数', '月2回出す', { replaces: [abc.id] }));
    const notB = await propose(db, text('長さ', '1回2000字', { replaces: [abc.id] }));
    const c = await propose(db, text('図の数', '図は1枚まで', { replaces: [abc.id] }));
    await approve(db, notB.id, 'Hiroto', new Date('2026-12-02T10:00:00+09:00'));
    expect((await state()).get('進め方')?.status).toBe('approved'); // a and c still only live in it
    await approve(db, a.id, 'Hiroto', new Date('2026-12-02T10:01:00+09:00'));
    await reject(db, c.id, 'Hiroto', undefined, new Date('2026-12-02T10:02:00+09:00'));
    const s = await state();
    expect(s.get('進め方')).toMatchObject({ status: 'retired', retiredReason: 'superseded', validTo: '2026-12-02' });
    expect(s.get('進め方')!.replacedBy!.sort()).toEqual([a.id, notB.id].sort());
    expect(s.get('出す回数')?.status).toBe('approved');
    expect(s.get('長さ')?.status).toBe('approved');
  });

  test('分けた承認済みの決め事で、まとめた1件を置き換える（削除しない）', async () => {
    const both = await ok(text('名前と表記', '名前は「X」。表記は頭だけ大文字。'), '2026-12-01T10:00:00+09:00');
    const n = await ok(text('名前', '名前は「X」'), '2026-12-01T11:00:00+09:00');
    const w = await ok(text('名前の表記', '表記は頭だけ大文字'), '2026-12-01T11:00:01+09:00');
    await expect(replace(db, both.id, 'Hiroto', [n.id, (await propose(db, text('まだ候補', 'x'))).id])).rejects.toThrow('approved decisions');
    await replace(db, both.id, 'Hiroto', [n.id, w.id]);
    const s = await state();
    expect(s.get('名前と表記')).toMatchObject({ status: 'retired', retiredReason: 'superseded', replacedBy: [n.id, w.id] });
    expect(s.get('名前')?.status).toBe('approved');
  });
});

test('共有フォルダ：置き換えの記録は、それと置き換える決め事の承認のあとに当てる', async () => {
  const root = mkdtempSync(join(tmpdir(), 'coheads-replace-'));
  mkdirSync(join(root, P));
  const ev = (e: any) => writeEvent(root, { v: 1, by: 'Hiroto', ...e });
  ev({ type: 'proposed', at: '2026-12-01T00:00:00.000Z', decisionId: 'ab', projectId: P, topicKey: 't.ab', label: 'AとB', value: { type: 'text', text: 'A。B。C。' }, sources: [] });
  ev({ type: 'approved', at: '2026-12-01T00:00:01.000Z', decisionId: 'ab' });
  ev({ type: 'proposed', at: '2026-12-01T01:00:00.000Z', decisionId: 'a', projectId: P, topicKey: 't.a', label: 'A', value: { type: 'text', text: 'A' }, sources: [] });
  ev({ type: 'proposed', at: '2026-12-01T01:00:01.000Z', decisionId: 'b', projectId: P, topicKey: 't.b', label: 'B', value: { type: 'text', text: 'B' }, sources: [] });
  // Written by a member whose clock was behind: sorts before the approvals it needs.
  ev({ type: 'replaced', at: '2026-12-01T00:30:00.000Z', decisionId: 'ab', replacedBy: ['a', 'b'] });
  ev({ type: 'approved', at: '2026-12-01T02:00:00.000Z', decisionId: 'a' });
  ev({ type: 'approved', at: '2026-12-01T02:00:01.000Z', decisionId: 'b' });
  const d2 = await connect();
  await reset(d2);
  await d2.query(`insert into workspaces values ('local', 'team', 'shared')`);
  await d2.query(`insert into projects values ($1, 'local', $1, $2::text[], 'internal')`, [P, []]);
  const r = await syncSharedLedger(d2, root, [P], 'Hiroto');
  expect(r.refused).toEqual([]);
  const s = new Map((await decisionsFor(d2, P)).map(d => [d.id, d]));
  expect(s.get('ab')).toMatchObject({ status: 'retired', retiredReason: 'superseded', replacedBy: ['a', 'b'] });
  // A candidate replacing another topic travels with its event.
  await recordAndApply(d2, root, { v: 1, type: 'proposed', at: '2026-12-02T00:00:00.000Z', by: 'Hiroto', decisionId: 'c', projectId: P, topicKey: 't.c', label: 'C', value: { type: 'text', text: 'C' }, sources: [], replaces: ['a'] }, [P]);
  expect((await decisionsFor(d2, P)).find(d => d.id === 'c')?.replaces).toEqual(['a']);
  await d2.close();
});
