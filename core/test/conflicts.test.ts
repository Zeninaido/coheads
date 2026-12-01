// Documents that disagree about a price, before anyone has recorded a decision (a team's first day).
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { connect, reset, type Db } from '../src/db';
import type { FolderAdapter } from '../src/adapters/folder';
import { buildContextPack } from '../src/contextPack';
import { renderCopyText } from '../src/renderers/copyText';
import { seedBase, seedPriceHistory } from '../src/seed';

const dest = { id: 'claude-desktop', ceiling: 'confidential' as const };
let db: Db;
let folder: FolderAdapter;
const ask = () => buildContextPack(db, [folder], { userId: 'suzuki', query: 'A社の田中さんに送る見積メールを書いて', destination: dest, asOf: '2026-11-26' });

beforeAll(async () => {
  db = await connect();
  await reset(db);
  folder = await seedBase(db); // documents only; the ledger is empty
});
afterAll(async () => { await db.close(); });

describe('資料どうしの食い違い', () => {
  test('候補の下書き：決定の行から課金の単位を読む', async () => {
    const { candidateDraft } = await import('../src/conflicts');
    expect(candidateDraft('A社', { amount: 1, docId: 'doc:x', title: 'x', updatedAt: '2026-01-01', line: '月額1円', signal: 'undecided' }, '').period).toBe('monthly');
  });

  test('台帳が空でも、10万円と12万円が両方あることをAIに伝える', async () => {
    const pack = await ask();
    expect(pack.current).toEqual([]);
    const c = pack.conflicts?.[0];
    expect(c?.values.map(v => v.amount).sort()).toEqual([100000, 120000]);
    expect(c?.latest.amount).toBe(120000);
    expect(c?.latest.signal).toBe('decided');
    const v120 = c!.values.find(v => v.amount === 120000)!;
    expect(v120.mentions.find(m => m.docId === 'doc:2026-11-18-a-weekly')?.signal).toBe('undecided');
    const v100 = c!.values.find(v => v.amount === 100000)!;
    expect(v100.mentions.find(m => m.docId === 'doc:2026-11-24-a-price-approval')?.signal).toBe('old');
    expect(pack.cautions.some(c => c.includes('食い違い') && c.includes('この金額で書いてよい') && c.includes('正式な記録はまだない'))).toBe(true);
    expect(c?.draft).toMatchObject({ amount: 120000, period: 'monthly', tax: 'excluded', validFrom: '2026-11-24', label: '提案価格',
      sourceDocId: 'doc:2026-11-24-a-price-approval', approverInDoc: '佐藤（営業責任者）' });
    const text = renderCopyText(pack);
    expect(text).toContain('→ 候補の下書き');
    expect(text).not.toContain('台帳');
    expect(text).toContain('■ 資料どうしの食い違い');
    expect(text).toContain('100,000円');
  });

  test('決定や承認者を示す資料がなければ、金額を書く前に聞く', async () => {
    await db.query(`update documents set body = replace(body, '承認者：佐藤（営業責任者）', '') where id = '2026-11-24-a-price-approval'`);
    const pack = await ask();
    expect(pack.conflicts?.[0]?.draft?.approverInDoc).toBeUndefined();
    expect(pack.cautions.some(c => c.includes('金額を書く前に、どれで進めるかを利用者に聞く'))).toBe(true);
    await folder.ingest(); // restore the documents
  });

  test('候補を記録した後は、下書きを出さず、承認待ちだと伝える', async () => {
    const { propose } = await import('../src/ledger');
    const c = await propose(db, { projectId: 'a-sha', topicKey: 'proposal.price', label: '提案価格', value: { type: 'money', amount: 120000, currency: 'JPY', period: 'monthly', tax: 'excluded' } as any,
      validFrom: '2026-11-24', sources: [{ adapterId: 'folder', uri: 'doc:2026-11-24-a-price-approval' }], by: { type: 'user', id: 'suzuki' } });
    const pack = await ask();
    expect(pack.conflicts?.[0]?.draft).toBeUndefined();
    expect(pack.cautions.some(x => x.includes('承認待ちの候補として記録済み'))).toBe(true);
    const { reject } = await import('../src/ledger');
    await reject(db, c.id, 'sato');
  });

  test('承認された金額が台帳にあれば、食い違いの節は出さない（決定と注釈で足りる）', async () => {
    await seedPriceHistory(db, { approve120: true });
    const pack = await ask();
    expect(pack.current.map(d => (d.value as any).amount)).toEqual([120000]);
    expect(pack.conflicts).toEqual([]);
    expect(renderCopyText(pack)).not.toContain('食い違い');
  });
});

