import { randomUUID } from 'node:crypto';
import type { Db } from './db';
import { can } from './permissions';
import type { Classification, Decision, DecisionOrigin, DecisionReason, DecisionValue, EndSuggestion, ISODate, SourceRef, SubjectRef } from './types';

export interface ProposeInput {
  projectId: string;
  topicKey: string;
  label: string;
  value: DecisionValue;
  /** The day it was decided (SC-51). */
  decidedOn?: ISODate;
  validFrom?: ISODate;
  sources: SourceRef[];
  reason?: DecisionReason;
  origin?: DecisionOrigin;
  /** Approved decisions on other topics this one replaces (#82). */
  replaces?: string[];
  by: SubjectRef;
  classification?: Classification;
  /** Replaying a shared-folder event: keep its id and time. */
  id?: string;
  at?: Date;
  /** Replaying: the author's membership was checked when the event was written. */
  trusted?: boolean;
}

const json = (v: unknown) => JSON.stringify(v);
const parse = (v: any) => (typeof v === 'string' ? JSON.parse(v) : v);

/** Dates come back as text (`::text`) so no engine or time zone can shift them. */
const DECISION_COLS = `id, workspace_id, project_id, topic_key, label, value, status, retired_reason,
  valid_from::text as valid_from, valid_to::text as valid_to, recorded_at, recorded_by,
  approved_by, approved_at, sources, classification, supersedes, reason, replaces, replaced_by, decided_on::text as decided_on, origin, outcome_note, end_suggested, end_kept`;

function rowToDecision(r: any): Decision {
  return {
    id: r.id,
    workspaceId: r.workspace_id,
    projectId: r.project_id,
    topicKey: r.topic_key,
    label: r.label,
    value: parse(r.value),
    status: r.status,
    retiredReason: r.retired_reason ?? undefined,
    decidedOn: r.decided_on ?? undefined,
    validFrom: r.valid_from ?? undefined,
    validTo: r.valid_to ?? undefined,
    recordedAt: new Date(r.recorded_at).toISOString(),
    recordedBy: parse(r.recorded_by),
    approvedBy: r.approved_by ? parse(r.approved_by) : undefined,
    approvedAt: r.approved_at ? new Date(r.approved_at).toISOString() : undefined,
    sources: parse(r.sources),
    classification: r.classification,
    supersedes: r.supersedes ?? undefined,
    reason: r.reason ? parse(r.reason) : undefined,
    origin: r.origin ?? undefined,
    outcomeNote: r.outcome_note ?? undefined,
    replaces: r.replaces ? parse(r.replaces) : undefined,
    replacedBy: r.replaced_by ? parse(r.replaced_by) : undefined,
    endSuggested: r.end_suggested ? parse(r.end_suggested) : undefined,
    endKept: r.end_kept ? parse(r.end_kept) : undefined,
  };
}

/** A comment as it is kept: trimmed, at most 300 characters, and absent rather than empty. */
export const cleanNote = (s: unknown): string | undefined => (typeof s === 'string' && s.trim() ? s.trim().slice(0, 300) : undefined);

interface Named { id: string; name: string; aliases: string[] }

/**
 * The project meant by a given name: its id, name or an alias, exactly or after evening out width, case, spaces and
 * a trailing 「案件」「の件」. Never a partial match: a name that only looks similar is another project (SC-50).
 */
export function projectNamed<P extends Named>(projects: P[], given: string): P | undefined {
  const g = given.trim();
  if (!g) return undefined;
  const even = (s: string) => s.normalize('NFKC').toLowerCase().replace(/\s+/g, '');
  const names = (p: P) => [p.id, p.name, ...p.aliases];
  const find = (s: string) => projects.find(p => names(p).some(n => even(n) === s));
  return projects.find(p => p.id === g) ?? projects.find(p => names(p).includes(g))
    ?? find(even(g)) ?? find(even(g).replace(/(?:の案件|案件|の件)$/, ''));
}

/** The project id for what the AI passed (id, name or alias); left as given when there is no such project. */
export async function resolveProjectId(db: Db, given: string): Promise<string> {
  return projectNamed(await db.query<Named>('select id, name, aliases from projects order by id'), given)?.id ?? given.trim();
}

