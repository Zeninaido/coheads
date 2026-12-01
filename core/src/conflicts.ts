// When the ledger has no approved amount yet, documents may still disagree (an old proposal at 100,000円, a later
// approval memo at 120,000円). Point that out, with each document's date and what it says about the amount, so the AI
// does not pick one silently. This works from day one, before anyone has recorded a decision.
import type { Db } from './db';
import { moneyAmounts, normalize } from './normalize';
import { CLASSIFICATION_ORDER, type Classification, type Decision, type OpenItem } from './types';

export type MentionSignal = 'decided' | 'undecided' | 'old' | 'quoted';
export interface MoneyMention { amount: number; docId: string; title: string; updatedAt: string; line: string; signal?: MentionSignal; topic: MoneyTopic }
export interface MoneyConflict {
  label: string; // what the amounts are about (金額（価格・見積）, 金額（保守料）, ...)
  topic: MoneyTopic;
  values: { amount: number; mentions: MoneyMention[] }[];
  latest: MoneyMention; // the newest document that states an amount
  /** When the newest statement says the amount was decided, a ready-made candidate the user can record with one yes. */
  draft?: CandidateDraft;
}
export interface CandidateDraft {
  projectId: string;
  label: string;
  amount: number;
  period?: 'monthly' | 'yearly' | 'one_time';
  tax?: 'excluded' | 'included';
  validFrom?: string; // YYYY-MM-DD
  sourceDocId: string; // doc:...
  sourceTitle: string;
  approverInDoc?: string; // what the document says about who approved; a record, not an approval
  reason?: string; // the document's 理由 line, if it has one (SC-30)
}

const PRICE = /価格|料金|見積|月額|年額|費用|単価|プラン|金額/;
// Order matters: "承認が必要" is undecided even though it contains 承認.
const UNDECIDED = /未承認|承認が必要|承認待ち|結論を出していない|結論は出て|保留|検討|意見|案が出|案として|という案|（案）|\(案\)|候補|仮/;
const OLD = /旧|以前|従来|改定前|変更前/;
const DECIDED = /承認|決定|確定|改定する|合意/;
// Someone else's words about an amount: a client's mail quoting the price they were shown (#29). Not a statement of
// what the team decided, so it is never the newest statement, never a candidate.
const QUOTED = /^>|ご提示(いただ|頂)|ご提案(いただ|頂)|お見積(り)?(いただ|頂)|ご案内(いただ|頂)|と伺|とのこと|と聞いて/;

// What an amount is for (#9). Amounts for different things (the monthly price and the maintenance fee) are not a
// disagreement. Read from the clause the amount sits in, then from the line above (a heading); anything else is the price.
export type MoneyTopic = 'price' | 'maintenance' | 'initial' | 'expenses';
const TOPICS: [MoneyTopic, RegExp, string][] = [
  ['maintenance', /保守|サポート料|サポート費|運用費|運用料/, '保守料'],
  ['initial', /初期費用|導入費|構築費|設定費|初期/, '初期費用'],
  ['expenses', /交通費|出張費|旅費|経費|実費/, '経費'],
];
const RATE = /為替|レート|ドル|ユーロ|\d\s*円\s*[\/／]\s*(?:USD|\$|ドル)|円安|円高/;
const TOPIC_LABEL: Record<MoneyTopic, string> = { price: '価格', maintenance: '保守料', initial: '初期費用', expenses: '経費' };
const topicIn = (text: string): MoneyTopic | undefined => TOPICS.find(([, re]) => re.test(text))?.[0];
/** The topic of a decision or a line, by its words (price when nothing else is named). */
export const moneyTopicOf = (text: string): MoneyTopic => topicIn(text) ?? 'price';
export const moneyTopicLabel = (t: MoneyTopic) => TOPIC_LABEL[t];

