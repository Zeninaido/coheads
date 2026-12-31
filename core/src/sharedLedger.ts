// Team trial without a server: the decision ledger lives inside the shared folder (Google Drive, Box, OneDrive…).
//
//   <folder>/.coheads/events/<time>-<id>.json   one file per event, never edited, so sync tools never conflict
//   <folder>/.coheads/team.json                 optional, older form: { "approvers": ["佐藤", ...] } (read as the starting list)
//
// Who may approve is set on the approval page and recorded as events too (approver_added / approver_removed),
// so the list has the same history and sync behavior as the decisions. An empty list means "every member" (trial).
// Every member's Coheads replays the event files into its own local index. Files that arrive late (sync delay)
// are handled by replaying from the start whenever the order changes.
//
// Trust model (trial): anyone who can write to the folder can write events. Approver names are checked against
// the approver list as of the event's time; while the list is empty, every member may approve. Server mode (WalkOn support) replaces this.
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Db } from './db';
import { approve, cleanNote, expire, keepGoing, propose, reject, replace, suggestEnd } from './ledger';
import { grant } from './permissions';
import type { Classification, DecisionOrigin, DecisionReason, DecisionValue, ISODate, SourceRef } from './types';

export type LedgerEvent =
  | { v: 1; type: 'proposed'; at: string; by: string; decisionId: string; projectId: string; topicKey: string; label: string;
      value: DecisionValue; validFrom?: ISODate; sources: SourceRef[]; classification?: Classification;
      /** Optional (SC-30); older versions skip a field they do not know. */
      reason?: DecisionReason;
      /** Optional (SC-51): the day it was decided, apart from the day it starts to apply. */
      decidedOn?: ISODate;
      /** Optional (#82): approved decisions on other topics this candidate replaces. */
      replaces?: string[];
      /** Optional (SC-53): picked up by the AI, or put forward by a person. */
      origin?: DecisionOrigin }
  | { v: 1; type: 'approved'; at: string; by: string; decisionId: string; note?: string } // note: SC-53
  | { v: 1; type: 'rejected'; at: string; by: string; decisionId: string; note?: string }
  | { v: 1; type: 'expired'; at: string; by: string; decisionId: string; validTo: string; note?: string } // ended, no replacement (#10)
  // Replaced by approved decisions on other topics: one that held several, split one per decision (#82). Not deleted.
  | { v: 1; type: 'replaced'; at: string; by: string; decisionId: string; replacedBy: string[]; validTo?: string; note?: string }
  // It seems to be over, with where that is written; and a person saying it still holds (SC-55). Neither ends it.
  | { v: 1; type: 'end_suggested'; at: string; by: string; decisionId: string; source: SourceRef; endedOn?: ISODate }
  | { v: 1; type: 'end_kept'; at: string; by: string; decisionId: string }
  | { v: 1; type: 'approver_added' | 'approver_removed'; at: string; by: string; name: string }
  // Which version each member runs, written once per member and version, so members on an older one are told (#1).
  | { v: 1; type: 'version_used'; at: string; by: string; version: string };

export type ApproverEvent = Extract<LedgerEvent, { name: string }>;
const isApproverEvent = (ev: LedgerEvent): ev is ApproverEvent => ev.type === 'approver_added' || ev.type === 'approver_removed';
const KNOWN_TYPES = new Set(['proposed', 'approved', 'rejected', 'expired', 'replaced', 'end_suggested', 'end_kept', 'approver_added', 'approver_removed', 'version_used']);
// A record this version cannot read (a newer Coheads wrote it). It is skipped, and noted so people are told to update.
const NEWER = 'newer version: ';
const WAITING = 'waiting for candidate: ';
// A record of a project whose folder has not arrived (sync brings a new project's records before its folder).
const NO_PROJECT = 'unknown project ';
// Raised when this version keeps something from the records that earlier ones skipped (2: origin and comments, SC-53),
// so a store filled by an earlier version reads the folder again once.
const REPLAY_FORMAT = 2;

const dirs = (root: string) => ({ base: join(root, '.coheads'), events: join(root, '.coheads', 'events') });

export function readTeam(root: string): { approvers?: string[] } {
  const f = join(dirs(root).base, 'team.json');
  if (!existsSync(f)) return {};
  try { return JSON.parse(readFileSync(f, 'utf8')); } catch { return {}; }
}

