// One decision per candidate (#82): a candidate that clearly holds several is not recorded.
import { describe, expect, test } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { severalDecisions } from '../src/oneDecision';

describe('1件に複数の決め事', () => {
  test('箇条書き、「／」で並べた決め事、3つ以上の文、「〜は〜とし、〜は〜とする」を見分ける', () => {
    expect(severalDecisions('連載の方針', '- 月2回出す\n- 1回1500字')).toContain('箇条書き');
    expect(severalDecisions('進め方', '価格は12万円にする／納期は3月末にする')).toContain('「／」');
    expect(severalDecisions('価格／納期', '12万円、3月末')).toContain('題に「／」');
    expect(severalDecisions('名前と表記', '名前は「Coheads」。表記は頭だけ大文字。CoHeadsは使わない。')).toContain('3つの文');
    expect(severalDecisions('条件', '価格は12万円とし、納期は3月末とする')).toContain('〜は〜とし');
  });

  test('1つの決め事は通す（補足の1文、括弧の中の「／」、と を含む題）', () => {
    expect(severalDecisions('Museへのまとめ方', '原稿・投稿文・画像を媒体ごとのフォルダ（note／zenn／sns）にまとめ、一式で渡す。')).toBeUndefined();
    expect(severalDecisions('Museには画像を加工させない', 'Museには画像の切り抜きや加工をさせない。媒体の側で不具合が出たら、止めて知らせてもらう。')).toBeUndefined();
    expect(severalDecisions('出す順番と時期', '出す順番と時期は開発の進み方に合わせ、記録がそろっている回から書く。')).toBeUndefined();
    expect(severalDecisions('提案価格', '')).toBeUndefined();
  });

  test('propose_decision は、複数の決め事が入った候補を記録せず、分けて出し直すよう返す', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'coheads-one-'));
    mkdirSync(join(folder, '開発'));
    // An approved decision that holds three (a・b・c).
    const { writeEvent } = await import('../src/sharedLedger');
    writeEvent(folder, { v: 1, type: 'proposed', at: '2026-11-30T00:00:00.000Z', by: 'Hiroto', decisionId: 'abc', projectId: '開発', topicKey: 'topic.進め方', label: '進め方', value: { type: 'text', text: '月2回出す。1回1500字。図は1枚まで。' }, sources: [] });
    writeEvent(folder, { v: 1, type: 'approved', at: '2026-11-30T00:00:01.000Z', by: 'Hiroto', decisionId: 'abc' });
    const transport = new StdioClientTransport({
      command: process.execPath, args: ['run', join(import.meta.dir, '..', 'src', 'mcp.ts')],
      env: { ...process.env, SB_FOLDER: folder, SB_USER: 'Hiroto', SB_DATA_DIR: join(mkdtempSync(join(tmpdir(), 'coheads-one-data-')), 'd'), SB_APPROVAL_PAGE: '0', SB_EMBED: 'off' } as Record<string, string>,
    });
    const client = new Client({ name: 'test', version: '0' });
    await client.connect(transport);
    const dir = join(folder, '.coheads', 'events');
    const events = () => (existsSync(dir) ? readdirSync(dir) : []).map(n => JSON.parse(readFileSync(join(dir, n), 'utf8'))).filter(e => e.type === 'proposed');
    try {
      const r: any = await client.callTool({ name: 'propose_decision', arguments: { project: '開発', label: '連載の方針', text: '- 月2回出す\n- 1回1500字' } });
      expect(r.content[0].text).toStartWith('記録していません。1件の候補に複数の決め事が入っています（箇条書きで2つの決め事が並んでいる）。');
      expect(r.content[0].text).toContain('分けて出し直してください');
      expect(events()).toHaveLength(1); // only the one written above
      const ok: any = await client.callTool({ name: 'propose_decision', arguments: { project: '開発', label: '連載の頻度', text: '月2回出す', source: '12/20 の会話', quote: '月2回にしよう' } });
      expect(ok.content[0].text).toStartWith('候補として登録しました');
      expect(events()).toHaveLength(2);

      // Changing one part (b) of a decision that holds several, on its own topic, would drop a and c too.
      const same: any = await client.callTool({ name: 'propose_decision', arguments: { project: '開発', label: '進め方', text: '1回2000字', source: '12/20 の会話', quote: '1回2000字にする' } });
      expect(same.content[0].text).toContain('同じ論点の現行の決定「進め方」には、複数の決め事が入っています');
      expect(same.content[0].text).toContain('replaces に「進め方」を入れて');
      const part: any = await client.callTool({ name: 'propose_decision', arguments: { project: '開発', label: '長さ', text: '1回2000字', replaces: ['進め方'], source: '12/20 の会話', quote: '1回2000字にする' } });
      expect(part.content[0].text).toStartWith('候補として登録しました');
      expect(part.content[0].text).toContain('変えないものも、それぞれ replaces を付けた候補にしてください');
      expect(events().map(e => e.label + ':' + JSON.stringify(e.replaces ?? null))).toContain('長さ:["abc"]');
      const unknown: any = await client.callTool({ name: 'propose_decision', arguments: { project: '開発', label: '長さ', text: '1回2000字', replaces: ['ない名前'], source: '12/20 の会話', quote: '1回2000字にする' } });
      expect(unknown.content[0].text).toStartWith('記録していません。replaces の「ない名前」');
    } finally { await client.close(); }
  }, 30000);
});