function signalOf(line: string): MentionSignal | undefined {
  if (QUOTED.test(line)) return 'quoted';
  if (UNDECIDED.test(line)) return 'undecided';
  if (OLD.test(line)) return 'old';
  if (DECIDED.test(line)) return 'decided';
  return undefined;
}

/** Amount mentions in a document: lines that state a yen amount and talk about a price (or sit under a price heading). */
export function moneyMentions(doc: { id: string; title: string; updated_at: string; body: string }, aliases: Record<string, string>): MoneyMention[] {
  const lines = doc.body.split('\n');
  const out: MoneyMention[] = [];
  lines.forEach((raw, i) => {
    const line = raw.trim();
    if (!moneyAmounts(normalize(line, aliases)).length) return;
    if (!PRICE.test(line) && !PRICE.test(lines[i - 1] ?? '')) return;
    const above = topicIn(lines[i - 1] ?? '');
    for (const clause of line.split(/[。、；;]/)) {
      if (RATE.test(clause)) continue; // an exchange rate (1ドル150円) is not a price (#80)
      const topic = topicIn(clause) ?? above ?? 'price';
      for (const amount of moneyAmounts(normalize(clause, aliases))) {
        out.push({ amount, docId: `doc:${doc.id}`, title: doc.title, updatedAt: new Date(doc.updated_at).toISOString().slice(0, 10), line: line.replace(/^[-#*\s]+/, ''), signal: signalOf(line), topic });
      }
    }
  });
  return out;
}

type DocRow = { id: string; title: string; updated_at: string; body: string };
/** A project's documents within the destination's ceiling, newest first. */
async function projectDocs(db: Db, projectId: string, ceiling: Classification): Promise<DocRow[]> {
  const allowed = CLASSIFICATION_ORDER.slice(0, CLASSIFICATION_ORDER.indexOf(ceiling) + 1);
  return db.query<DocRow>(
    `select id, title, updated_at, body from documents where project_id = $1 and classification = any($2::text[]) order by updated_at desc limit 500`,
    [projectId, allowed]);
}

/**
 * Disagreeing amounts across a project's documents (within the destination's ceiling), one per topic that has two or
 * more amounts, newest first. Topics in `skip` (the team already approved an amount for them) are left out.
 */
export async function findMoneyConflicts(db: Db, projectId: string, ceiling: Classification, aliases: Record<string, string>, skip: Set<MoneyTopic> = new Set()): Promise<MoneyConflict[]> {
  const docs = await projectDocs(db, projectId, ceiling);
  const all = docs.flatMap(d => moneyMentions(d, aliases));
  const latestOf = (ms: MoneyMention[]) => ms.reduce((a, b) => (b.updatedAt > a.updatedAt ? b : a));
  const out: MoneyConflict[] = [];
  for (const topic of new Set(all.map(m => m.topic))) {
    if (skip.has(topic)) continue;
    const mentions = all.filter(m => m.topic === topic);
    const byAmount = new Map<number, MoneyMention[]>();
    for (const m of mentions) byAmount.set(m.amount, [...(byAmount.get(m.amount) ?? []), m]);
    if (byAmount.size < 2) continue;
    const values = [...byAmount.entries()]
      .map(([amount, ms]) => ({ amount, mentions: ms.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)) }))
      .sort((a, b) => latestOf(b.mentions).updatedAt.localeCompare(latestOf(a.mentions).updatedAt));
    // The newest statement, preferring one that is not about an old value or quoted from someone else.
    const fresh = mentions.filter(m => m.signal !== 'old' && m.signal !== 'quoted');
    const latest = latestOf(fresh.length ? fresh : mentions);
    const source = latest.signal === 'decided' ? docs.find(d => `doc:${d.id}` === latest.docId) : undefined;
    const label = topic === 'price' ? '金額（価格・見積）' : `金額（${TOPIC_LABEL[topic]}）`;
    const draft = source ? candidateDraft(projectId, latest, source.body) : undefined;
    out.push({ label, topic, values, latest, draft: draft && topic !== 'price' ? { ...draft, label: TOPIC_LABEL[topic] } : draft });
  }
  return out.sort((a, b) => b.latest.updatedAt.localeCompare(a.latest.updatedAt));
}

const pad = (n: string) => n.padStart(2, '0');
/** Fields for a candidate, read from the deciding line and the rest of its document. Missing fields stay empty. */
export function candidateDraft(projectId: string, m: MoneyMention, body: string): CandidateDraft {
  const ctx = `${m.line}\n${body}`;
  const period = /月額|月々|毎月/.test(m.line) ? 'monthly' : /年額|年間/.test(m.line) ? 'yearly' : /一括|初期費用|一時/.test(m.line) ? 'one_time' : undefined;
  const tax = /税別|税抜|外税/.test(m.line) ? 'excluded' : /税込|内税/.test(m.line) ? 'included' : undefined;
  const d = ctx.match(/(?:適用日|適用開始|開始日)[^\d\n]*(\d{4})[年\/-](\d{1,2})[月\/-](\d{1,2})/);
  const approver = body.match(/承認者\s*[:：]\s*(.+)/)?.[1]?.trim();
  const reason = body.match(/理由\s*[:：]\s*(.+)/)?.[1]?.trim();
  return {
    projectId,
    label: /提案価格/.test(m.line) ? '提案価格' : '価格',
    amount: m.amount,
    period, tax,
    validFrom: d ? `${d[1]}-${pad(d[2])}-${pad(d[3])}` : undefined,
    sourceDocId: m.docId,
    sourceTitle: m.title,
    approverInDoc: approver,
    ...(reason ? { reason } : {}),
  };
}

const SIGNAL_TEXT: Record<MentionSignal, string> = { decided: '決定・承認と書かれている', undecided: '未決・案と書かれている', old: '旧い値として書かれている', quoted: '先方などの言葉として引用されている（チームの決定ではない）' };
export const signalText = (s: MentionSignal) => SIGNAL_TEXT[s];
export function describeMention(m: MoneyMention): string {
  return `${m.updatedAt}の「${m.title}」${m.signal ? `（${SIGNAL_TEXT[m.signal]}）` : ''}`;
}

// ---------- O-02 (SC-23): candidates and open items read from documents ----------

/**
 * A newer document states a decided amount, with who approved it, that differs from the team's current one (S20).
 * Nothing is recorded until an approver acts on the approval page; until then the AI keeps writing the current value.
 */
export interface DocCandidate {
  projectId: string;
  topicKey: string;
  current: Decision; // the approved, current decision it would replace
  draft: CandidateDraft; // amount, unit, tax, start day, source document, approver named in it
  line: string; // the deciding line, as written
  docDate: string; // YYYY-MM-DD
}

const localDay = (iso?: string) => (iso ? new Date(iso).toLocaleDateString('sv-SE', { timeZone: process.env.SB_DISPLAY_TZ ?? 'Asia/Tokyo' }) : '');
const amountOf = (d: Decision) => (d.value.type === 'money' ? d.value.amount : undefined);

/**
 * Candidates from documents (SC-23 2-3): only a line that says the amount was decided, in a document that names who
 * approved it, dated on or after the day the current amount was approved, with an amount the team has not recorded for
 * that topic. A line that says 案・検討・保留 never becomes one. One per topic: the newest.
 */
export async function findDocCandidates(db: Db, projectId: string, ceiling: Classification, aliases: Record<string, string>, decisions: Decision[], current: Decision[]): Promise<DocCandidate[]> {
  const moneyNow = current.filter(d => d.value.type === 'money');
  if (!moneyNow.length) return [];
  const docs = await projectDocs(db, projectId, ceiling);
  const out: DocCandidate[] = [];
  for (const cur of moneyNow) {
    const since = localDay(cur.approvedAt);
    const known = new Set(decisions.filter(d => d.topicKey === cur.topicKey).map(amountOf).filter((a): a is number => a !== undefined));
    // Decided elsewhere with this document as the source (approved, rejected or waiting): already handled.
    const handled = (docId: string, amount: number) => decisions.some(d => amountOf(d) === amount && d.sources.some(s => s.uri === docId));
    const found = docs.flatMap(d => moneyMentions(d, aliases).map(m => ({ m, d })))
      .filter(({ m, d }) => m.signal === 'decided' && !known.has(m.amount) && m.updatedAt >= since && /承認者\s*[:：]/.test(d.body) && !handled(m.docId, m.amount))
      .filter(({ m }) => moneyNow.length === 1 || m.line.includes(cur.label))
      .sort((a, b) => b.m.updatedAt.localeCompare(a.m.updatedAt))[0];
    if (!found) continue;
    const draft = candidateDraft(projectId, found.m, found.d.body);
    out.push({ projectId, topicKey: cur.topicKey, current: cur, draft: { ...draft, label: cur.label }, line: found.m.line, docDate: found.m.updatedAt });
  }
  return out;
}

// What a line says that is not settled (S21). "案" alone is not enough: 提案・案件 contain it.
const OPEN = /保留|検討|未定|確定できない|決まっていない|決まらない|結論を出していない|結論は出ていない|まだ決めていない|（案）|\(案\)|案として|という案|案が出/;
const MONEY_TALK = /価格|料金|見積|月額|年額|費用|単価|金額|値上げ|値下げ|円/;

/**
 * Lines in the project's documents that say something is not settled, with where they are (S21). A money line is left
 * out once it is settled: a line of the same day or later says an amount was decided, the team has recorded one of its
 * amounts, or the team approved that topic (named in the line) on the same day or later. The newest few only.
 */
export async function findOpenLines(db: Db, projectId: string, ceiling: Classification, aliases: Record<string, string>, decisions: Decision[], max = 3): Promise<OpenItem[]> {
  const docs = await projectDocs(db, projectId, ceiling);
  const decidedDays = docs.flatMap(d => moneyMentions(d, aliases)).filter(m => m.signal === 'decided').map(m => m.updatedAt);
  const recordedAmounts = new Set(decisions.map(amountOf).filter((a): a is number => a !== undefined));
  const settled = (line: string, date: string) =>
    decidedDays.some(x => x >= date) ||
    moneyAmounts(normalize(line, aliases)).some(a => recordedAmounts.has(a)) ||
    decisions.some(d => d.value.type === 'money' && d.approvedAt && localDay(d.approvedAt) >= date && line.includes(d.label));
  const out: OpenItem[] = [];
  const seen = new Set<string>();
  for (const d of docs) {
    const date = new Date(d.updated_at).toISOString().slice(0, 10);
    for (const raw of d.body.split('\n')) {
      if (/^\s*#/.test(raw)) continue; // a heading names the document, it does not say anything is open
      const line = raw.trim().replace(/^[-*\s]+/, '');
      if (!line || !OPEN.test(line) || seen.has(line)) continue;
      if (MONEY_TALK.test(line) && settled(line, date)) continue;
      seen.add(line);
      out.push({ projectId, topicKey: `doc.${d.id}`, label: '資料の記載', note: line, source: { docId: `doc:${d.id}`, title: d.title, date, line } });
    }
  }
  return out.slice(0, max);
}

// ---------- #9: dates (納期・稼働日) that disagree across documents ----------

export type DateTopic = 'delivery' | 'golive';
const DATE_TOPICS: [DateTopic, RegExp, string][] = [
  ['delivery', /納期|納品|納入|引き渡し|引渡し/, '納期'],
  ['golive', /稼働|本番開始|本番の開始|リリース|サービス開始|利用開始/, '稼働日'],
];
const DATE_LABEL: Record<DateTopic, string> = { delivery: '納期', golive: '稼働日' };
const dateTopicIn = (text: string): DateTopic | undefined => DATE_TOPICS.find(([, re]) => re.test(text))?.[0];
/** The date topic a decision's label names, if any. */
export const dateTopicOf = (text: string): DateTopic | undefined => dateTopicIn(text);
export const dateTopicLabel = (t: DateTopic) => DATE_LABEL[t];

/** A day or a stretch of days a document gives for a deadline. 3月 is the whole month; 3月末 and 3月31日 are the same day. */
export interface DateSpan { from: string; to: string; text: string } // YYYY-MM-DD, inclusive; text like 2027年3月末
export interface DateMention { span: DateSpan; docId: string; title: string; updatedAt: string; line: string; signal?: MentionSignal; topic: DateTopic; approverInDoc?: string }
export interface DateConflict {
  label: string; // 納期, 稼働日
  topic: DateTopic;
  values: { span: DateSpan; mentions: DateMention[] }[];
  latest: DateMention; // the newest document that states a date (not an old or quoted one, when there is another)
}

const JP_DATE = /(?:(\d{4})年)?(\d{1,2})月(?:(\d{1,2})日|(末|上旬|初旬|中旬|下旬))?/g;
const SLASH_DATE = /(?:(\d{4})[\/-])?(\d{1,2})\/(\d{1,2})|(\d{4})-(\d{1,2})-(\d{1,2})/g;
// A date that names when something else happened (the meeting where it was agreed), not the deadline itself.
const EVENT_AFTER = /^\s*(?:の|に|まで)?\s*(?:会議|打ち合わせ|打合せ|定例|ミーティング|面談|訪問|メール|電話|連絡|ご連絡)/;
const iso = (y: number, m: number, d: number) => `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
const lastDay = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();

function span(y: number, m: number, day?: number, part?: string): DateSpan | undefined {
  if (m < 1 || m > 12) return undefined;
  const end = lastDay(y, m);
  if (day !== undefined) return day >= 1 && day <= end ? { from: iso(y, m, day), to: iso(y, m, day), text: `${y}年${m}月${day}日` } : undefined;
  if (part === '末') return { from: iso(y, m, end), to: iso(y, m, end), text: `${y}年${m}月末` };
  if (part === '上旬' || part === '初旬') return { from: iso(y, m, 1), to: iso(y, m, 10), text: `${y}年${m}月上旬` };
  if (part === '中旬') return { from: iso(y, m, 11), to: iso(y, m, 20), text: `${y}年${m}月中旬` };
  if (part === '下旬') return { from: iso(y, m, 21), to: iso(y, m, end), text: `${y}年${m}月下旬` };
  return { from: iso(y, m, 1), to: iso(y, m, end), text: `${y}年${m}月` };
}

/**
 * Deadline-like dates in a piece of text, read as days after the document was written: a date without a year is in
 * the document's year, or the next one when its month has already passed. A date on or before the document's day, or
 * one that names a meeting or a mail, is not a deadline.
 */
export function datesIn(text: string, docDay: string): DateSpan[] {
  const t = text.normalize('NFKC');
  const [dy, dm] = docDay.split('-').map(Number);
  const yearFor = (y: string | undefined, m: number) => (y ? Number(y) : m < dm ? dy + 1 : dy);
  const out: DateSpan[] = [];
  const take = (s: DateSpan | undefined, end: number) => {
    if (!s || s.to <= docDay || EVENT_AFTER.test(t.slice(end))) return;
    if (!out.some(o => o.from === s.from && o.to === s.to)) out.push(s);
  };
  for (const x of t.matchAll(JP_DATE)) {
    const m = Number(x[2]);
    take(span(yearFor(x[1], m), m, x[3] ? Number(x[3]) : undefined, x[4]), x.index! + x[0].length);
  }
  for (const x of t.matchAll(SLASH_DATE)) {
    const [y, m, d] = x[4] ? [x[4], Number(x[5]), Number(x[6])] : [x[1], Number(x[2]), Number(x[3])];
    take(span(yearFor(y, m), m, d), x.index! + x[0].length);
  }
  return out;
}

/** Two spans agree when one holds the other (3月 and 3月31日; 3月下旬 and 3月末). */
const agree = (a: DateSpan, b: DateSpan) => (a.from <= b.from && b.to <= a.to) || (b.from <= a.from && a.to <= b.to);

/** Deadline dates in a document: a date in a sentence about 納期 or 稼働 (or under such a heading). */
export function dateMentions(doc: { id: string; title: string; updated_at: string; body: string }): DateMention[] {
  const day = new Date(doc.updated_at).toISOString().slice(0, 10);
  const lines = doc.body.split('\n');
  const approver = doc.body.match(/承認者\s*[:：]\s*(.+)/)?.[1]?.trim();
  const out: DateMention[] = [];
  lines.forEach((raw, i) => {
    if (/^\s*#/.test(raw)) return; // a heading names the document
    const line = raw.trim();
    const above = /^\s*(#|■|【)/.test(lines[i - 1] ?? '') ? dateTopicIn(lines[i - 1]) : undefined;
    for (const sentence of line.split(/[。；;]/)) {
      let carried: DateTopic | undefined;
      for (const clause of sentence.split(/[、,]/)) {
        carried = dateTopicIn(clause) ?? carried;
        const topic = carried ?? dateTopicIn(sentence) ?? above;
        if (!topic) continue;
        for (const s of datesIn(clause, day)) {
          const signal = signalOf(line);
          out.push({ span: s, docId: `doc:${doc.id}`, title: doc.title, updatedAt: day, line: line.replace(/^[-*\s]+/, ''), signal, topic, ...(signal === 'decided' && approver ? { approverInDoc: approver } : {}) });
        }
      }
    }
  });
  return out;
}

/**
 * Deadlines that disagree across a project's documents (within the destination's ceiling): per topic, two dates that
 * cannot both hold (3月末 and 4月15日; not 3月 and 3月31日). Topics in `skip` (the team recorded a decision for them)
 * are left out. Newest first.
 */
export async function findDateConflicts(db: Db, projectId: string, ceiling: Classification, skip: Set<DateTopic> = new Set()): Promise<DateConflict[]> {
  const docs = await projectDocs(db, projectId, ceiling);
  const all = docs.flatMap(d => dateMentions(d));
  const latestOf = (ms: DateMention[]) => ms.reduce((a, b) => (b.updatedAt > a.updatedAt ? b : a));
  const out: DateConflict[] = [];
  for (const topic of new Set(all.map(m => m.topic))) {
    if (skip.has(topic)) continue;
    const mentions = all.filter(m => m.topic === topic);
    if (!mentions.some(a => mentions.some(b => !agree(a.span, b.span)))) continue;
    const bySpan = new Map<string, DateMention[]>();
    for (const m of mentions) bySpan.set(m.span.text, [...(bySpan.get(m.span.text) ?? []), m]);
    const values = [...bySpan.values()]
      .map(ms => ({ span: ms[0].span, mentions: ms.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)) }))
      .sort((a, b) => latestOf(b.mentions).updatedAt.localeCompare(latestOf(a.mentions).updatedAt));
    const fresh = mentions.filter(m => m.signal !== 'old' && m.signal !== 'quoted');
    out.push({ label: DATE_LABEL[topic], topic, values, latest: latestOf(fresh.length ? fresh : mentions) });
  }
  return out.sort((a, b) => b.latest.updatedAt.localeCompare(a.latest.updatedAt));
}

export function describeDateMention(m: DateMention): string {
  return `${m.updatedAt}の「${m.title}」${m.signal ? `（${SIGNAL_TEXT[m.signal]}）` : ''}`;
}