/** Write one event file (atomically: temp name, then rename). Returns the file name. */
export function writeEvent(root: string, ev: LedgerEvent): string {
  const { events } = dirs(root);
  mkdirSync(events, { recursive: true });
  const name = `${ev.at.replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}.json`;
  const tmp = join(events, `.${name}.tmp`);
  writeFileSync(tmp, JSON.stringify(ev, null, 2));
  renameSync(tmp, join(events, name));
  return name;
}

function listEvents(root: string): string[] {
  const { events } = dirs(root);
  if (!existsSync(events)) return [];
  // File names start with the event time, so name order is time order.
  return readdirSync(events).filter(n => n.endsWith('.json') && !n.startsWith('.')).sort();
}

async function ensureTables(db: Db) {
  await db.exec(`create table if not exists shared_events_applied (name text primary key, ok boolean not null, note text);
    create table if not exists shared_approver_changes (seq serial primary key, at text not null, by text not null, kind text not null, who text not null);
    create table if not exists shared_versions (name text primary key, version text not null, at text not null);
    create table if not exists shared_replay_format (v int not null);`);
}

/** The approver list now: team.json (older form) as the start, then every accepted change in order. Empty = every member. */
async function approverList(db: Db, root: string): Promise<string[]> {
  let list = [...(readTeam(root).approvers ?? [])];
  for (const c of await db.query<{ kind: string; who: string }>('select kind, who from shared_approver_changes order by seq')) {
    if (c.kind === 'approver_added') { if (!list.includes(c.who)) list.push(c.who); }
    else list = list.filter(n => n !== c.who);
  }
  return list;
}

/** Make the approver rights match the list (or, while it is empty, give them to every member). */
async function setApproverRights(db: Db, projectIds: string[], list: string[], people: Iterable<string> = []) {
  const members = (await db.query<{ subject_id: string }>(
    `select distinct subject_id from relation_tuples where relation = 'member' and resource_type = 'project' and resource_id = any($1::text[])`,
    [projectIds])).map(r => r.subject_id);
  const approvers = list.length ? list : [...new Set([...members, ...people])];
  await db.query(
    `delete from relation_tuples where relation = 'approver' and resource_type = 'project' and resource_id = any($1::text[]) and not (subject_id = any($2::text[]))`,
    [projectIds, approvers]);
  for (const pid of projectIds) {
    for (const who of approvers) await grant(db, { subject: { type: 'user', id: who }, relation: 'approver', resource: { type: 'project', id: pid } });
  }
}

export const cleanName = (s: string) => s.replace(/\s+/g, ' ').trim().slice(0, 40);

async function applyApproverChange(db: Db, root: string, ev: ApproverEvent, projectIds: string[]): Promise<string | undefined> {
  const name = cleanName(ev.name ?? '');
  if (!name) return 'empty name';
  const list = await approverList(db, root);
  // While nobody is listed every member may set the list; after that, only listed approvers may change it.
  if (list.length && !list.includes(ev.by)) return 'forbidden: not an approver';
  if (ev.type === 'approver_added' ? list.includes(name) : !list.includes(name)) return undefined; // nothing to change
  const insert = (who: string) => db.query('insert into shared_approver_changes (at, by, kind, who) values ($1, $2, $3, $4)', [ev.at, ev.by, 'approver_added', who]);
  // Whoever names the first approver is listed too, so nobody locks themselves out by naming only someone else.
  if (ev.type === 'approver_added' && !list.length && name !== ev.by) await insert(ev.by);
  await db.query('insert into shared_approver_changes (at, by, kind, who) values ($1, $2, $3, $4)', [ev.at, ev.by, ev.type, name]);
  await setApproverRights(db, projectIds, await approverList(db, root));
  return undefined;
}