/** Record a candidate. Members may propose; nothing becomes current without an approver. */
export async function propose(db: Db, input: ProposeInput): Promise<Decision> {
  const [p] = await db.query('select workspace_id, default_classification from projects where id = $1', [input.projectId]);
  if (!p) throw new Error(`unknown project ${input.projectId}`);
  if (!input.trusted && input.by.type === 'user' && !(await can(db, input.by.id, 'member', input.projectId)) && !(await can(db, input.by.id, 'approver', input.projectId))) {
    throw new Error('forbidden: not a member of the project');
  }
  const id = input.id ?? randomUUID();
  const at = (input.at ?? new Date()).toISOString();
  return db.tx(async tx => {
    await tx.query(
      `insert into decisions (id, workspace_id, project_id, topic_key, label, value, status, valid_from, recorded_by, sources, classification, recorded_at, reason, replaces, decided_on, origin)
       values ($1,$2,$3,$4,$5,$6::jsonb,'candidate',$7::date,$8::jsonb,$9::jsonb,$10,$11,$12::jsonb,$13::jsonb,$14::date,$15)`,
      [id, p.workspace_id, input.projectId, input.topicKey, input.label, json(input.value), input.validFrom ?? null,
       json(input.by), json(input.sources), input.classification ?? p.default_classification, at, input.reason?.text ? json(input.reason) : null,
       input.replaces?.length ? json(input.replaces) : null, input.decidedOn ?? null, input.origin ?? null],
    );
    await tx.query(`insert into decision_events (decision_id, at, by, type) values ($1, $2, $3::jsonb, 'proposed')`, [id, at, json(input.by)]);
    const [row] = await tx.query(`select ${DECISION_COLS} from decisions where id = $1`, [id]);
    return rowToDecision(row);
  });
}

/**
 * Approve a candidate. The approved decision on the same topic is retired as superseded and its validity
 * closes at the new decision's start date. Approvers only; never exposed to AI clients.
 */
export async function approve(db: Db, decisionId: string, approverId: string, at: Date = new Date(), note?: string): Promise<Decision> {
  return db.tx(async tx => {
    const [cand] = await tx.query(`select ${DECISION_COLS} from decisions where id = $1 for update`, [decisionId]);
    if (!cand) throw new Error('unknown decision');
    if (cand.status !== 'candidate' && cand.status !== 'on_hold') throw new Error(`cannot approve a ${cand.status} decision`);
    if (!(await can(tx, approverId, 'approver', cand.project_id))) throw new Error('forbidden: not an approver of the project');

    const by = json({ type: 'user', id: approverId });
    const validFrom: string = cand.valid_from ?? localDate(at);
    const [prev] = await tx.query(
      `select id from decisions where project_id = $1 and topic_key = $2 and status = 'approved' for update`,
      [cand.project_id, cand.topic_key],
    );
    if (prev) {
      await tx.query(`update decisions set status = 'retired', retired_reason = 'superseded', valid_to = $2::date where id = $1`, [prev.id, validFrom]);
      await tx.query(`insert into decision_events (decision_id, at, by, type, note) values ($1,$2,$3::jsonb,'retired',$4)`,
        [prev.id, at.toISOString(), by, `superseded by ${decisionId}`]);
    }
    await tx.query(
      `update decisions set status = 'approved', approved_by = $2::jsonb, approved_at = $3, valid_from = $4::date, supersedes = $5, outcome_note = $6 where id = $1`,
      [decisionId, by, at.toISOString(), validFrom, prev ? prev.id : null, note ?? null],
    );
    await tx.query(`insert into decision_events (decision_id, at, by, type, note) values ($1,$2,$3::jsonb,'approved',$4)`, [decisionId, at.toISOString(), by, note ?? null]);
    for (const rid of parse(cand.replaces) ?? []) await settleReplaced(tx, rid, at, by);
    const [row] = await tx.query(`select ${DECISION_COLS} from decisions where id = $1`, [decisionId]);
    return rowToDecision(row);
  });
}

export async function reject(db: Db, decisionId: string, approverId: string, note?: string, at: Date = new Date()) {
  return db.tx(async tx => {
    const [cand] = await tx.query('select project_id, status from decisions where id = $1 for update', [decisionId]);
    if (!cand || cand.status !== 'candidate') throw new Error('only candidates can be rejected');
    if (!(await can(tx, approverId, 'approver', cand.project_id))) throw new Error('forbidden: not an approver of the project');
    await tx.query(`update decisions set status = 'rejected', outcome_note = $2 where id = $1`, [decisionId, note ?? null]);
    await tx.query(`insert into decision_events (decision_id, at, by, type, note) values ($1,$2,$3::jsonb,'rejected',$4)`,
      [decisionId, at.toISOString(), json({ type: 'user', id: approverId }), note ?? null]);
    const [r] = await tx.query('select replaces from decisions where id = $1', [decisionId]);
    for (const rid of parse(r?.replaces) ?? []) await settleReplaced(tx, rid, at, json({ type: 'user', id: approverId }));
  });
}

