// The second brain (SC-37): one-line notes kept at once, found by meaning, and marked 「旧い」 when the ledger has moved on.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect, reset, type Db } from '../src/db';
import { FolderAdapter } from '../src/adapters/folder';
import { approve, expire, propose } from '../src/ledger';
import { grant } from '../src/permissions';
import { renderMemory, searchMemory } from '../src/memory';
import type { Embedder } from '../src/embed';

// A stand-in for the model: one dimension per idea, so "OpenAI のアプリ" lands near "ChatGPT" without sharing a word.
const IDEAS = [['ChatGPT', 'OpenAI', 'タブ'], ['価格', '金額', '円', '見積'], ['散歩', '色', '画面'], ['評価', '検証', 'L2', '3回']];
let embedCalls = 0;
const fake: Embedder = {
  id: 'fake', sameTopic: 0.8, sameTopicCentered: 0.5,
  embed: async texts => texts.map(t => { embedCalls++; return Float32Array.from(IDEAS.map(ws => ws.filter(w => t.includes(w)).length)); }),
};

const P = 'Coheads開発';
const root = mkdtempSync(join(tmpdir(), 'coheads-memory-'));
const by = { type: 'user' as const, id: 'Hiroto' };
let db: Db;
const note = (name: string, date: string, title: string, body: string) =>
  writeFileSync(join(root, P, name), `---\ntitle: ${title}\ndate: ${date}\n---\n# ${title}\n\n${body}\n`);

beforeAll(async () => {
  mkdirSync(join(root, P));
  note('2026-11-28-メモ-ChatGPT.md', '2026-11-28', '［思いつき］ChatGPT 用のタブを作る', 'ChatGPT 用のタブを承認ページに作る予定。');
  note('2026-12-01-メモ-ChatGPT2.md', '2026-12-01', '［学び］ChatGPT のふつうのチャット', 'ChatGPT のふつうのチャットはツールを使えなかった。タブは今は作らない。');
  note('2026-11-20-見積.md', '2026-11-20', '見積のメモ', '見積の価格は月額100,000円（税別）。');
  note('2026-11-29-メモ-散歩.md', '2026-11-29', '［思いつき］散歩で', '散歩していて、承認ページの画面の色を変えたいと思った。');
  db = await connect();
  await reset(db);
  await db.query(`insert into workspaces values ('local', 'personal', 'self')`);
  await db.query(`insert into projects values ($1, 'local', $1, $2::text[], 'internal')`, [P, []]);
  await grant(db, { subject: { type: 'user', id: 'Hiroto' }, relation: 'member', resource: { type: 'project', id: P } });
  await grant(db, { subject: { type: 'user', id: 'Hiroto' }, relation: 'approver', resource: { type: 'project', id: P } });
  await new FolderAdapter(db, root, { [P]: P }, { prefixIds: true }).ingest();
  const ok = async (input: Parameters<typeof propose>[1], at: string) => approve(db, (await propose(db, input)).id, 'Hiroto', new Date(at));
  const text = (label: string, t: string, validFrom: string) => ({ projectId: P, topicKey: `topic.${label}`, label, value: { type: 'text' as const, text: t }, validFrom, sources: [], by });
  await ok(text('ChatGPT 対応', '承認ページに ChatGPT 用のタブを作る', '2026-11-29'), '2026-11-29T12:00:00+09:00');
  await ok(text('ChatGPT 対応', 'ChatGPT 用のタブは今は作らない。ふつうのチャットはほかの AI に貼るでいく', '2026-11-30'), '2026-11-30T12:00:00+09:00');
  const price = (amount: number, validFrom: string) => ({ projectId: P, topicKey: 'proposal.price', label: '提案価格', value: { type: 'money' as const, amount, currency: 'JPY', period: 'monthly' as const, tax: 'excluded' as const }, validFrom, sources: [], by });
  await ok(price(100000, '2026-11-01'), '2026-11-01T12:00:00+09:00');
  await ok(price(120000, '2026-11-24'), '2026-11-24T12:00:00+09:00');
});
afterAll(async () => { await db.close(); });

const search = (query: string, e: Embedder | null = fake) => searchMemory(db, { query, projectIds: [P], ceiling: 'internal', asOf: '2026-12-02' }, e);