describe('引用された金額（#29）', () => {
  test('取引先のメールに引用された古い金額は、最も新しい記載にも候補の下書きにもしない', async () => {
    await db.query(
      `insert into documents (id, project_id, adapter_id, uri, title, body, body_norm, updated_at, classification)
       values ('2026-11-27-a-mail', 'a-sha', 'folder', 'a-sha/mail.md', 'A社 田中様からのメール', $1, $1, '2026-11-27', 'internal')`,
      ['- 先日ご提示いただいた月額100,000円（税別）のお見積りで、社内の稟議を進めております。\n> 提案価格：月額100,000円（税別）']);
    const db2 = db;
    const { findMoneyConflicts } = await import('../src/conflicts');
    const [c] = await findMoneyConflicts(db2, 'a-sha', 'confidential', {});
    const quoted = c!.values.find(v => v.amount === 100000)!.mentions.filter(m => m.docId === 'doc:2026-11-27-a-mail');
    expect(quoted.map(m => m.signal)).toEqual(['quoted', 'quoted']);
    expect(c!.latest).toMatchObject({ amount: 120000, docId: 'doc:2026-11-24-a-price-approval', signal: 'decided' });
    expect(c!.draft?.amount).toBe(120000);
    const { signalText } = await import('../src/conflicts');
    expect(signalText('quoted')).toBe('先方などの言葉として引用されている（チームの決定ではない）');
    // With an approved price (earlier tests here approved 120,000), the mail is annotated like any old document.
    expect(renderCopyText(await ask())).toMatch(/A社 田中様からのメール[^\n]*\n[^\n]*\n\s+※ この文書の提案価格100,000円は現行ではない/);
    await db.query(`delete from documents where id = '2026-11-27-a-mail'`);
  });
});

describe('話題ごとの食い違い（#9）', () => {
  test('金額は、書かれた句（なければ上の見出し）の話題で分ける', async () => {
    const { moneyMentions } = await import('../src/conflicts');
    const doc = (body: string) => moneyMentions({ id: 'x', title: 't', updated_at: '2026-11-27', body }, {});
    expect(doc('- 理由：他社が初期費用を無料にしているため。値上げ（月額12万円）の納得感を高める').map(m => m.topic)).toEqual(['price']);
    expect(doc('- 保守サポートは月額20,000円（税別）の案').map(m => m.topic)).toEqual(['maintenance']);
    expect(doc('## 初期費用\n- 見積：300,000円（税別）').map(m => m.topic)).toEqual(['initial']);
    expect(doc('- 提案価格は月額120,000円、初期費用は300,000円').map(m => [m.topic, m.amount])).toEqual([['price', 120000], ['initial', 300000]]);
    expect(doc('- 価格はドル建てで、為替は1ドル150円で計算した').map(m => m.amount)).toEqual([]); // #80
  });

  test('価格と保守料は食い違いにしない。承認された価格があっても、保守料が資料どうしで食い違えば伝える', async () => {
    const add = (id: string, date: string, title: string, body: string) => db.query(
      `insert into documents (id, project_id, adapter_id, uri, title, body, body_norm, updated_at, classification)
       values ($1, 'a-sha', 'folder', $1, $2, $3, $3, $4, 'internal')`, [id, title, body, date]);
    await add('t9-1', '2026-11-27', 'A社 保守サポートの検討メモ', '- 保守サポートは月額20,000円（税別）の案。');
    await add('t9-2', '2026-11-28', 'A社 保守サポートの決定', '- 決定：保守サポートは月額25,000円（税別）とする');
    await add('t9-3', '2026-11-28', 'A社 初期費用', '- 初期費用：300,000円（税別）');
    try {
      const p = await ask();
      expect(p.conflicts!.map(c => c.label)).toEqual(['金額（保守料）']);
      expect(p.conflicts![0].values.map(v => v.amount)).toEqual([25000, 20000]);
      expect(p.conflicts![0].draft).toMatchObject({ label: '保守料', amount: 25000, period: 'monthly' });
      expect(p.cautions.join('\n')).toContain('金額（保守料）について、資料どうしで食い違いがある（25,000円・20,000円）');
      expect(p.cautions.join('\n')).not.toContain('金額（価格・見積）について');
    } finally {
      await db.query(`delete from documents where id like 't9-%'`);
    }
  });
});

