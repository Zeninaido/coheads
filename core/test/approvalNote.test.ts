// Why a candidate was raised and why it was approved or rejected (SC-53): what the AI must bring, that people are never
// stopped for a comment (SC-54), and that what they do write stays in the history. The page and the AI's server run on one shared folder.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect, reset } from '../src/db';
import { decisionsFor } from '../src/ledger';
import { seedBase } from '../src/seed';
import { syncSharedLedger, writeEvent } from '../src/sharedLedger';

const P = 'C社';
const root = mkdtempSync(join(tmpdir(), 'coheads-note-'));
const port = 24400 + Math.floor(Math.random() * 500);
const base = `http://127.0.0.1:${port}`;
let page: ChildProcess;
let client: Client;
let token = '';

const get = async (path: string) => (await fetch(base + path)).text();
const post = async (path: string, form: [string, string][]) => {
  const body = new URLSearchParams({ t: token });
  for (const [k, v] of form) body.append(k, v);
  return (await fetch(base + path, { method: 'POST', body })).text();
};
const call = async (name: string, args: object): Promise<string> => ((await client.callTool({ name, arguments: args as any })) as any).content[0].text;
const events = (type: string) => readdirSync(join(root, '.coheads', 'events')).filter(n => n.endsWith('.json')).sort()
  .map(n => JSON.parse(readFileSync(join(root, '.coheads', 'events', n), 'utf8'))).filter(e => e.type === type);
const idOf = (label: string) => events('proposed').find(e => e.label === label).decisionId;