describe('意味で探す', () => {
  test('言葉が違っても意味で見つかる。決め事より前の同じ件のメモには［旧い］と今の決め事が付く', async () => {
    const m = await search('OpenAI のアプリへの対応はどうする？');
    expect(m.byMeaning).toBe(true);
    const old = m.hits.find(h => h.title.includes('タブを作る'))!;
    expect(old).toBeDefined();
    expect(old.old.join()).toContain('今は作らない');
    expect(old.current[0]).toMatchObject({ label: 'ChatGPT 対応', decidedOn: '2026-11-30' });
    // Written after the decision: found, not marked.
    expect(m.hits.find(h => h.title.includes('ふつうのチャット'))!.old).toEqual([]);
    const text = renderMemory(m);
    expect(text).toContain('［旧い］［思いつき］ChatGPT 用のタブを作る');
    expect(text).toContain('※ 旧い：');
    expect(text).toContain('このメモ（11/28）のあと');
    expect(text.replaceAll(P, '')).not.toMatch(/Coheads|台帳|search_memory/);
  });

  test('現行でない金額を書いた資料には、現行の金額を添えて［旧い］が付く。関係のないメモには付かない', async () => {
    const m = await search('お客さんに出す金額');
    const quote = m.hits.find(h => h.title === '見積のメモ')!;
    expect(quote.old.join()).toContain('現行は月額120,000円');
    const walk = (await search('散歩で思いついたこと')).hits.find(h => h.title.includes('散歩'))!;
    expect(walk.old).toEqual([]);
  });

  test('ベクトルは保存して使い回す（同じ資料をもう一度ベクトルにしない）', async () => {
    await search('画面の色');
    const before = embedCalls;
    await search('画面の色');
    const rows = await db.query<{ n: number }>('select count(*)::int as n from memory_vectors');
    expect(rows[0].n).toBe(4);
    expect(embedCalls - before).toBeLessThanOrEqual(1 + 4); // the query and the decisions, not the documents
  });

  test('モデルがまだないときは、言葉の一致で探して、そう伝える。印は同じ規則で付く', async () => {
    const m = await search('ChatGPT のタブ', null);
    expect(m.byMeaning).toBe(false);
    expect(renderMemory(m)).toContain('言葉の一致で探した');
    expect(m.hits.find(h => h.title.includes('タブを作る'))!.old.length).toBe(1);
  });

  test('見られない案件からは探さない', async () => {
    expect((await searchMemory(db, { query: 'ChatGPT', projectIds: [], ceiling: 'internal' }, fake)).hits).toEqual([]);
  });
});

describe('ひとことメモ（MCP）', () => {
  test('確認なしで、すぐ案件のフォルダに日付つきで残り、探すと見つかる', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'coheads-jot-'));
    mkdirSync(join(folder, P));
    const transport = new StdioClientTransport({
      command: process.execPath, args: ['run', join(import.meta.dir, '..', 'src', 'mcp.ts')],
      env: { ...process.env, SB_FOLDER: folder, SB_USER: 'Hiroto', SB_DATA_DIR: join(mkdtempSync(join(tmpdir(), 'coheads-jot-data-')), 'd'), SB_APPROVAL_PAGE: '0', SB_EMBED: 'off' } as Record<string, string>,
    });
    const client = new Client({ name: 'test', version: '0' });
    await client.connect(transport);
    try {
      const names = (await client.listTools()).tools.map(t => t.name);
      expect(names).toEqual(expect.arrayContaining(['jot', 'search_memory']));
      const r: any = await client.callTool({ name: 'jot', arguments: { text: 'ベクトル検索は WASM 版なら拡張機能に入る', kind: '学び' } });
      expect(r.content[0].text).toMatch(/^残しました：Coheads開発\/\d{4}-\d{2}-\d{2}-メモ-学び-ベクトル検索は WASM 版なら拡張機能に入る\.md。決め事ではありません。$/);
      const file = readdirSync(join(folder, P)).find(n => n.includes('学び'))!;
      expect(readFileSync(join(folder, P, file), 'utf8')).toContain('ベクトル検索は WASM 版なら拡張機能に入る');
      const s: any = await client.callTool({ name: 'search_memory', arguments: { query: 'WASM 版' } });
      expect(s.content[0].text).toContain('［学び］ベクトル検索は WASM 版');
    } finally { await client.close(); }
  }, 60000);
});

describe('置き換えなしで終わった決め事（#10）', () => {
  test('終わる前に書いた同じ件のメモには［旧い］と「終わった」が付く。今の決め事は付かない', async () => {
    note('2026-11-25-メモ-評価.md', '2026-11-25', '［学び］評価の回数', 'L2 の評価は3回ずつ回す。');
    await new FolderAdapter(db, root, { [P]: P }, { prefixIds: true }).ingest();
    const d = await propose(db, { projectId: P, topicKey: 'eval.runs', label: '評価の回数', value: { type: 'text', text: 'L2 の評価は3回ずつ' }, validFrom: '2026-11-26', sources: [], by });
    await approve(db, d.id, 'Hiroto', new Date('2026-11-26T12:00:00+09:00'));
    await expire(db, d.id, 'Hiroto', '2026-12-01');
    const hit = (await search('L2 の評価は何回？')).hits.find(h => h.title.includes('評価の回数'))!;
    expect(hit.old).toEqual(['このメモにある「評価の回数：L2 の評価は3回ずつ」は、12/1で終わった（置き換える決め事はなく、今はこの決め事はない）']);
    expect(hit.current).toEqual([]);
  });
});