/**
 * A decision that candidates replace (a・b・c, with a', c' and not-b each naming it) is retired once none of them is
 * still waiting and at least one was approved: until then a, b and c all hold, so approving not-b alone never drops a
 * and c (#82). It ends on the latest start day of the approved ones.
 */
async function settleReplaced(tx: Db, rid: string, at: Date, by: string) {
  const [d] = await tx.query(`select status from decisions where id = $1`, [rid]);
  if (d?.status !== 'approved') return;
  const naming = await tx.query<{ id: string; status: string; valid_from: string | null }>(
    `select id, status, valid_from::text as valid_from from decisions where replaces @> $1::jsonb`, [json([rid])]);
  if (naming.some(n => n.status === 'candidate' || n.status === 'on_hold')) return;
  const approved = naming.filter(n => n.status === 'approved' || n.status === 'retired');
  if (!approved.length) return;
  const validTo = approved.map(n => n.valid_from ?? localDate(at)).sort().at(-1)!;
  await retireAsReplaced(tx, rid, approved.map(n => n.id), validTo, at, by);
}

async function retireAsReplaced(tx: Db, rid: string, replacedBy: string[], validTo: string, at: Date, by: string, note?: string) {
  await tx.query(`update decisions set status = 'retired', retired_reason = 'superseded', valid_to = $2::date, replaced_by = $3::jsonb where id = $1`,
    [rid, validTo, json(replacedBy)]);
  await tx.query(`insert into decision_events (decision_id, at, by, type, note) values ($1,$2,$3::jsonb,'retired',$4)`,
    [rid, at.toISOString(), by, note ?? `superseded by ${replacedBy.join(',')}`]);
}

/**
 * Replace an approved decision by approved decisions on other topics: one that held several decisions, split into one
 * per decision (#82). It is not deleted; it is retired as superseded on `validTo` (default: the latest start day of
 * the replacing ones) and keeps pointing at them. Approvers only.
 */
export async function replace(db: Db, decisionId: string, approverId: string, replacedBy: string[], validTo?: ISODate, note?: string, at: Date = new Date()) {
  if (!replacedBy.length) throw new Error('nothing to replace it with');
  return db.tx(async tx => {
    const [d] = await tx.query('select project_id, status from decisions where id = $1 for update', [decisionId]);
    if (!d || d.status !== 'approved') throw new Error('only approved decisions can be replaced');
    if (!(await can(tx, approverId, 'approver', d.project_id))) throw new Error('forbidden: not an approver of the project');
    const by = await tx.query<{ id: string; project_id: string; status: string; valid_from: string | null }>(
      `select id, project_id, status, valid_from::text as valid_from from decisions where id = any($1::text[])`, [replacedBy]);
    if (by.length !== replacedBy.length || by.some(b => b.project_id !== d.project_id || b.status !== 'approved')) {
      throw new Error('it can only be replaced by approved decisions of the same project');
    }
    const end = validTo ?? by.map(b => b.valid_from ?? localDate(at)).sort().at(-1)!;
    await retireAsReplaced(tx, decisionId, replacedBy, end, at, json({ type: 'user', id: approverId }), note);
  });
}

/**
 * End an approved decision without a new one in its place (a limited-time price ends, a rule is dropped: O-01, #10).
 * It applies until `endDate` (exclusive, like valid_to after a replacement) and is then shown as ended. Approvers only.
 */
export async function expire(db: Db, decisionId: string, approverId: string, endDate: ISODate, note?: string, at: Date = new Date()) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(endDate)) throw new Error('end date must be YYYY-MM-DD');
  return db.tx(async tx => {
    const [d] = await tx.query('select project_id, status, valid_from::text as valid_from from decisions where id = $1 for update', [decisionId]);
    if (!d || d.status !== 'approved') throw new Error('only approved decisions can be ended');
    if (!(await can(tx, approverId, 'approver', d.project_id))) throw new Error('forbidden: not an approver of the project');
    if (d.valid_from && endDate <= d.valid_from) throw new Error('the end date must be after the start date');
    await tx.query(`update decisions set status = 'retired', retired_reason = 'expired', valid_to = $2::date where id = $1`, [decisionId, endDate]);
    await tx.query(`insert into decision_events (decision_id, at, by, type, note) values ($1,$2,$3::jsonb,'expired',$4)`,
      [decisionId, at.toISOString(), json({ type: 'user', id: approverId }), note ?? null]);
  });
}