beforeAll(async () => {
  mkdirSync(join(root, P));
  writeFileSync(join(root, P, '2026-12-10-c-minutes.md'), '---\ntitle: C社 定例の議事録\ndate: 2026-12-10\n---\n- 決定：報告会は**隔週**で行う\n- 出席：鈴木\n');
  const env = (extra: Record<string, string>) => {
    const e: Record<string, string> = { ...process.env as Record<string, string>, SB_FOLDER: root, SB_USER: '鈴木', SB_EMBED: 'off', ...extra };
    delete e.SB_DATABASE_URL; delete e.SB_ENGINE;
    return e;
  };
  page = spawn(process.execPath, ['run', join(import.meta.dir, 'fixtures', 'approval-server.ts')],
    { env: env({ SB_DATA_DIR: join(mkdtempSync(join(tmpdir(), 'coheads-note-p-')), 'd'), SB_APPROVAL_PORT: String(port) }), stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise<void>(r => page.stdout!.once('data', () => r()));
  for (let i = 0; i < 100; i++) { try { await get('/'); break; } catch { await Bun.sleep(100); } }
  token = /name="t" value="([0-9a-f]+)"/.exec(await get('/team'))![1];
  client = new Client({ name: 'test', version: '0' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ['run', join(import.meta.dir, '..', 'src', 'mcp.ts')],
    env: env({ SB_DATA_DIR: join(mkdtempSync(join(tmpdir(), 'coheads-note-m-')), 'd'), SB_APPROVAL_PAGE: '0' }) }));
}, 60000);
afterAll(async () => { page?.kill(); await client?.close(); });

describe('候補を出すとき', () => {
  test('AI が拾った候補は、根拠の場所と元の文がそろい、資料にその文があるときだけ記録する', async () => {
    const c = { project: P, label: '報告会', text: '隔週で行う' };
    expect(await call('propose_decision', c)).toContain('元の文（quote）が必要です');
    const listed = await call('get_context', { request: 'C社の報告会', project: P });
    const source = /ID (doc:[^、）]+)/.exec(listed)![1];
    expect(await call('propose_decision', { ...c, source, quote: '報告会は毎週行う' })).toContain('その資料の中に見つかりません');
    expect(await call('propose_decision', { ...c, source: 'doc:ない資料', quote: 'x' })).toContain('見つかりません');
    expect(events('proposed')).toHaveLength(0);
    // Marks and spacing in the document do not matter.
    expect(await call('propose_decision', { ...c, source, quote: '決定：報告会は隔週で行う' })).toStartWith('候補として登録しました');
    expect(events('proposed')[0]).toMatchObject({ origin: 'ai', sources: [{ uri: source, quote: '決定：報告会は隔週で行う' }] });
    expect(events('proposed')[0].reason).toBeUndefined();
  }, 60000);

  test('人が出した候補は、理由も根拠の元の文もなくても記録する。理由があれば残す', async () => {
    const c = { project: P, label: '議事録の期限', text: '翌営業日までに送る', raised_by: 'person' };
    expect(await call('propose_decision', { ...c, label: '名札', text: '付ける' })).toStartWith('候補として登録しました');
    expect(await call('propose_decision', { ...c, reason: '遅いと先方の確認が漏れるため' })).toStartWith('候補として登録しました');
    expect(events('proposed').find(e => e.label === c.label)).toMatchObject({ origin: 'person', reason: { text: '遅いと先方の確認が漏れるため' } });
  }, 30000);
});

describe('承認・却下するとき', () => {
  test('コメントを書けば、記録と AI に渡す文に残る', async () => {
    const html = await get('/');
    expect(html).toContain('AI が拾った</span> 報告会');
    expect(html).toContain('人が出した</span> 議事録の期限');
    expect(html).toContain('元の文：「決定：報告会は隔週で行う」');
    expect(html).not.toMatch(/必須|required/);
    const id = idOf('報告会');
    expect(await post('/decide', [['id', id], ['do', 'approve'], ['note', '毎週だと準備が追いつかない']])).toContain('承認しました');
    expect(events('approved')[0].note).toBe('毎週だと準備が追いつかない');
    expect(await get('/current')).toContain('承認した鈴木のコメント：毎週だと準備が追いつかない');
    expect(await call('get_context', { request: 'C社の報告会', project: P })).toContain('承認した人のコメント（社内向け）：毎週だと準備が追いつかない');
  }, 60000);

  test('コメントが空でも、理由のない候補を承認でき、ほかの人が出した候補を却下できる', async () => {
    expect(await post('/decide', [['id', idOf('名札')], ['do', 'approve'], ['note', '  ']])).toContain('「名札」を承認しました');
    expect(events('approved').find(e => e.decisionId === idOf('名札'))).not.toHaveProperty('note');
    writeEvent(root, { v: 1, type: 'proposed', at: new Date().toISOString(), by: '山本', decisionId: 'y-0', projectId: P, topicKey: 'topic.席順', label: '席順', value: { type: 'text', text: '固定する' }, sources: [], origin: 'person' });
    expect(await post('/decide', [['id', 'y-0'], ['do', 'reject']])).toContain('「席順」を却下しました');
  }, 60000);

  test('却下のコメントは履歴に残る。自分の候補が却下されたら、理由つきで見える', async () => {
    writeEvent(root, { v: 1, type: 'proposed', at: new Date().toISOString(), by: '山本', decisionId: 'y-1', projectId: P, topicKey: 'topic.値引き', label: '値引き', value: { type: 'text', text: '1割まで認める' }, sources: [], reason: { text: '競合が下げたため' }, origin: 'person' });
    expect(await post('/decide', [['id', 'y-1'], ['do', 'reject'], ['note', '利益が残らない']])).toContain('却下しました');
    expect(await get(`/project?view=${encodeURIComponent(P)}`)).toContain('鈴木のコメント：利益が残らない');
    expect(await call('get_context', { request: 'C社のこれまでの経緯は？', project: P })).toContain('却下した人のコメント（社内向け）：利益が残らない');

    writeEvent(root, { v: 1, type: 'rejected', at: new Date().toISOString(), by: '佐藤', decisionId: idOf('議事録の期限'), note: '当日中に送りたい' });
    const html = await get('/');
    expect(html).toContain('あなたが出して、却下された候補');
    expect(html).toContain('理由：当日中に送りたい');
    expect(html).not.toContain('利益が残らない'); // 山本's, not this person's
  }, 60000);

  test('まとめて承認：コメントが空でも全部承認し、書けば選んだ候補すべてに付く', async () => {
    const add = (n: number, reason?: string) => writeEvent(root, { v: 1, type: 'proposed', at: new Date().toISOString(), by: '山本', decisionId: `b-${n}`, projectId: P, topicKey: `topic.b${n}`, label: `まとめ${n}`, value: { type: 'text', text: `内容${n}` }, sources: [], origin: 'ai', ...(reason ? { reason: { text: reason } } : {}) });
    add(1, '理由あり'); add(2); add(3); add(4);
    expect(await post('/decide-all', [['do', 'approve'], ['id', 'b-1'], ['id', 'b-2']])).toContain('2件を承認しました。');
    expect(await post('/decide-all', [['do', 'approve'], ['note', '定例で確かめた'], ['id', 'b-3'], ['id', 'b-4']])).toContain('2件を承認しました。');
    expect(events('approved').filter(e => e.note === '定例で確かめた').map(e => e.decisionId)).toEqual(['b-3', 'b-4']);
  }, 60000);
});

test('前の版が書いた記録はそのまま読め、前の版で読んだ手元の記録は一度読み直してコメントを拾う', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'coheads-note-old-'));
  writeEvent(dir, { v: 1, type: 'proposed', at: '2026-12-01T00:00:00.000Z', by: 'suzuki', decisionId: 'o-1', projectId: 'a-sha', topicKey: 'topic.x', label: 'x', value: { type: 'text', text: 'y' }, sources: [] });
  writeEvent(dir, { v: 1, type: 'approved', at: '2026-12-01T00:00:01.000Z', by: 'suzuki', decisionId: 'o-1' });
  writeEvent(dir, { v: 1, type: 'proposed', at: '2026-12-02T00:00:00.000Z', by: 'suzuki', decisionId: 'o-2', projectId: 'a-sha', topicKey: 'topic.z', label: 'z', value: { type: 'text', text: 'w' }, sources: [], origin: 'ai' });
  writeEvent(dir, { v: 1, type: 'approved', at: '2026-12-02T00:00:01.000Z', by: 'suzuki', decisionId: 'o-2', note: 'よい' });
  const db = await connect();
  try {
    await reset(db);
    await seedBase(db);
    expect((await syncSharedLedger(db, dir, ['a-sha'], 'suzuki')).refused).toEqual([]);
    const of = async (id: string) => (await decisionsFor(db, 'a-sha')).find(d => d.id === id)!;
    expect(await of('o-1')).toMatchObject({ status: 'approved', origin: undefined, outcomeNote: undefined });
    expect(await of('o-2')).toMatchObject({ status: 'approved', origin: 'ai', outcomeNote: 'よい' });
    // As an earlier version leaves the store: no comment kept, no mark that it was read this way.
    await db.exec(`update decisions set outcome_note = null, origin = null; delete from shared_replay_format`);
    expect((await syncSharedLedger(db, dir, ['a-sha'], 'suzuki')).applied).toBe(4);
    expect((await of('o-2')).outcomeNote).toBe('よい');
    expect((await syncSharedLedger(db, dir, ['a-sha'], 'suzuki')).applied).toBe(0); // once only
  } finally { await db.close(); }
}, 30000);