describe('同じ分野のメモと決め事（#72）', () => {
  // Everything in this project shares the field (the constant 12), so plain similarity is high for every pair (0.8 and up).
  const IDEAS2 = [['会場', '会議室'], ['定員', '名'], ['昼休み', '昼食'], ['講師'], ['予算', '万円'], ['アンケート'], ['資料'], ['懇親会']];
  const field: Embedder = {
    id: 'field', sameTopic: 0.8, sameTopicCentered: 0.15,
    embed: async texts => texts.map(t => Float32Array.from([12, ...IDEAS2.map(ws => 3 * ws.filter(w => t.includes(w)).length)])),
  };
  const Q = '新人研修';
  test('同じ件の後の決め事にだけ［旧い］が付く。同じ分野というだけの決め事は付かない', async () => {
    const r2 = mkdtempSync(join(tmpdir(), 'coheads-field-'));
    mkdirSync(join(r2, Q));
    const memo = (name: string, text: string) => writeFileSync(join(r2, Q, `2026-12-05-メモ-${name}.md`), `---\ntitle: ［メモ］${text}\ndate: 2026-12-05\n---\n# ［メモ］${text}\n\n${text}\n`);
    memo('会場', '会場は本社の会議室か、貸し会議室で迷っている');
    memo('定員', '定員は40名くらいにしたい');
    memo('昼休み', '去年の新人から、昼休みと昼食の時間が短いという声があった');
    memo('予算', '費用は70万円に収めたい');
    memo('アンケート', 'アンケートは紙で配る');
    memo('資料', '資料は共有フォルダに置く');
    memo('懇親会', '初日の夜に懇親会を入れたい');
    await db.query(`insert into projects values ($1, 'local', $1, $2::text[], 'internal')`, [Q, []]);
    await grant(db, { subject: { type: 'user', id: 'Hiroto' }, relation: 'approver', resource: { type: 'project', id: Q } });
    await new FolderAdapter(db, r2, { [Q]: Q }, { prefixIds: true }).ingest();
    for (const [label, t] of [['会場', '本社5階の大会議室'], ['定員', '1回30名まで'], ['講師', '先輩社員が担当する'], ['予算の上限', '総額80万円まで']]) {
      const d = await propose(db, { projectId: Q, topicKey: `topic.${label}`, label, value: { type: 'text', text: t }, validFrom: '2026-12-10', sources: [], by });
      await approve(db, d.id, 'Hiroto', new Date('2026-12-10T12:00:00+09:00'));
    }
    const marks = async (query: string) => {
      const h = (await searchMemory(db, { query, projectIds: [Q], ceiling: 'internal', asOf: '2026-12-20' }, field)).hits.find(x => x.title.includes(query))!;
      return h.current.map(c => c.label);
    };
    expect(await marks('会場は本社の会議室')).toEqual(['会場']);
    expect(await marks('定員は40名')).toEqual(['定員']);
    expect(await marks('費用は70万円')).toEqual(['予算の上限']);
    expect(await marks('昼休みと昼食')).toEqual([]);
  });
});

describe('メモの決まった行は、意味の近さに入れない（#76）', () => {
  test('残した人と「このメモは記録で…」の行、見出しを除いて、中身とタイトルだけで比べる', async () => {
    const { passage } = await import('../src/memory');
    const { noteText } = await import('../src/notes');
    const text = noteText({ projectId: 'p', title: '［メモ］定員は40名くらい', body: '定員は40名くらい', by: 'Claude', date: '2026-12-08' });
    const body = text.replace(/^---[\s\S]*?---\n/, '');
    const p = passage({ title: '［メモ］定員は40名くらい', body });
    expect(p).toBe('［メモ］定員は40名くらい\n定員は40名くらい');
    expect(p).not.toContain('承認');
  });
});

describe('言葉の一致が数文字だけのときは、意味の一致を押し下げない（#13）', () => {
  test('質問と2文字だけ重なる資料より、言葉は違っても意味の近い資料を先に出す', async () => {
    const Q = '研修';
    mkdirSync(join(root, Q));
    writeFileSync(join(root, Q, '2026-11-02-会場.md'), '---\ntitle: 会場\ndate: 2026-11-02\n---\n# 会場\n\n大会議室を使う。\n');
    writeFileSync(join(root, Q, '2026-11-03-事務所.md'), '---\ntitle: 移転\ndate: 2026-11-03\n---\n# 移転\n\n事務所は駅前に移る。\n');
    await db.query(`insert into projects values ($1, 'local', $1, $2::text[], 'internal')`, [Q, []]);
    await new FolderAdapter(db, root, { [P]: P, [Q]: Q }, { prefixIds: true }).ingest();
    const place: Embedder = { id: 'place', sameTopic: 0.8, sameTopicCentered: 0.5,
      embed: async texts => texts.map(t => Float32Array.from([['場所', '会議室'], ['事務所', '駅前']].map(ws => ws.filter(w => t.includes(w)).length))) };
    const top = async (e: Embedder | null) => (await searchMemory(db, { query: '研修の場所はどこ', projectIds: [Q], ceiling: 'internal', limit: 1 }, e)).hits[0]?.title;
    expect(await top(place)).toBe('会場');
    expect(await top(null)).toBe('移転'); // without the model, any shared words are all there is
  });
});