describe('日付の食い違い（#9）', () => {
  test('納期・稼働の日付を読む。年のない日付は資料の日より後として読み、会議の日や過去の日は数えない', async () => {
    const { dateMentions } = await import('../src/conflicts');
    const doc = (body: string) => dateMentions({ id: 'x', title: 't', updated_at: '2026-11-20', body }).map(m => [m.topic, m.span.text]);
    expect(doc('- 納期は2027年3月末で合意。')).toEqual([['delivery', '2027年3月末']]);
    expect(doc('- 納期は3月31日。稼働は4月上旬')).toEqual([['delivery', '2027年3月31日'], ['golive', '2027年4月上旬']]);
    expect(doc('- 11月18日の定例で、納期を2027/4/15に延ばす案が出た')).toEqual([['delivery', '2027年4月15日']]);
    expect(doc('- 次回の打ち合わせは12月5日')).toEqual([]);
    expect(doc('- 12月3日の会議で納期を話す')).toEqual([]);
    expect(doc('## 納期\n- 2027年3月末')).toEqual([['delivery', '2027年3月末']]);
    expect(doc('- 納期は先方の稼働日程が決まってから調整する。現時点では未定。')).toEqual([]);
  });

  const add = (id: string, date: string, title: string, body: string) => db.query(
    `insert into documents (id, project_id, adapter_id, uri, title, body, body_norm, updated_at, classification)
     values ($1, 'a-sha', 'folder', $1, $2, $3, $3, $4, 'internal')`, [id, title, body, date]);

  test('3月末と4月15日は食い違い。3月と3月末は食い違いにしない', async () => {
    await add('d9-1', '2026-11-20', 'A社 打ち合わせメモ', '- 納期は2027年3月末で合意。');
    await add('d9-2', '2026-11-27', 'A社 スケジュール案', '- 納期は4月15日の案が出ている。');
    await add('d9-3', '2026-11-21', 'A社 社内メモ', '- 納品は3月中に。');
    try {
      const p = await ask();
      expect(p.dateConflicts!.map(c => c.label)).toEqual(['納期']);
      expect(p.dateConflicts![0].values.map(v => v.span.text)).toEqual(['2027年4月15日', '2027年3月', '2027年3月末']);
      expect(p.dateConflicts![0].latest.docId).toBe('doc:d9-2');
      const caution = p.cautions.find(c => c.startsWith('納期について'))!;
      expect(caution).toContain('資料どうしで食い違いがある');
      expect(caution).toContain('どの日付で進めるかを利用者に聞く');
      expect(renderCopyText(p)).toContain('■ 資料どうしの食い違い：納期');
      expect(p.memoryLine).toContain('納期は資料どうしで食い違っていて');

      await db.query(`delete from documents where id = 'd9-2'`);
      expect((await ask()).dateConflicts).toBeUndefined(); // 3月 holds 3月末
    } finally {
      await db.query(`delete from documents where id like 'd9-%'`);
    }
  });

  test('最も新しい記載が承認者つきの決定なら、その日付で書いてよいと伝える。納期の決定があれば出さない', async () => {
    await add('d9-1', '2026-11-20', 'A社 打ち合わせメモ', '- 納期は2027年3月末の案。');
    await add('d9-2', '2026-11-27', 'A社 納期の決定', '- 納期は2027年4月15日に決定。\n- 承認者：佐藤（営業責任者）');
    try {
      const p = await ask();
      expect(p.cautions.find(c => c.startsWith('納期について'))).toContain('承認者（佐藤（営業責任者））の名前があるので、この日付で書いてよい');

      const { propose, approve } = await import('../src/ledger');
      const d = await propose(db, { projectId: 'a-sha', topicKey: 'delivery', label: '納期', value: { type: 'date', date: '2027-04-15' } as any,
        validFrom: '2026-11-25', sources: [], by: { type: 'user', id: 'suzuki' } });
      const pending = await ask();
      expect(pending.cautions.find(c => c.startsWith('納期について'))).toContain('承認待ちとして記録済み');
      await approve(db, d.id, 'sato', new Date('2026-11-25T12:00:00+09:00'));
      expect((await ask()).dateConflicts).toBeUndefined();
    } finally {
      await db.query(`delete from documents where id like 'd9-%'`);
    }
  });
});