async function applyOne(db: Db, root: string, ev: LedgerEvent, projectIds: string[]): Promise<string | undefined> {
  if ((ev as { v?: number }).v !== 1 || !KNOWN_TYPES.has(ev.type)) return NEWER + String((ev as { type?: unknown }).type);
  const at = new Date(ev.at);
  if (ev.type === 'expired' || ev.type === 'end_suggested' || ev.type === 'end_kept') {
    // Its approval has not arrived yet (clocks, sync): wait for it like an approval waits for its candidate.
    const [d] = await db.query<{ status: string }>('select status from decisions where id = $1', [ev.decisionId]);
    if (!d || d.status === 'candidate') return WAITING + ev.decisionId;
  }
  if (ev.type === 'replaced') {
    // It and the decisions replacing it must have arrived and been approved first.
    const ids = [ev.decisionId, ...(Array.isArray(ev.replacedBy) ? ev.replacedBy : [])];
    const rows = await db.query<{ id: string; status: string }>('select id, status from decisions where id = any($1::text[])', [ids]);
    const missing = ids.find(id => !rows.some(r => r.id === id && r.status !== 'candidate'));
    if (missing) return WAITING + missing;
  }
  if (ev.type === 'approved' || ev.type === 'rejected') {
    // Its candidate has not arrived yet (a member's clock was ahead, or the file is still syncing). Kept as waiting:
    // when the candidate's file comes in, everything is replayed and this one applies after it.
    const [d] = await db.query('select 1 from decisions where id = $1', [ev.decisionId]);
    if (!d) return WAITING + ev.decisionId;
  }
  if (ev.type === 'proposed') {
    if (!projectIds.includes(ev.projectId)) return NO_PROJECT + ev.projectId;
    await propose(db, { id: ev.decisionId, at, trusted: true, projectId: ev.projectId, topicKey: ev.topicKey, label: ev.label,
      value: ev.value, validFrom: ev.validFrom, decidedOn: /^\d{4}-\d{2}-\d{2}$/.test(ev.decidedOn ?? '') ? ev.decidedOn : undefined, sources: ev.sources ?? [], classification: ev.classification, by: { type: 'user', id: ev.by },
      reason: typeof ev.reason?.text === 'string' && ev.reason.text.trim() ? { text: ev.reason.text.trim().slice(0, 300), docId: ev.reason.docId, title: ev.reason.title } : undefined,
      origin: ev.origin === 'ai' || ev.origin === 'person' ? ev.origin : undefined,
      replaces: Array.isArray(ev.replaces) ? ev.replaces.filter((x): x is string => typeof x === 'string') : undefined });
  } else if (ev.type === 'approved') {
    await approve(db, ev.decisionId, ev.by, at, cleanNote(ev.note));
  } else if (ev.type === 'rejected') {
    await reject(db, ev.decisionId, ev.by, cleanNote(ev.note), at);
  } else if (ev.type === 'expired') {
    await expire(db, ev.decisionId, ev.by, String(ev.validTo ?? ''), ev.note, at);
  } else if (ev.type === 'end_suggested') {
    if (typeof ev.source?.uri !== 'string') return 'no source';
    await suggestEnd(db, ev.decisionId, { by: { type: 'user', id: ev.by }, source: ev.source, trusted: true,
      endedOn: /^\d{4}-\d{2}-\d{2}$/.test(ev.endedOn ?? '') ? ev.endedOn : undefined }, at);
  } else if (ev.type === 'end_kept') {
    await keepGoing(db, ev.decisionId, ev.by, at);
  } else if (ev.type === 'replaced') {
    await replace(db, ev.decisionId, ev.by, ev.replacedBy, ev.validTo, ev.note, at);
  } else if (isApproverEvent(ev)) {
    return applyApproverChange(db, root, ev, projectIds);
  } else if (ev.type === 'version_used') {
    if (!/^\d+\.\d+\.\d+/.test(String(ev.version ?? ''))) return 'bad version';
    await db.query(`insert into shared_versions values ($1, $2, $3) on conflict (name) do update set version = excluded.version, at = excluded.at
      where shared_versions.at <= excluded.at`, [ev.by, ev.version, ev.at]);
  }
  return undefined;
}

/** For the approval page: who may approve now, and every accepted change (oldest first). */
export async function teamState(db: Db, root: string) {
  await ensureTables(db);
  const changes = await db.query<{ at: string; by: string; kind: 'approver_added' | 'approver_removed'; who: string }>(
    'select at, by, kind, who from shared_approver_changes order by seq');
  return { approvers: await approverList(db, root), fromFile: readTeam(root).approvers ?? [], changes };
}

/**
 * Bring the local index up to date with the folder's event files. Called on every open in folder mode.
 * Returns how many events were applied and which ones were refused (e.g. an approval by someone not on the approver list).
 */
