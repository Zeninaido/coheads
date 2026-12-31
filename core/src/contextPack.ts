import { randomUUID } from 'node:crypto';
import type { Db } from './db';
import { aliasMap } from './adapters/folder';
import { dateTopicOf, describeDateMention, describeMention, findDateConflicts, findDocCandidates, findMoneyConflicts, findOpenLines, moneyTopicOf, type DateConflict, type DocCandidate, type MoneyConflict } from './conflicts';
import { decisionsFor, projectNamed } from './ledger';
import { conditional, maybeEnded } from './endings';
import { formatValue, moneyAmounts, normalize, yen } from './normalize';
import { allowedProjectIds } from './permissions';
import { asksForHistory, projectHistory } from './history';
import {
  CLASSIFICATION_ORDER, withinCeiling, type Classification,
  type AnnotatedDocument, type Annotation, type ContextPack, type Decision, type DecisionView,
  type DestinationProfile, type OpenItem, type SourceAdapter,
} from './types';

export interface ContextRequest {
  userId: string;
  query: string;
  destination: DestinationProfile;
  projectHint?: string;
  asOf?: string; // ISO date; defaults to today
  docLimit?: number;
  /**
   * Allow the project to be inferred from document search when the request names none.
   * Only a confident, concentrated match counts; otherwise nothing is returned, as before.
   */
  matchBySearch?: boolean;
}

// Search-based matching. Scores are the share of the request's (IDF-weighted) bigrams found in a document,
// so question words keep them low; agreement between hits is a better signal than one absolute score.
// A project is accepted when every relevant hit among the top 3 belongs to it, or when the only relevant
// hit is strong on its own.
const SEARCH_MATCH_RELEVANT = Number(process.env.SB_SEARCH_MATCH_RELEVANT ?? 0.05);
const SEARCH_MATCH_SINGLE = Number(process.env.SB_SEARCH_MATCH_SINGLE ?? 0.25);

// Words any team uses about its own work (meetings, agendas, mail, quotes, when, what to do). On their own they say
// nothing about which project is meant: "来週の定例会議のアジェンダを作って" must not become A社 because A社 has a
// document titled "定例会議メモ" (#54). They are taken out before guessing; if nothing is left, nothing is guessed.
const GENERIC_WORDS = [
  '定例会議', '定例', '会議', '打ち合わせ', '打合せ', 'ミーティング', 'アジェンダ', '議題', '議事録', '会議メモ', 'メモ',
  '資料', '報告', '報告書', '進捗', '週報', '月報', '日報', '予定', '日程', 'スケジュール', 'タスク', 'ToDo', 'TODO',
  'メール', '見積', '見積書', '見積もり', '提案書', '提案', '契約', '請求書', '請求', '案件', '取引先', 'お客様',
  '社内', 'チーム', '部署', '全体', '週次', '月次', '来週', '今週', '先週', '来月', '今月', '先月', '明日', '今日', '昨日',
  '作って', '作成', '書いて', '作る', 'まとめて', 'まとめ', '整理', '考えて', '教えて', 'お願い', 'ください', 'して', 'したい',
];
const GENERIC_RE = new RegExp(GENERIC_WORDS.sort((a, b) => b.length - a.length).join('|'), 'g');
/** The part of a request that could point to one project, with the everyday words taken out (#54). */
export function distinctivePart(request: string): string {
  return request.replace(GENERIC_RE, ' ')
    .replace(/[\s、。,.!?！？「」『』（）()・:：\-ー〜~]+/g, ' ')
    .split(' ')
    // Leftover particles and one-letter pieces (の・を・に…) carry no meaning on their own.
    .filter(w => [...w].length >= 2 && !/^[ぁ-ん]+$/.test(w))
    .join(' ');
}

function view(d: Decision): DecisionView {
  return { id: d.id, label: d.label, value: d.value, status: d.status, ...(d.decidedOn ? { decidedOn: d.decidedOn } : {}), validFrom: d.validFrom, validTo: d.validTo, approvedAt: d.approvedAt, sources: d.sources, ...(d.reason ? { reason: d.reason } : {}), ...(d.outcomeNote ? { outcomeNote: d.outcomeNote } : {}), ...(d.retiredReason ? { retiredReason: d.retiredReason } : {}) };
}

function fmtValue(d: Decision): string {
  return formatValue(d.value);
}