/** What tells one set of grounds from another: a person who saw these and kept the decision is not asked about them again. */
const groundsKey = (s: SourceRef) => `${s.uri}\n${s.quote ?? ''}`;

/**
 * Note that an approved decision seems to be over, with where that is written (SC-55). Members may; it goes on
 * applying until an approver ends it (`expire`) or says it still holds (`keepGoing`).
 */
export async function suggestEnd(db: Db, decisionId: string, s: { by: SubjectRef; source: SourceRef; endedOn?: ISODate; trusted?: boolean }, at: Date = new Date()) {
  return db.tx(async tx => {
    const [d] = await tx.query(`select ${DECISION_COLS} from decisions where id = $1 for update`, [decisionId]);
    if (!d || d.status !== 'approved') throw new Error('only approved decisions can be ended');
    if (!s.trusted && !(await can(tx, s.by.id, 'member', d.project_id)) && !(await can(tx, s.by.id, 'approver', d.project_id))) throw new Error('forbidden: not a member of the project');
    if (rowToDecision(d).endKept?.seen.includes(groundsKey(s.source))) throw new Error('already kept on these grounds');
    const kept: EndSuggestion = { at: at.toISOString(), by: s.by, source: s.source, ...(s.endedOn ? { endedOn: s.endedOn } : {}) };
    await tx.query('update decisions set end_suggested = $2::jsonb where id = $1', [decisionId, json(kept)]);
    await tx.query(`insert into decision_events (decision_id, at, by, type, note) values ($1,$2,$3::jsonb,'end_suggested',$4)`,
      [decisionId, at.toISOString(), json(s.by), s.source.quote ?? null]);
  });
}

/** A person says the decision still holds: the question goes away, and does not come back on the same grounds (SC-55). */
export async function keepGoing(db: Db, decisionId: string, approverId: string, at: Date = new Date()) {
  return db.tx(async tx => {
    const [row] = await tx.query(`select ${DECISION_COLS} from decisions where id = $1 for update`, [decisionId]);
    if (!row || row.status !== 'approved') throw new Error('only approved decisions can be ended');
    if (!(await can(tx, approverId, 'approver', row.project_id))) throw new Error('forbidden: not an approver of the project');
    const d = rowToDecision(row);
    const by = { type: 'user' as const, id: approverId };
    const seen = [...(d.endKept?.seen ?? []), ...(d.endSuggested ? [groundsKey(d.endSuggested.source)] : [])];
    await tx.query('update decisions set end_suggested = null, end_kept = $2::jsonb where id = $1', [decisionId, json({ at: at.toISOString(), by, seen })]);
    await tx.query(`insert into decision_events (decision_id, at, by, type) values ($1,$2,$3::jsonb,'end_kept')`, [decisionId, at.toISOString(), json(by)]);
  });
}

export async function decisionsFor(db: Db, projectId: string): Promise<Decision[]> {
  const rows = await db.query(`select ${DECISION_COLS} from decisions where project_id = $1 order by recorded_at`, [projectId]);
  return rows.map(rowToDecision);
}

/** Which value was approved and in force for a topic on a given business date. */
export async function valueAsOf(db: Db, projectId: string, topicKey: string, date: ISODate): Promise<Decision | undefined> {
  const [row] = await db.query(
    `select ${DECISION_COLS} from decisions
     where project_id = $1 and topic_key = $2 and approved_at is not null
       and (status = 'approved' or (status = 'retired' and retired_reason in ('superseded', 'expired')))
       and valid_from <= $3::date and (valid_to is null or valid_to > $3::date)
     order by valid_from desc limit 1`,
    [projectId, topicKey, date],
  );
  return row ? rowToDecision(row) : undefined;
}

/** Calendar date in the display time zone. */
export function localDate(d: Date, tz = process.env.SB_DISPLAY_TZ ?? 'Asia/Tokyo'): string {
  return d.toLocaleDateString('sv-SE', { timeZone: tz });
}