export async function syncSharedLedger(db: Db, root: string, projectIds: string[], localUser: string) {
  await ensureTables(db);
  const names = listEvents(root);
  const applied = (await db.query<{ name: string }>('select name from shared_events_applied order by name')).map(r => r.name);
  const isPrefix = applied.every((n, i) => names[i] === n);
  // Records skipped as "newer" that this version can now read: replay so they take effect.
  const nowKnown = (await db.query<{ note: string }>(`select note from shared_events_applied where note like $1`, [NEWER + '%']))
    .some(r => KNOWN_TYPES.has(r.note.slice(NEWER.length)));
  const parse = (ns: string[]) => {
    const out: [string, LedgerEvent][] = [];
    for (const n of ns) {
      try { out.push([n, JSON.parse(readFileSync(join(dirs(root).events, n), 'utf8'))]); } catch { /* half-synced file: try next time */ break; }
    }
    return out;
  };
  // Records of a project whose folder is here now: replay so its candidates and approvals appear (SC-51).
  const folderCame = (await db.query<{ note: string }>(`select note from shared_events_applied where note like $1`, [NO_PROJECT + '%']))
    .some(r => projectIds.includes(r.note.slice(NO_PROJECT.length)));
  const [format] = await db.query<{ v: number }>('select max(v)::int as v from shared_replay_format');
  const olderStore = (format?.v ?? 0) < REPLAY_FORMAT;
  let replay = !isPrefix || nowKnown || folderCame || (olderStore && applied.length > 0);
  let events = replay ? [] : parse(names.slice(applied.length));
  if (!replay) {
    // An approval waiting for its candidate, and the candidate is among the new files (#61): replay so it applies.
    const waiting = new Set((await db.query<{ note: string }>(`select note from shared_events_applied where note like $1`, [WAITING + '%']))
      .map(r => r.note.slice(WAITING.length)));
    replay = waiting.size > 0 && events.some(([, e]) => (e.type === 'proposed' || e.type === 'approved') && waiting.has(e.decisionId));
  }
  if (replay) {
    // A late file landed before something already applied (or a file disappeared): replay from scratch.
    await db.exec(`delete from decision_events; delete from decisions; delete from shared_events_applied; delete from shared_approver_changes; delete from shared_versions;`);
    events = parse(names);
  }
  events = candidatesFirst(events);
  const people = new Set<string>([localUser, ...events.map(([, e]) => e.by)]);
  for (const pid of projectIds) {
    for (const who of people) await grant(db, { subject: { type: 'user', id: who }, relation: 'member', resource: { type: 'project', id: pid } });
  }
  // Approver rights as of the last applied event; each approver change in the files updates them as it is replayed,
  // so an approval is checked against the list at its own time.
  await setApproverRights(db, projectIds, await approverList(db, root), people);

  const refused: { name: string; reason: string }[] = [];
  for (const [n, ev] of events) {
    let note: string | undefined;
    try { note = await applyOne(db, root, ev, projectIds); } catch (e) { note = (e as Error).message; }
    if (note) refused.push({ name: n, reason: note });
    await db.query('insert into shared_events_applied values ($1, $2, $3)', [n, !note, note ?? null]);
  }
  if (olderStore) await db.query('insert into shared_replay_format values ($1)', [REPLAY_FORMAT]);
  return { applied: events.length, refused };
}

/**
 * File names follow each writer's clock, so an approval can sort before its candidate when clocks differ (#61).
 * Moves such an approval or rejection to just after its candidate; everything else keeps the time order.
 */
export function candidatesFirst<T extends [string, LedgerEvent]>(events: T[]): T[] {
  // What each event needs first: an approval or rejection its candidate, an end its approval, a replacement the
  // approvals of it and of what replaces it.
  const firstOf = (type: string) => {
    const m = new Map<string, number>();
    events.forEach(([, e], i) => { if (e.type === type && !m.has(e.decisionId)) m.set(e.decisionId, i); });
    return m;
  };
  const proposedAt = firstOf('proposed'), approvedAt = firstOf('approved');
  const need = (e: LedgerEvent) => e.type === 'approved' || e.type === 'rejected' ? proposedAt.get(e.decisionId)
    : e.type === 'expired' || e.type === 'end_suggested' || e.type === 'end_kept' ? approvedAt.get(e.decisionId)
    : e.type === 'replaced' ? Math.max(-1, ...[e.decisionId, ...(e.replacedBy ?? [])].map(id => approvedAt.get(id) ?? -1)) : undefined;
  const after = new Map<number, T[]>();
  const out: T[] = [];
  const place = (item: T) => { out.push(item); for (const x of after.get(events.indexOf(item)) ?? []) place(x); };
  events.forEach((item, i) => {
    const j = need(item[1]);
    if (j !== undefined && j > i) { after.set(j, [...(after.get(j) ?? []), item]); return; }
    place(item);
  });
  return out;
}

