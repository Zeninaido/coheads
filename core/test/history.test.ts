// "A社とはこれまでどういう経緯？" (S22): decisions and documents in date order, only when the request asks for it.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { connect, reset, type Db } from '../src/db';
import type { FolderAdapter } from '../src/adapters/folder';
import { buildContextPack } from '../src/contextPack';
import { asksForHistory, keyLines, projectHistory } from '../src/history';
import { approve, decisionsFor, propose, reject } from '../src/ledger';
import { renderCopyText } from '../src/renderers/copyText';
import { seedBase, seedPriceHistory } from '../src/seed';

const dest = { id: 'claude-desktop', ceiling: 'confidential' as const };
let db: Db;
let folder: FolderAdapter;
const ask = (query: string) => buildContextPack(db, [folder], { userId: 'suzuki', query, destination: dest, asOf: '2026-11-30' });

beforeAll(async () => {
  db = await connect();
  await reset(db);
  folder = await seedBase(db);
  await seedPriceHistory(db, { approve120: true });
});
afterAll(async () => { await db.close(); });

describe('経緯の依頼を見分ける', () => {
  test('経緯・これまで・引き継ぎなどの依頼だけ', () => {
    for (const q of ['A社とはこれまでどういう経緯？', 'A社の件を引き継ぐので背景を教えて', 'A社案件の今までの流れをまとめて', 'A社の履歴']) expect(asksForHistory(q)).toBe(true);
    for (const q of ['A社に送る見積のメールを書いて', 'A社の価格はいくら？', '田中さんに送る見積']) expect(asksForHistory(q)).toBe(false);
  });
});

describe('資料の要点の行', () => {
  test('決定・理由・未確定の行を拾い、見出しと「承認者：」などの事務の行は除く', () => {
    const body = '# 担当変更の連絡\n- 案件：A社\n- 決定：担当を山本に引き継ぐ。\n- 理由：鈴木がB社専任となるため。\n- 承認者：佐藤\n- 次回は12月。';
    expect(keyLines(body)).toEqual(['決定：担当を山本に引き継ぐ。', '理由：鈴木がB社専任となるため。']);
  });
  test('多くても3行まで、長い行は縮める', () => {
    expect(keyLines(['決定：a', '決定：b', '決定：c', '決定：d'].join('\n'))).toHaveLength(3);
    expect(keyLines('決定：' + 'あ'.repeat(200))[0].endsWith('…')).toBe(true);
  });
});

