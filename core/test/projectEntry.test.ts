// Getting a new project into Coheads from an AI (SC-51): make the project, register several candidates in one call, keep
// the day it was decided apart from the day it starts to apply.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { severalDecisions } from '../src/oneDecision';
import { createProject } from '../src/projects';
import { writeEvent } from '../src/sharedLedger';

const root = mkdtempSync(join(tmpdir(), 'coheads-entry-'));
const client = new Client({ name: 'test', version: '0' });
const call = async (name: string, args: Record<string, unknown>) => ((await client.callTool({ name, arguments: args })) as any).content[0].text as string;
const events = () => {
  const dir = join(root, '.coheads', 'events');
  return (existsSync(dir) ? readdirSync(dir).sort() : []).map(n => JSON.parse(readFileSync(join(dir, n), 'utf8'))).filter(e => e.type === 'proposed');
};
const P = '架空プロダクト';

beforeAll(async () => {
  mkdirSync(join(root, '連載・記事'));
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: ['run', join(import.meta.dir, '..', 'src', 'mcp.ts')],
    env: { ...process.env, SB_FOLDER: root, SB_USER: 'Hiroto', SB_DATA_DIR: join(mkdtempSync(join(tmpdir(), 'coheads-entry-data-')), 'd'), SB_APPROVAL_PAGE: '0', SB_EMBED: 'off' } as Record<string, string>,
  }));
}, 30000);
afterAll(async () => { await client.close(); });

describe('新しい案件を AI から始める', () => {
  test('案件がなければ作り方を返し、作るとすぐ候補を登録できる', async () => {
    expect(await call('propose_decision', { project: P, label: '評価基準', text: '暫定のままにする' })).toContain('create_project');
    expect(await call('create_project', { name: P })).toStartWith(`案件「${P}」を作りました`);
    expect(existsSync(join(root, P))).toBe(true);
    expect(await call('create_project', { name: ` ${P} ` })).toContain('もうあります');
    expect(await call('get_context', { request: '決め事は？', project: P })).toContain(`案件：${P}`);
  }, 30000);

  test('まとめて登録しても、1つずつ別々の候補になる。だめな1件はほかを止めない', async () => {
    const text = await call('propose_decisions', { project: P, candidates: [
      { label: 'PO/QAの分担', text: '受入の判定はPO/QAが行う', source: '12/20 の会話', quote: '受入の判定は PO/QA で', decided_on: '2026-12-10' },
      { label: '進め方', text: '価格は12万円とし、納期は3月末とする' },
      { label: '評価基準', text: '暫定のままにする', source: '12/20 の会話', quote: '評価基準は暫定のままで', decided_on: '2026-12-10', valid_from: '2026-12-20' },
      { label: '日付の間違い', text: 'なにか', valid_from: '2026-02-31' },
    ] });
    expect(text).toStartWith('4件のうち2件を、別々の候補として登録しました。');
    expect(text).toMatch(/- 進め方：記録していません。1件の候補に複数の決め事/);
    expect(text).toMatch(/- 日付の間違い：記録していません。valid_from の「2026-02-31」/);
    expect(events().map(e => [e.label, e.decidedOn, e.validFrom])).toEqual([['PO/QAの分担', '2026-12-10', undefined], ['評価基準', '2026-12-10', '2026-12-20']]);
  }, 30000);

  test('同じ候補を出し直しても、二重に記録しない', async () => {
    expect(await call('propose_decision', { project: P, label: '評価基準', text: '暫定のままにする', source: '12/20 の会話', quote: '評価基準は暫定のままで' })).toContain('すでに同じ内容の候補');
    expect(events()).toHaveLength(2);
  }, 30000);

  test('承認されると、決めた日と、いつから有効かを分けて AI に渡す', async () => {
    const id = events().find(e => e.label === '評価基準').decisionId;
    writeEvent(root, { v: 1, type: 'approved', at: new Date().toISOString(), by: 'Hiroto', decisionId: id });
    expect(await call('get_context', { request: 'これまでの経緯は？', project: P })).toContain('評価基準：暫定のままにする／2026-12-10に決定、2026-12-20から有効');
  }, 30000);

  test('案件のフォルダより先に届いた記録も、フォルダが来たら出る', async () => {
    writeEvent(root, { v: 1, type: 'proposed', at: new Date().toISOString(), by: '鈴木', decisionId: 'late', projectId: 'あとの案件', topicKey: 'topic.名前', label: '名前', value: { type: 'text', text: '仮の名前で進める' }, sources: [] });
    expect(await call('get_context', { request: 'x', project: 'あとの案件' })).toContain('という案件はありません');
    mkdirSync(join(root, 'あとの案件'));
    expect(await call('get_context', { request: 'x', project: 'あとの案件' })).toContain('仮の名前で進める');
  }, 30000);
});

test('略語・日付の「/」は1つの決め事、別々の決め事を並べた「／」は今までどおり断る', () => {
  expect(severalDecisions('PO/QAの分担', '受入の判定はPO/QAが行う')).toBeUndefined();
  expect(severalDecisions('対応する端末', 'iOS/Androidの両方に対応する。12/20から始める')).toBeUndefined();
  expect(severalDecisions('価格／納期', '12万円、3月末')).toContain('題に「／」');
  expect(severalDecisions('進め方', '価格は12万円にする/納期は3月末にする')).toContain('「／」');
});

test('案件の名前：フォルダに使えない名前と、案件にならない名前は作らない', () => {
  const dir = mkdtempSync(join(tmpdir(), 'coheads-newproject-'));
  for (const bad of ['', '  ', 'a/b', '..', '../外', '.隠し', '_控え', 'a:b', 'CON', 'あ'.repeat(61)]) expect(createProject(dir, bad, [])).toHaveProperty('error');
  expect(readdirSync(dir)).toEqual([]);
  expect(createProject(dir, 'Project  X', [])).toEqual({ id: 'Project X' });
  expect(createProject(dir, 'project x', ['Project X'])).toMatchObject({ exists: 'Project X' });
});
