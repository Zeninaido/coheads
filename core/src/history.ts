// "A社とはこれまでどういう経緯？" — the project's story in date order: what the team decided (and when, and who
// approved), candidates waiting, and every document with the lines that say what was decided, why, or what is open.
// Built only when the request asks about the history, so ordinary requests stay short.
import type { Db } from './db';
import { formatValue } from './normalize';
import { CLASSIFICATION_ORDER, type Classification, type Decision } from './types';

export interface HistoryEntry {
  date: string; // YYYY-MM-DD (approval day for decisions, document date for documents)
  kind: 'decision' | 'candidate' | 'rejected' | 'document';
  text: string;
  source?: { docId?: string; title?: string };
}

/** Words that ask for the story rather than one value. */
export const HISTORY_REQUEST = /経緯|これまで|今まで|いきさつ|引き継|引継|背景|経過|振り返|ふりかえ|履歴|どういう流れ|これまでの流れ|歴史/;
export const asksForHistory = (request: string) => HISTORY_REQUEST.test(request);

// Lines worth showing from a document: what was decided, why, and what is still open.
const KEY = /決定|承認|確定|改定|合意|方針|理由|ため|保留|検討|未定|確定できない|決まらない|結論|要望|依頼|引き継|担当/;
const SKIP = /^(案件|出席|先方担当|件名|承認者)\s*[:：]/; // bookkeeping; who approved is in the team's record

const localDay = (iso?: string, tz = process.env.SB_DISPLAY_TZ ?? 'Asia/Tokyo') =>
  iso ? new Date(iso).toLocaleDateString('sv-SE', { timeZone: tz }) : '';

/** The lines of a document that carry its point (at most `max`), headings and bookkeeping lines left out. */
export function keyLines(body: string, max = 3): string[] {
  const out: string[] = [];
  for (const raw of body.split('\n')) {
    if (/^\s*#/.test(raw)) continue;
    const line = raw.trim().replace(/^[-*>\s]+/, '');
    if (!line || SKIP.test(line) || !KEY.test(line)) continue;
    out.push(line.length > 90 ? line.slice(0, 90) + '…' : line);
    if (out.length >= max) break;
  }
  return out;
}

function decisionText(d: Decision, shownAsCurrent = false): string {
  const who = d.approvedBy?.id ? `${d.approvedBy.id}が承認` : '承認';
  const from = (d.decidedOn && d.decidedOn !== d.validFrom ? `、${d.decidedOn}に決定` : '') + (d.validFrom ? `、${d.validFrom}から有効` : '');
  const ended = d.status === 'retired' && d.validTo
    ? d.retiredReason === 'expired' ? `（${d.validTo}で終了。置き換える決定はない${d.endSuggested?.source.quote ? `。終わった根拠：${d.endSuggested.source.title ?? d.endSuggested.source.uri}「${d.endSuggested.source.quote}」` : ''}）` : `（${d.validTo}に、後の決定で置き換え）`
    : '';
  // Already written out, with its reason, under the current decisions: here only when, who and a short value (#65).
  if (shownAsCurrent) {
    const value = formatValue(d.value);
    return `チームの決定（${d.label}）：${value.length <= 30 ? value : '内容は現行の決定のとおり'}（${who}${from}）`;
  }
  const why = (d.reason ? `。理由：${d.reason.text}` : '') + (d.outcomeNote ? `。承認した人のコメント（社内向け）：${d.outcomeNote}` : '');
  return `チームの決定（${d.label}）：${formatValue(d.value)}（${who}${from}）${ended}${why}`;
}

export interface HistoryOptions {
  /** Documents beyond this many (counting from the newest) are listed by title only. */
  detailedDocs?: number;
  /** Entries beyond this many (the oldest first) are left out and counted. */
  maxEntries?: number;
  /** Decisions written out in full under the current decisions; the history lists them briefly. */
  current?: Set<string>;
}

/**
 * The project's history, oldest first. Decisions come from the team's records (approved, replaced, waiting, rejected);
 * documents from the folder, within the destination's ceiling. Same-day entries list decisions before documents.
 */
export async function projectHistory(db: Db, projectId: string, ceiling: Classification, decisions: Decision[], opts: HistoryOptions = {}):
  Promise<{ entries: HistoryEntry[]; omitted: number }> {
  const detailed = opts.detailedDocs ?? 12;
  const max = opts.maxEntries ?? 40;
  const entries: HistoryEntry[] = [];
  for (const d of decisions) {
    const src = d.sources.find(s => s.uri.startsWith('doc:'));
    const source = src ? { docId: src.uri, title: src.title } : undefined;
    if (d.approvedAt && (d.status === 'approved' || d.status === 'retired')) entries.push({ date: localDay(d.approvedAt), kind: 'decision', text: decisionText(d, opts.current?.has(d.id)), source });
    else if (d.status === 'candidate') entries.push({ date: localDay(d.recordedAt), kind: 'candidate', text: `承認待ちの候補（${d.label}）：${formatValue(d.value)}（${d.recordedBy.id}が記録。まだ決定ではない）`, source });
    else if (d.status === 'rejected') entries.push({ date: localDay(d.recordedAt), kind: 'rejected', text: `却下された候補（${d.label}）：${formatValue(d.value)}（決定にはならなかった）${d.outcomeNote ? `。却下した人のコメント（社内向け）：${d.outcomeNote}` : ''}`, source });
  }
  const allowed = CLASSIFICATION_ORDER.slice(0, CLASSIFICATION_ORDER.indexOf(ceiling) + 1);
  const docs = await db.query<{ id: string; title: string; updated_at: string; body: string }>(
    `select id, title, updated_at, body from documents where project_id = $1 and classification = any($2::text[]) order by updated_at desc, id limit 500`,
    [projectId, allowed]);
  docs.forEach((d, i) => {
    const lines = i < detailed ? keyLines(d.body) : [];
    entries.push({
      date: new Date(d.updated_at).toISOString().slice(0, 10), kind: 'document',
      text: `資料「${d.title}」${lines.length ? '：' + lines.join(' ／ ') : ''}`,
      source: { docId: `doc:${d.id}`, title: d.title },
    });
  });
  const rank = { decision: 0, rejected: 1, candidate: 2, document: 3 } as const;
  entries.sort((a, b) => a.date.localeCompare(b.date) || rank[a.kind] - rank[b.kind] || a.text.localeCompare(b.text, 'ja'));
  const omitted = Math.max(0, entries.length - max);
  return { entries: entries.slice(omitted), omitted };
}