describe('これまでの経緯（S22）', () => {
  test('経緯を聞かれたときだけ、決定と資料を古い順に並べて返す', async () => {
    expect((await ask('A社に送る見積のメールを書いて')).history).toBeUndefined();
    const pack = await ask('A社とはこれまでどういう経緯？');
    const h = pack.history!;
    expect(h.omitted).toBe(0);
    const dates = h.entries.map(e => e.date);
    expect([...dates].sort()).toEqual(dates);
    // The two price decisions: 100,000 (approved 10/28, replaced) and 120,000 (approved 11/24).
    const decisions = h.entries.filter(e => e.kind === 'decision');
    expect(decisions.map(e => [e.date, e.text])).toEqual([
      ['2026-10-28', 'チームの決定（提案価格）：月額100,000円（税別）（satoが承認、2026-10-28から有効）（2026-11-24に、後の決定で置き換え）'],
      ['2026-11-24', 'チームの決定（提案価格）：月額120,000円（税別）（satoが承認、2026-11-24から有効）'],
    ]);
    // Every A社 document, by its own date; on the same day the decision comes first.
    expect(h.entries.filter(e => e.kind === 'document').map(e => e.date)).toEqual(['2026-10-20', '2026-10-28', '2026-11-18', '2026-11-24', '2026-11-25']);
    expect(h.entries.findIndex(e => e.kind === 'decision' && e.date === '2026-11-24')).toBeLessThan(h.entries.findIndex(e => e.kind === 'document' && e.date === '2026-11-24'));
    const text = renderCopyText(pack);
    expect(text).toContain('■ これまでの経緯（古い順）');
    expect(text).toContain('- 2026-11-18 資料「A社案件 定例会議メモ」：機能追加の要望が増えたため、提案価格を12万円に上げたいという意見が出た。');
    expect(text).not.toContain('B社'); // another project's documents never appear
  });

  test('承認待ちと却下された候補も、決定ではないと分かる形で並ぶ', async () => {
    const waiting = await propose(db, { projectId: 'a-sha', topicKey: 'delivery.date', label: '納期', value: { type: 'text', text: '2027年1月' }, sources: [], by: { type: 'user', id: 'suzuki' }, at: new Date('2026-11-27T10:00:00+09:00') });
    const no = await propose(db, { projectId: 'a-sha', topicKey: 'support.onboarding', label: '導入支援', value: { type: 'text', text: '有償' }, sources: [], by: { type: 'user', id: 'suzuki' }, at: new Date('2026-11-27T11:00:00+09:00') });
    await reject(db, no.id, 'sato');
    const texts = (await ask('A社のこれまでの経緯')).history!.entries.map(e => e.text);
    expect(texts).toContain('承認待ちの候補（納期）：2027年1月（suzukiが記録。まだ決定ではない）');
    expect(texts).toContain('却下された候補（導入支援）：有償（決定にはならなかった）');
    void waiting;
  });

  test('量が多いときは、古い資料を題名だけにし、上限を超えた古いものは数だけ伝える', async () => {
    const all = await decisionsFor(db, 'a-sha');
    const short = await projectHistory(db, 'a-sha', 'confidential', all, { detailedDocs: 2 });
    const docs = short.entries.filter(e => e.kind === 'document');
    expect(docs.filter(e => e.text.includes('：')).map(e => e.date)).toEqual(['2026-11-24', '2026-11-25']); // the newest two keep their lines
    const capped = await projectHistory(db, 'a-sha', 'confidential', all, { maxEntries: 3 });
    expect(capped.entries).toHaveLength(3);
    expect(capped.omitted).toBe(short.entries.length - 3);
    expect(renderCopyText({ ...(await ask('A社の経緯')), history: capped })).toContain(`（これより前に ${capped.omitted} 件。古いものは省いた）`);
  });

  test('出力先の上限を超える資料は入れない', async () => {
    await db.query(`update documents set classification = 'confidential' where id = '2026-11-18-a-weekly'`);
    const pack = await buildContextPack(db, [folder], { userId: 'suzuki', query: 'A社のこれまでの経緯', destination: { id: 'x', ceiling: 'internal' }, asOf: '2026-11-30' });
    expect(pack.history!.entries.some(e => e.source?.docId === 'doc:2026-11-18-a-weekly')).toBe(false);
    await db.query(`update documents set classification = 'internal' where id = '2026-11-18-a-weekly'`);
  });

  test('現行の決定に全文がある決定は、経緯では日付・承認者・短い値だけ（#65）', async () => {
    const long = '導入支援として、初期設定の代行とデータ移行の手伝いを無償で行い、操作説明会を2回開く';
    const d = await propose(db, { projectId: 'a-sha', topicKey: 'support.policy', label: '導入支援の方針', value: { type: 'text', text: long }, sources: [],
      by: { type: 'user', id: 'suzuki' }, at: new Date('2026-11-28T10:00:00+09:00'), reason: { text: '他社が初期費用を無料にしているため' } });
    await approve(db, d.id, 'sato', new Date('2026-11-28T11:00:00+09:00'));
    const pack = await ask('A社のこれまでの経緯');
    const texts = pack.history!.entries.filter(e => e.kind === 'decision').map(e => e.text);
    expect(texts).toContain('チームの決定（導入支援の方針）：内容は現行の決定のとおり（satoが承認、2026-11-28から有効）');
    expect(texts).toContain('チームの決定（提案価格）：月額120,000円（税別）（satoが承認、2026-11-24から有効）');
    // The replaced decision is not under the current ones, so it keeps its value in the history.
    expect(texts[0]).toContain('月額100,000円');
    const text = renderCopyText(pack);
    expect(text.split('他社が初期費用を無料にしているため')).toHaveLength(2); // the reason once, under the current decisions
    expect(text).toContain(long);
  });
});