/** Calendar date in the display time zone (approval timestamps are stored in UTC). */
function localDate(iso?: string, tz = process.env.SB_DISPLAY_TZ ?? 'Asia/Tokyo') {
  return iso ? new Date(iso).toLocaleDateString('sv-SE', { timeZone: tz }) : undefined;
}

function mmdd(date?: string) {
  if (!date) return '';
  const [, m, d] = date.split('-');
  return `${Number(m)}/${Number(d)}`;
}

/** Approved at some point and not withdrawn: its validity window, not its status, says when it applies. */
function isEffectiveKind(d: Decision) {
  return !!d.approvedAt && (d.status === 'approved' || d.status === 'retired');
}

function isCurrent(d: Decision, asOf: string) {
  return isEffectiveKind(d) && (!d.validFrom || d.validFrom <= asOf) && (!d.validTo || d.validTo > asOf);
}

export async function buildContextPack(db: Db, adapters: SourceAdapter[], req: ContextRequest): Promise<ContextPack> {
  const asOf = req.asOf ?? localDate(new Date().toISOString())!;
  const ceiling = req.destination.ceiling;
  const base: ContextPack = {
    schema: 'context-pack/v0',
    requestId: randomUUID(),
    generatedAt: new Date().toISOString(),
    workspaceId: '',
    current: [], previous: [], open: [], documents: [], unavailableSources: [], cautions: [],
    citation: '', ceiling, truncated: false,
  };

  // 1. Permissions first: only projects this user may read are even considered.
  const allowed = await allowedProjectIds(db, req.userId);
  if (allowed.length === 0) return base;

  // 2. Resolve the project from the request (aliases normalized), only among allowed projects.
  const aliases = await aliasMap(db);
  const nq = normalize(req.query, aliases);
  const projects = await db.query<{ id: string; name: string; aliases: string[]; workspace_id: string; default_classification: Classification }>(
    'select id, name, aliases, workspace_id, default_classification from projects where id = any($1::text[])', [allowed]);
  const hint = req.projectHint?.trim();
  let project = hint ? projectNamed(projects, hint) : undefined;
  if (hint && !project) {
    // A project was named and there is none by that name. Guessing one from the rest of the request would hand over
    // another project's decisions as if they were this one's (SC-50).
    return { ...base, unknownProject: { given: hint, known: projects.filter(p => withinCeiling(p.default_classification, ceiling)).map(p => p.name).sort() } };
  }
  let matchedBy: 'alias' | 'hint' | 'contact' | 'search' = 'hint';
  if (!project) {
    project = projects.find(p => nq.includes(normalize(p.name, aliases)));
    matchedBy = 'alias';
  }
  if (!project) {
    // 3. A contact person named in the request ("田中さん"), among the user's projects only.
    //    Contacts stay on the server: they are never written into the tool description.
    const contacts = await db.query<{ project_id: string; name: string }>(
      'select project_id, name from project_contacts where project_id = any($1::text[])', [allowed]);
    const hits = contacts.filter(c => [...c.name].length >= 2 && nq.includes(normalize(c.name)));
    const ids = [...new Set(hits.map(h => h.project_id))];
    if (ids.length === 1) {
      project = projects.find(p => p.id === ids[0]);
      matchedBy = 'contact';
    } else if (ids.length > 1) {
      const names = projects.filter(p => ids.includes(p.id)).map(p => p.name).join('、');
      const who = [...new Set(hits.map(h => h.name))].join('・');
      base.cautions.push(`「${who}」は複数の案件の関係者です（${names}）。どの案件の話か確認してください`);
      return base;
    }
  }
  const distinctive = req.matchBySearch ? distinctivePart(req.query) : '';
  if (!project && distinctive) {
    // 4. Search across the user's projects with what is left after the everyday words; accept only a clear winner.
    const hits = (await Promise.all(adapters.map(a =>
      a.search({ text: distinctive, projectIds: allowed, limit: 5, locale: 'ja', ceiling }).catch(() => [])))).flat()
      .sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
    const relevant = hits.filter(h => (h.score ?? 0) >= SEARCH_MATCH_RELEVANT).slice(0, 3);
    const winner = relevant.length === 1
      ? ((relevant[0].score ?? 0) >= SEARCH_MATCH_SINGLE ? relevant[0].projectId : undefined)
      : relevant.length > 1 && relevant.every(h => h.projectId === relevant[0].projectId) ? relevant[0].projectId : undefined;
    if (winner) {
      project = projects.find(p => p.id === winner);
      matchedBy = 'search';
    }
  }
  if (!project) return base; // no project identified: inject nothing
  if (!withinCeiling(project.default_classification as any, ceiling)) {
    base.cautions.push('この案件の情報は、この出力先には渡せない区分です');
    return { ...base, workspaceId: project.workspace_id, project: { id: project.id, name: project.name, matchedBy } };
  }

  // 3. Decisions for the project, filtered by the destination's ceiling.
  const { all, current, currentByTopic, expired, scheduled, candidates } = await decisionState(db, project.id, asOf, ceiling);
  const previous: Decision[] = [];
  for (const d of [...expired].sort((a, b) => (b.validTo ?? '').localeCompare(a.validTo ?? ''))) {
    // Replaced by a current decision, or ended with nothing in its place (#10): either way it no longer applies.
    const ended = d.retiredReason === 'expired' && !currentByTopic.has(d.topicKey);
    if ((currentByTopic.has(d.topicKey) || ended) && !previous.some(p => p.topicKey === d.topicKey)) previous.push(d);
  }

  const recorded = await db.query<OpenItem>(
    'select project_id as "projectId", topic_key as "topicKey", label, note from open_items where project_id = $1', [project.id]);
  // Lines in the documents that say something is not settled (案・検討・保留…), with where they are (SC-23, S21).
  const fromDocs = await findOpenLines(db, project.id, ceiling, aliases, all);
  const open = [...recorded, ...fromDocs];

  // 4. Documents from every adapter, already scoped to this project and ceiling inside the query.
  const limit = req.docLimit ?? 3;
  const documents: AnnotatedDocument[] = [];
  const unavailable: { adapterId: string; reason: string }[] = [];
  let truncated = false;
  for (const a of adapters) {
    try {
      const rows = await a.search({ text: req.query, projectIds: [project.id], limit: limit + 1, locale: 'ja', ceiling });
      if (rows.length > limit) truncated = true;
      for (const r of rows.slice(0, limit)) {
        documents.push({ source: r.source, snippet: r.snippet, annotations: annotate(normalize(r.snippet, aliases), expired, candidates, currentByTopic) });
      }
    } catch (e) {
      unavailable.push({ adapterId: a.id, reason: String((e as Error).message ?? e) });
    }
  }

  // 5. No approved amount yet for a topic (price, maintenance fee, ...): say so when documents disagree about it (#9).
  const hasCurrentMoney = current.some(d => d.value.type === 'money');
  const approvedTopics = new Set(current.filter(d => d.value.type === 'money').map(d => moneyTopicOf(d.label)));
  // A project where the team has never approved anything may not be about clients at all (articles, notes) and its
  // amounts and dates may be examples. There, disagreements are mentioned only when the request is about amounts
  // (or dates); a team's first day with client documents still gets them when it asks for a quote (#80).
  const everApproved = all.some(d => !!d.approvedAt);
  const showMoney = everApproved || ASKS_MONEY.test(req.query);
  const showDates = everApproved || ASKS_DATE.test(req.query);
  const found = showMoney ? await findMoneyConflicts(db, project.id, ceiling, aliases, approvedTopics) : [];
  // A money candidate on that topic is already waiting for approval: point to it instead of offering another draft.
  const pendingFor = (c: MoneyConflict) => candidates.find(d => d.value.type === 'money' && moneyTopicOf(d.label) === c.topic);
  const conflicts = found.map(c => (pendingFor(c) ? { ...c, draft: undefined } : c));
  // Deadlines (納期・稼働日) the documents disagree about, while the team has recorded none for that topic (#9).
  const datedTopics = new Set(current.map(d => dateTopicOf(d.label)).filter(t => t !== undefined));
  const dateConflicts = showDates ? await findDateConflicts(db, project.id, ceiling, datedTopics) : [];
  const pendingDate = (c: DateConflict) => candidates.find(d => dateTopicOf(d.label) === c.topic);
  // 5b. An approved amount exists, and a newer document says another amount was decided (SC-23, S20).
  const docCandidates = hasCurrentMoney ? await findDocCandidates(db, project.id, ceiling, aliases, all, current) : [];

  // 5c. "これまでの経緯": decisions and documents in date order.
  const history = asksForHistory(req.query) ? await projectHistory(db, project.id, ceiling, all, { current: new Set(current.map(d => d.id)) }) : undefined;

  // 6. Cautions and the citation line the AI is asked to print.
  const cautions = [
    ...conflicts.map(c => conflictCaution(c, pendingFor(c))),
    ...dateConflicts.map(c => dateConflictCaution(c, pendingDate(c))),
    ...(matchedBy === 'search' ? [`依頼に案件名がなかったため、資料の内容から「${project.name}」の話と判断しました。違う場合は案件名を添えて頼み直してください`] : []),
    ...docCandidates.map(docCandidateCaution),
    ...recorded.map(o => `${o.label}は未確定。確定事項として書かない`),
    ...(fromDocs.length ? ['「■ 未確定」の資料の記載は、まだ決まっていないこと。確定事項として書かず、書くときは「未確定」と添える'] : []),
    ...candidates.map(c => `${c.label}の${fmtValue(c)}は未承認の候補。現行として扱わない`),
    ...scheduled.map(s => `${s.label}は${s.validFrom}から${fmtValue(s)}に変わる（承認済み・適用前）`),
  ];
  // Current decisions that may be over (SC-55): said as a fact; they go on applying until a person ends them.
  const ending = maybeEnded(current, asOf, iso => localDate(iso)!).map(m => ({ id: m.decision.id, label: m.decision.label,
    why: m.suggested ? `終わったとの記録があり、人の確認待ち（${m.suggested.source.title ?? m.suggested.source.uri}：${m.suggested.source.quote ?? ''}）` : `書かれている日（${m.due!.date}）を過ぎている` }));
  const waiting = current.filter(d => d.status === 'approved' && conditional(d) && !ending.some(e => e.id === d.id)).map(d => d.label);
  const approvals = [...new Set(current.map(d => mmdd(localDate(d.approvedAt))))].filter(Boolean);
  const citation = current.length
    ? `${project.name}案件（${approvals.join('・')}承認記録）`
    : `${project.name}案件（承認済みの決定なし）`;
  const usedMemory = memoryLine({ current, previous, documents, history, docCandidates, candidates, conflicts, dateConflicts });

  return {
    ...base,
    workspaceId: project.workspace_id,
    project: { id: project.id, name: project.name, matchedBy },
    current: current.map(view),
    previous: previous.map(view),
    open,
    documents,
    unavailableSources: unavailable,
    cautions,
    conflicts,
    ...(dateConflicts.length ? { dateConflicts } : {}),
    docCandidates,
    ...(ending.length ? { maybeEnded: ending.map(({ label, why }) => ({ label, why })) } : {}),
    ...(waiting.length ? { conditional: waiting } : {}),
    ...(history ? { history } : {}),
    citation,
    ...(usedMemory ? { memoryLine: usedMemory } : {}),
    truncated,
  };
}