/** Compare "0.4.1" and "0.10.0" as versions: negative, zero or positive. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(/[.-]/).map(n => parseInt(n, 10) || 0), pb = b.split(/[.-]/).map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
  return 0;
}

/** The version each member last said they run (from the shared folder), newest first. */
export async function memberVersions(db: Db): Promise<{ name: string; version: string; at: string }[]> {
  await ensureTables(db);
  const rows = await db.query<{ name: string; version: string; at: string }>('select name, version, at from shared_versions');
  return rows.sort((x, y) => compareVersions(y.version, x.version) || x.name.localeCompare(y.name, 'ja'));
}

/** Record this member's version in the shared folder, once per version (nothing is written when it is unchanged). */
export async function recordVersionIfChanged(db: Db, root: string, user: string, version: string, projectIds: string[]) {
  await ensureTables(db);
  const [mine] = await db.query<{ version: string }>('select version from shared_versions where name = $1', [user]);
  if (mine?.version === version) return false;
  await recordAndApply(db, root, { v: 1, type: 'version_used', at: new Date().toISOString(), by: user, version }, projectIds);
  return true;
}

/** Members who run a newer version than `mine`, for the notices below. */
export async function newerMembers(db: Db, mine: string, self: string) {
  return (await memberVersions(db)).filter(m => m.name !== self && compareVersions(m.version, mine) > 0);
}
export const newerMemberNotice = (m: { name: string; version: string }[], mine: string) =>
  `${m.map(x => `${x.name}さん`).join('、')}が新しい版（${m[0].version}）を使っています。この拡張機能は ${mine} です。「新しい版」のタブの手順で更新してください。`;
export const newerMemberCaution = (m: { name: string; version: string }[], mine: string) =>
  // A fact, not a request: a request inside tool output reads like injected text, and the AI rightly ignores it.
  // What to do with it is in the server instructions (a trusted channel).
  `新しい版のお知らせ：この拡張機能は ${mine}。チームの${m.map(x => `${x.name}さん`).join('、')}は新しい版（${m[0].version}）を使っている（チームの共有フォルダの記録より）。更新の手順は、承認ページの「新しい版」のタブにある`;

/** How many records in the shared folder were written by a newer version and could not be read here. */
export async function newerRecordCount(db: Db): Promise<number> {
  await ensureTables(db);
  const [{ n }] = await db.query<{ n: number }>(`select count(*)::int as n from shared_events_applied where note like $1`, [NEWER + '%']);
  return n;
}

/** Shown on the approval page when newerRecordCount() > 0. */
export const NEWER_VERSION_NOTICE = 'チームの誰かが新しい版を使っています。この版では読めないチームの記録があります。拡張機能を更新してください。';
/** Added to what the AI receives about a project when newerRecordCount() > 0. */
export const NEWER_VERSION_CAUTION = 'チームの誰かが新しい版を使っていて、この版では読めないチームの記録がある。利用者に、拡張機能を更新するよう一度伝えてほしい';

/**
 * Folder mode writes: apply locally first (this checks permissions and state), then record the event file
 * in the shared folder so every member's Coheads picks it up.
 */
export async function recordAndApply(db: Db, root: string, ev: LedgerEvent, projectIds: string[]) {
  await ensureTables(db);
  if (ev.type === 'approved' || ev.type === 'rejected' || ev.type === 'expired' || ev.type === 'end_suggested' || ev.type === 'end_kept') {
    // Never write an approval earlier than its candidate (this clock may be behind the proposer's, #61):
    // the file name, and so the replay order, then puts it after the candidate on every machine.
    const [d] = await db.query<{ recorded_at: string | Date }>('select coalesce(approved_at, recorded_at) as recorded_at from decisions where id = $1', [ev.decisionId]);
    const floor = d ? new Date(d.recorded_at).getTime() + 1 : 0;
    if (new Date(ev.at).getTime() < floor) ev = { ...ev, at: new Date(floor).toISOString() };
  }
  const note = await applyOne(db, root, ev, projectIds);
  if (note) throw new Error(note);
  const name = writeEvent(root, ev);
  await db.query('insert into shared_events_applied values ($1, true, null) on conflict do nothing', [name]);
  return name;
}
