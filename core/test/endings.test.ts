// Decisions that seem to be over are found and shown with the grounds; only a person ends them (SC-55).
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { conditional, writtenDue } from '../src/endings';
import { writeEvent } from '../src/sharedLedger';

describe('書かれている日', () => {
  test('する日・期限を読み、年がなければ決めた日以降で最初の日にする', () => {
    expect(writtenDue('12/8 に、12/1〜12/7 の記録をまとめて報告する。', '2025-12-01')?.date).toBe('2025-12-08');
    expect(writtenDue('1月15日までに見積を出す', '2025-12-20')?.date).toBe('2026-01-15');
    expect(writtenDue('2025-12-31まで割引する', '2025-12-01')?.date).toBe('2025-12-31');
  });
  test('済んだこと、始まりの日、範囲、ない日付は読まない', () => {
    for (const t of ['11/28に「開発中」として公開した。', '12/8から有効にする', '12/8に開始し、毎週続ける', '記録は 12/1〜12/7 の分を使う', '2/31までに出す', '月2回出す']) {
      expect(writtenDue(t, '2025-12-01')).toBeUndefined();
    }
  });
});

test('条件つきの決定：何かを待つものと当面のものだけ。上限や話題としての「まで」「保留」は入れない', () => {
  const c = (text: string) => conditional({ label: '件', value: { type: 'text', text } } as any);
  for (const t of ['修正が完了するまで統合を保留する。', '当面は案Cで運用する。', '停止の余裕は暫定で100円とする。', '呼べるようになるまで貼る形でいく。']) expect(c(t)).toBe(true);
  for (const t of ['短い値（30字まで）だけにする。', '初期版は要約の生成までとする。', '判断保留が適切な場面を含める。', '月2回出す。']) expect(c(t)).toBe(false);
});

const root = mkdtempSync(join(tmpdir(), 'coheads-end-'));
const P = '架空プロダクト';
const port = 24900 + Math.floor(Math.random() * 400);
const base = `http://127.0.0.1:${port}`;
const client = new Client({ name: 'test', version: '0' });
const call = async (name: string, args: Record<string, unknown>) => ((await client.callTool({ name, arguments: args })) as any).content[0].text as string;
const events = () => readdirSync(join(root, '.coheads', 'events')).map(f => JSON.parse(readFileSync(join(root, '.coheads', 'events', f), 'utf8')));
const pack = () => call('get_context', { request: 'この案件の決め事は？', project: P });
let token = '';
const page = async () => { const t = await (await fetch(`${base}/`)).text(); token = /name="t" value="([0-9a-f]+)"/.exec(t)?.[1] ?? token; return t; };
const press = async (id: string, action: string, date = '') =>
  (await fetch(`${base}/end-decide`, { method: 'POST', body: new URLSearchParams({ t: token, id, do: action, date }) })).text();

beforeAll(async () => {
  mkdirSync(join(root, P));
  writeFileSync(join(root, P, '2025-12-05-定例.md'), '---\ntitle: 定例の記録\ndate: 2025-12-05\n---\n修正が済み、保留を解いた。\n');
  const put = (id: string, label: string, text: string) => {
    writeEvent(root, { v: 1, type: 'proposed', at: '2025-12-01T00:00:00.000Z', by: 'Hiroto', decisionId: id, projectId: P, topicKey: `topic.${label}`, label, value: { type: 'text', text }, sources: [] });
    writeEvent(root, { v: 1, type: 'approved', at: '2025-12-01T00:00:01.000Z', by: 'Hiroto', decisionId: id });
  };
  put('hold', '統合の保留', '修正が済むまで統合を保留する。');
  put('report', '1週間の報告', '12/8 に数をまとめて報告する。');
  put('rule', '出す回数', '月2回出す');
  // Its own store, also when the suite runs on one PostgreSQL server: the project made here must not reach other tests.
  const own: Record<string, string | undefined> = { ...process.env };
  delete own.SB_DATABASE_URL; delete own.SB_ENGINE;
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: ['run', join(import.meta.dir, '..', 'src', 'mcp.ts')],
    env: { ...own, SB_FOLDER: root, SB_USER: 'Hiroto', SB_DATA_DIR: join(mkdtempSync(join(tmpdir(), 'coheads-end-data-')), 'd'), SB_APPROVAL_PORT: String(port), SB_EMBED: 'off' } as Record<string, string>,
  }));
  for (let i = 0; i < 50; i++) { try { await page(); break; } catch { await Bun.sleep(100); } }
}, 30000);
afterAll(async () => { await client.close(); });

describe('知らせてから、人が決める', () => {
  test('日を過ぎた決定はそのまま出て、条件つきの決定は AI に名前が渡る', async () => {
    const html = await page();
    expect(html).toContain('終わっていそうな決定（1件）');
    expect(html).toContain('書かれている日（2025-12-08）を過ぎています');
    const text = await pack();
    expect(text).toContain('- 1週間の報告：書かれている日（2025-12-08）を過ぎている');
    expect(text).toMatch(/期限や条件つきの現行の決定[^\n]*\n- 統合の保留\n/);
  }, 30000);

  test('根拠がない、資料にない文、ない決定は記録しない', async () => {
    const before = events().length;
    expect(await call('suggest_end', { project: P, label: '統合の保留', source: '', quote: '' })).toStartWith('記録していません');
    expect(await call('suggest_end', { project: P, label: '統合の保留', source: 'doc:no-such', quote: 'x' })).toStartWith('記録していません');
    expect(await call('suggest_end', { project: P, label: 'ない決定', source: '定例', quote: '済んだ' })).toContain('当たる現行の決定がありません');
    expect(events().length).toBe(before);
  }, 30000);

  test('知らせても現行のまま。「まだ続いている」なら、同じ根拠ではもう出ない', async () => {
    const args = { project: P, label: '統合の保留', source: '定例', quote: '修正が済んだ' };
    expect(await call('suggest_end', args)).toContain('まだ現行のままです');
    expect(await pack()).toContain('- 統合の保留：終わったとの記録があり、人の確認待ち（定例：修正が済んだ）');
    expect(await page()).toContain('根拠：定例「修正が済んだ」');
    expect(await press('hold', 'keep')).toContain('まだ続いていると記録しました');
    expect(await press('report', 'keep')).toContain('まだ続いていると記録しました');
    expect(await page()).not.toContain('終わっていそうな決定（');
    expect(await call('suggest_end', args)).toContain('「まだ続いている」と答えています');
  }, 30000);

  test('別の根拠ならまた出て、「終わらせる」を押すと終わり、経緯に根拠が残る', async () => {
    await call('suggest_end', { project: P, label: '統合の保留', source: 'PR #12', quote: '統合済み', ended_on: '2025-12-05' });
    expect(events().some(e => e.type === 'expired')).toBe(false);
    expect(await page()).toContain('value="2025-12-05"');
    expect(await press('hold', 'end', '2025-12-05')).toContain('2025-12-05から無効にしました');
    expect(events().filter(e => e.type === 'expired')).toMatchObject([{ decisionId: 'hold', by: 'Hiroto', validTo: '2025-12-05' }]);
    expect(await call('get_context', { request: 'これまでの経緯は？', project: P })).toContain('終わった根拠：PR #12「統合済み」');
    expect(await page()).not.toContain('終わっていそうな決定（');
  }, 30000);
});