/**
 * One line that says which of the team's records an answer rests on (SC-32): the decisions with their approval days,
 * how much of the history and how many documents, and the old or unapproved values that were not used.
 * Only when something was found; an unknown project or an empty one gets no line.
 */
export function memoryLine(m: {
  current: Decision[]; previous: Decision[]; documents: AnnotatedDocument[];
  history?: { entries: import('./history').HistoryEntry[] }; docCandidates: DocCandidate[]; candidates: Decision[]; conflicts?: MoneyConflict[]; dateConflicts?: DateConflict[];
}): string | undefined {
  const entries = m.history?.entries ?? [];
  if (!m.current.length && !entries.length && !m.documents.length) return undefined;
  const MAX = 4;
  const parts = m.current.slice(0, MAX).map(d => `${d.label} ${fmtValue(d)}（${mmdd(localDate(d.approvedAt))}承認）`);
  if (m.current.length > MAX) parts.push(`ほかの決定${m.current.length - MAX}件`);
  if (!m.current.length) parts.push('承認済みの決定はまだなし');
  if (entries.length) parts.push(`これまでの記録${entries.length}件（${mmdd(entries[0].date)}〜${mmdd(entries[entries.length - 1].date)}）`);
  const docs = new Set([...m.documents.map(d => d.source.uri), ...entries.filter(e => e.kind === 'document').map(e => e.source?.docId)].filter(Boolean));
  if (docs.size) parts.push(`資料${docs.size}件`);
  // What the records kept out of the answer.
  const notUsed: string[] = [];
  const staleTopics = new Set(m.documents.flatMap(d => d.annotations.filter(a => a.kind === 'superseded_value').map(a => a.decisionId)));
  for (const cur of m.current.filter(c => staleTopics.has(c.id))) {
    const old = m.previous.find(p => p.topicKey === cur.topicKey);
    if (old) notUsed.push(`資料にある古い${fmtValue(old)}は現行として使っていません`);
  }
  for (const c of m.docCandidates) notUsed.push(`資料にある${yen(c.draft.amount)}はチームで未承認のため使っていません`);
  for (const c of m.candidates.filter(c => c.value.type === 'money')) notUsed.push(`承認待ちの${fmtValue(c)}は使っていません`);
  for (const c of m.conflicts ?? []) notUsed.push(`${c.label}は資料どうしで食い違っていて、チームで承認された金額はまだありません`);
  for (const c of m.dateConflicts ?? []) notUsed.push(`${c.label}は資料どうしで食い違っていて、チームで承認された日付はまだありません`);
  return `チームの記録から：${[parts.join('、'), ...notUsed].join('。')}`;
}

