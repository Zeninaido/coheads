// The records of SC-55 in a shared folder: read in the right order, and only an approver may answer.
import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect, reset } from '../src/db';
import { decisionsFor } from '../src/ledger';
import { recordAndApply, syncSharedLedger, writeEvent } from '../src/sharedLedger';

test('時計がずれて承認より前に書かれても承認のあとに当て、承認する人でなければ答えられない', async () => {
  const P = '架空プロダクト';
  const root = mkdtempSync(join(tmpdir(), 'coheads-end-shared-'));
  mkdirSync(join(root, P));
  const ev = (e: any) => writeEvent(root, { v: 1, ...e });
  const source = { adapterId: 'conversation', uri: '定例', quote: '修正が済んだ' };
  ev({ type: 'approver_added', at: '2025-12-01T00:00:00.000Z', by: '佐藤', name: '佐藤' });
  ev({ type: 'proposed', at: '2025-12-01T00:00:01.000Z', by: '鈴木', decisionId: 'h', projectId: P, topicKey: 't.h', label: '保留', value: { type: 'text', text: '修正が済むまで保留' }, sources: [] });
  ev({ type: 'end_suggested', at: '2025-12-01T00:00:02.000Z', by: '鈴木', decisionId: 'h', source });
  ev({ type: 'approved', at: '2025-12-02T00:00:00.000Z', by: '佐藤', decisionId: 'h' });
  const db = await connect();
  await reset(db);
  await db.query(`insert into workspaces values ('local', 'team', 'shared')`);
  await db.query(`insert into projects values ($1, 'local', $1, $2::text[], 'internal')`, [P, []]);
  expect((await syncSharedLedger(db, root, [P], '鈴木')).refused).toEqual([]);
  const now = async () => (await decisionsFor(db, P))[0];
  expect(await now()).toMatchObject({ status: 'approved', endSuggested: { by: { id: '鈴木' }, source: { quote: '修正が済んだ' } } });
  await expect(recordAndApply(db, root, { v: 1, type: 'end_kept', at: '2025-12-03T00:00:00.000Z', by: '鈴木', decisionId: 'h' }, [P])).rejects.toThrow('not an approver');
  await recordAndApply(db, root, { v: 1, type: 'end_kept', at: '2025-12-03T00:00:00.000Z', by: '佐藤', decisionId: 'h' }, [P]);
  expect((await now()).endSuggested).toBeUndefined();
  await expect(recordAndApply(db, root, { v: 1, type: 'end_suggested', at: '2025-12-04T00:00:00.000Z', by: '鈴木', decisionId: 'h', source }, [P])).rejects.toThrow('already kept');
  await reset(db); // the store may be one PostgreSQL server shared with the other tests
  await db.close();
}, 30000);
