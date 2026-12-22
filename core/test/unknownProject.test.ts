// A project name that does not exist must not bring back another project's decisions (SC-50).
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { projectNamed } from '../src/ledger';
import { writeEvent } from '../src/sharedLedger';

const root = mkdtempSync(join(tmpdir(), 'coheads-unknown-'));
const client = new Client({ name: 'test', version: '0' });
const call = async (name: string, args: Record<string, unknown>) => ((await client.callTool({ name, arguments: args })) as any).content[0].text as string;
const proposed = () => readdirSync(join(root, '.coheads', 'events')).length;

beforeAll(async () => {
  mkdirSync(join(root, '連載・記事'));
  mkdirSync(join(root, 'ロボット開発'));
  writeFileSync(join(root, '連載・記事', '2026-12-01-方針.md'), '---\ntitle: 評価基準の記事の方針\ndate: 2026-12-01\n---\n評価基準と開発の段階について、記事に書く順番を決める。\n');
  writeEvent(root, { v: 1, type: 'proposed', at: '2026-12-01T00:00:00.000Z', by: 'Hiroto', decisionId: 'k1', projectId: '連載・記事', topicKey: 'topic.頻度', label: '連載の頻度', value: { type: 'text', text: '月2回出す' }, sources: [] });
  writeEvent(root, { v: 1, type: 'approved', at: '2026-12-01T00:00:01.000Z', by: 'Hiroto', decisionId: 'k1' });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: ['run', join(import.meta.dir, '..', 'src', 'mcp.ts')],
    env: { ...process.env, SB_FOLDER: root, SB_USER: 'Hiroto', SB_DATA_DIR: join(mkdtempSync(join(tmpdir(), 'coheads-unknown-data-')), 'd'), SB_APPROVAL_PAGE: '0', SB_EMBED: 'off' } as Record<string, string>,
  }));
}, 30000);
afterAll(async () => { await client.close(); });

describe('ない案件を指定したとき', () => {
  test('get_context は、別の案件の決定を返さず、その案件はないと返す', async () => {
    // The words match a document of 連載・記事, and the second request even names it.
    for (const request of ['評価基準と開発の段階を教えて', '連載・記事とは別の件で、評価基準を教えて']) {
      const text = await call('get_context', { request, project: '架空プロダクト' });
      expect(text).toContain('「架空プロダクト」という案件はありません');
      expect(text).toContain('ロボット開発、連載・記事');
      expect(text).not.toContain('月2回');
      expect(text).not.toContain('評価基準の記事の方針');
    }
  }, 30000);

  test('search_memory と propose_decision も同じように返し、何も記録しない', async () => {
    const before = proposed();
    expect(await call('search_memory', { query: '評価基準', project: '架空プロダクト' })).toContain('「架空プロダクト」という案件はありません');
    expect(await call('propose_decision', { project: '架空プロダクト', label: '評価基準', text: '暫定のままにする' })).toStartWith('記録していません。「架空プロダクト」という案件はありません');
    expect(proposed()).toBe(before);
    expect(existsSync(join(root, '架空プロダクト'))).toBe(false);
  }, 30000);

  test('ある案件は、「〜案件」「〜の件」や全角・大文字小文字の違いがあっても見つかる', async () => {
    for (const project of ['連載・記事', '連載・記事案件', '連載・記事の件']) {
      expect(await call('get_context', { request: '決め事は？', project })).toContain('月2回');
    }
    // Without a project, a request that names one works as before.
    expect(await call('get_context', { request: '連載・記事の決め事は？' })).toContain('月2回');
  }, 30000);
});

test('名前の照らし合わせ：一部が同じだけの別の案件にはしない', () => {
  const ps = [{ id: 'a-sha', name: 'A社', aliases: ['エー社'] }, { id: 'Project REALITY', name: 'Project REALITY', aliases: [] }];
  expect(projectNamed(ps, 'エー社案件')?.id).toBe('a-sha');
  expect(projectNamed(ps, 'Ａ社')?.id).toBe('a-sha');
  expect(projectNamed(ps, 'project reality')?.id).toBe('Project REALITY');
  expect(projectNamed(ps, 'AA社')).toBeUndefined();
  expect(projectNamed(ps, 'REALITY')).toBeUndefined();
  expect(projectNamed(ps, '')).toBeUndefined();
});