/** Candidates read from a project's documents (S20), for the approval page. */
export async function docCandidatesFor(db: Db, projectId: string, ceiling: Classification, asOf = localDate(new Date().toISOString())!): Promise<DocCandidate[]> {
  const { all, current } = await decisionState(db, projectId, asOf, ceiling);
  if (!current.some(d => d.value.type === 'money')) return [];
  return findDocCandidates(db, projectId, ceiling, await aliasMap(db), all, current);
}

/** Decisions of one project as of a business date, split the way the pack and the annotations need them. */
async function decisionState(db: Db, projectId: string, asOf: string, ceiling: Classification) {
  const all = (await decisionsFor(db, projectId)).filter(d => withinCeiling(d.classification, ceiling));
  const current = all.filter(d => isCurrent(d, asOf));
  const currentByTopic = new Map(current.map(d => [d.topicKey, d]));
  const expired = all.filter(d => isEffectiveKind(d) && d.validTo && d.validTo <= asOf);
  const scheduled = all.filter(d => isEffectiveKind(d) && d.validFrom && d.validFrom > asOf);
  const candidates = all.filter(d => d.status === 'candidate');
  return { all, current, currentByTopic, expired, scheduled, candidates };
}

export interface DocumentRequest {
  userId: string;
  id: string; // "doc:<id>" or "<id>"
  destination: DestinationProfile;
  asOf?: string;
}

export type DocumentResult =
  | { found: false }
  | { found: true; id: string; title: string; project: string; projectId: string; updatedAt: string; body: string; annotations: Annotation[] };

/**
 * Full text of one document, through the same checks as search: the user's projects and the destination's ceiling.
 * Missing and not-allowed look the same, so the answer does not reveal that a document exists.
 */
export async function getDocument(db: Db, req: DocumentRequest): Promise<DocumentResult> {
  const id = req.id.replace(/^doc:/, '');
  const allowed = await allowedProjectIds(db, req.userId);
  const ceiling = req.destination.ceiling;
  const okClasses = CLASSIFICATION_ORDER.slice(0, CLASSIFICATION_ORDER.indexOf(ceiling) + 1);
  const [doc] = await db.query(
    `select d.id, d.title, d.body, d.updated_at, d.project_id, p.name as project_name from documents d join projects p on p.id = d.project_id
     where d.id = $1 and d.project_id = any($2::text[]) and d.classification = any($3::text[])`,
    [id, allowed, okClasses],
  );
  if (!doc) return { found: false };
  const asOf = req.asOf ?? localDate(new Date().toISOString())!;
  const { expired, candidates, currentByTopic } = await decisionState(db, doc.project_id, asOf, ceiling);
  const aliases = await aliasMap(db);
  return {
    found: true, id: `doc:${doc.id}`, title: doc.title, project: doc.project_name, projectId: doc.project_id,
    updatedAt: new Date(doc.updated_at).toISOString(), body: doc.body,
    annotations: annotate(normalize(doc.body, aliases), expired, candidates, currentByTopic),
  };
}

/** Mark money amounts in a document that no longer hold, or were never approved. */
/**
 * What the AI should do about disagreeing amounts.
 * Grounded (the newest statement says it was decided and names who approved it): write that amount, say where it comes
 * from and that the team has not recorded it yet, and offer to record it. Otherwise: ask which amount before writing.
 */
function conflictCaution(c: MoneyConflict, pending?: Decision): string {
  const amounts = c.values.map(v => yen(v.amount)).join('・');
  const latest = `${describeMention(c.latest)}で、${yen(c.latest.amount)}`;
  const grounded = c.latest.signal === 'decided' && c.draft?.approverInDoc;
  const head = `${c.label}について、資料どうしで食い違いがある（${amounts}）。チームで承認された記録はまだない。最も新しい記載は${latest}。`;
  const act = grounded
    ? `この資料には承認者（${c.draft!.approverInDoc}）の名前があるので、この金額で書いてよい。そのとき、根拠の資料（日付と題名）と、チームの正式な記録はまだないことを、利用者に必ず伝える。`
    : `決定や承認者を示す資料がないので、金額を書く前に、どれで進めるかを利用者に聞く。`;
  const record = pending
    ? `${fmtValue(pending)}が承認待ちの候補として記録済み。新しい候補は出さず、承認を待っていることを利用者に伝える。`
    : `金額が決まったら、承認待ちの候補として記録するかを利用者に聞く${c.draft ? '（上の「候補の下書き」をそのまま使える）' : ''}。`;
  return head + act + record;
}

// Requests about amounts or about dates (#80). Words only: a request that names neither does not need the disagreement.
const ASKS_MONEY = /見積|価格|料金|金額|費用|値段|単価|月額|年額|請求|いくら|円|値上げ|値下げ|予算|コスト/;
const ASKS_DATE = /納期|納品|納入|稼働|日程|スケジュール|いつ|時期|期限|締め切り|締切|リリース|開始日/;

/**
 * What the AI should do about disagreeing deadlines (#9). Same as amounts: a newest statement that says it was agreed
 * and names who approved it may be used, with its source; otherwise ask which date before writing one to the client.
 */
function dateConflictCaution(c: DateConflict, pending?: Decision): string {
  const dates = c.values.map(v => v.span.text).join('・');
  const head = `${c.label}について、資料どうしで食い違いがある（${dates}）。チームで承認された記録はまだない。最も新しい記載は${describeDateMention(c.latest)}で、${c.latest.span.text}。`;
  const approver = c.latest.approverInDoc;
  const act = approver
    ? `この資料には承認者（${approver}）の名前があるので、この日付で書いてよい。そのとき、根拠の資料（日付と題名）と、チームの正式な記録はまだないことを、利用者に必ず伝える。`
    : `取引先あての文面に${c.label}を書く前に、どの日付で進めるかを利用者に聞く。`;
  const record = pending
    ? `${pending.label}の候補（${fmtValue(pending)}）が承認待ちとして記録済み。新しい候補は出さず、承認を待っていることを利用者に伝える。`
    : `日付が決まったら、承認待ちの候補として記録するかを利用者に聞く。`;
  return head + act + record;
}

/** A newer document says another amount was decided: keep to the current one until the team approves (S20). */
function docCandidateCaution(c: DocCandidate): string {
  const doc = `${c.docDate}の「${c.draft.sourceTitle}」`;
  return `${c.current.label}の現行は${fmtValue(c.current)}（チームで承認済み）。それより新しい${doc}に${yen(c.draft.amount)}と` +
    `承認者（${c.draft.approverInDoc ?? '記載あり'}）が書かれているが、チームではまだ承認されていない。承認されるまでは現行の${yen(amountOf(c.current))}で書く。` +
    `資料に新しい金額があることと、承認する人が承認ページで確かめられることを、利用者に伝える。`;
}
const amountOf = (d: Decision) => (d.value.type === 'money' ? d.value.amount : 0);

export function annotate(normBody: string, expired: Decision[], candidates: Decision[], currentByTopic: Map<string, Decision>): Annotation[] {
  const amounts = new Set(moneyAmounts(normBody));
  const out: Annotation[] = [];
  for (const [topic, cur] of currentByTopic) {
    if (cur.value.type !== 'money') continue;
    if (amounts.has(cur.value.amount)) continue; // the document already states the current value
    const stale = expired.filter(d => d.topicKey === topic && d.value.type === 'money' && amounts.has(d.value.amount));
    if (stale.length) {
      const olds = stale.map(d => yen((d.value as any).amount)).join('・');
      out.push({
        kind: 'superseded_value', decisionId: cur.id,
        message: `この文書の${cur.label}${olds}は現行ではない。現行は${fmtValue(cur)}、${mmdd(cur.validFrom)}から適用（${mmdd(localDate(cur.approvedAt))}承認）`,
      });
    }
  }
  for (const c of candidates.filter(d => d.value.type === 'money')) {
    if (amounts.has((c.value as any).amount)) {
      out.push({ kind: 'unapproved', decisionId: c.id, message: `この文書の${fmtValue(c)}は未承認の候補（${c.label}）。現行として扱わない` });
    }
  }
  return out;
}
