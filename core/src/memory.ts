// The second brain (SC-37): one-line notes and documents, searched by meaning, each result marked against the ledger.
//
// Anything can go in without approval (a thought, something learned, the gist of a document). What makes it a team's
// head rather than a pile is the mark: a result that the ledger has since overtaken is handed over as 「旧い」, with the
// decision that is current now. Two ways a result is marked:
//   - it states an amount that is no longer current (the same rule as get_context's annotations), or
//   - it is about the same thing as a decision (by meaning) and was written before that decision was made,
//     or it is closer to a decision that has been replaced than to the one that replaced it.
// Search is meaning first (vectors kept in the store, table memory_vectors) and word overlap together, so a result
// is found whether the words match or not. Without the model (not downloaded yet) it is word overlap only, and says so.
import { createHash } from 'node:crypto';
import type { Db } from './db';
import { cosine, type Embedder } from './embed';
import { annotate } from './contextPack';
import { aliasMap } from './adapters/folder';
import { decisionsFor, localDate } from './ledger';
import { bigrams, bigramScores, formatValue, normalize } from './normalize';
import { CLASSIFICATION_ORDER, type Classification, type Decision } from './types';

export interface MemoryHit {
  docId: string;
  projectId: string;
  title: string;
  date: string; // YYYY-MM-DD
  snippet: string;
  /** Why the result is no longer to be used as it stands; empty when nothing in the ledger overtakes it. */
  old: string[];
  /** The current decisions the marks refer to. */
  current: { label: string; value: string; decidedOn: string }[];
}

export interface MemoryResult {
  hits: MemoryHit[];
  byMeaning: boolean;
  /** Searched across several projects because none was named: results are shown per project (SC-52). */
  across?: boolean;
}

interface Row { id: string; project_id: string; title: string; body: string; body_norm: string; updated_at: string }

// What a note says, without its heading and the lines every note carries (who kept it, "this is a record, not a
// decision"). Those lines are the same in every note and are about decisions, so left in they pull every note toward
// the decisions about decisions and drown what the note is about (#76).
export const noteContent = (body: string) => body.replace(/^#.*$/gm, '').replace(/^- (残した人|このメモは記録で).*$/gm, '').replace(/\n{2,}/g, '\n').trim();
const content = noteContent;
export const passage = (r: { title?: string | null; body: string }) => `${r.title ?? ''}\n${content(r.body)}`.slice(0, 1200);
const stampOf = (r: Row) => createHash('sha1').update(passage(r)).digest('hex').slice(0, 16);
const day = (iso?: string) => (iso ? localDate(new Date(iso)) : '');
const mmdd = (d: string) => (d ? `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}` : '');

export async function ensureVectorTable(db: Db) {
  await db.exec(`create table if not exists memory_vectors (
    doc_id text primary key, model text not null, stamp text not null, vec real[] not null)`);
}

/** Vectors for documents that have none yet for this model, or whose text changed. Removed documents lose theirs. */
async function ensureVectors(db: Db, rows: Row[], e: Embedder): Promise<Map<string, number[]>> {
  await ensureVectorTable(db);
  await db.query('delete from memory_vectors where not exists (select 1 from documents d where d.id = doc_id)');
  const have = new Map((await db.query<{ doc_id: string; model: string; stamp: string; vec: number[] }>(
    'select doc_id, model, stamp, vec from memory_vectors where doc_id = any($1::text[])', [rows.map(r => r.id)])).map(v => [v.doc_id, v]));
  const todo = rows.filter(r => { const h = have.get(r.id); return !h || h.model !== e.id || h.stamp !== stampOf(r); });
  if (todo.length) {
    const vecs = await e.embed(todo.map(passage), 'passage');
    for (let i = 0; i < todo.length; i++) {
      const vec = Array.from(vecs[i]);
      await db.query(
        `insert into memory_vectors (doc_id, model, stamp, vec) values ($1,$2,$3,$4::real[])
         on conflict (doc_id) do update set model = excluded.model, stamp = excluded.stamp, vec = excluded.vec`,
        [todo[i].id, e.id, stampOf(todo[i]), vec]);
      have.set(todo[i].id, { doc_id: todo[i].id, model: e.id, stamp: stampOf(todo[i]), vec });
    }
  }
  return new Map([...have].map(([k, v]) => [k, v.vec.map(Number)]));
}

/** Word-overlap similarity (shared bigrams over the smaller side), for when there is no model. */
function overlap(a: string, b: string): number {
  const A = bigrams(a), B = bigrams(b);
  if (!A.size || !B.size) return 0;
  let n = 0;
  for (const x of A) if (B.has(x)) n++;
  return n / Math.min(A.size, B.size);
}
const OVERLAP_SAME_TOPIC = 0.5;
/**
 * In one project everything is about the same field, so every note looks close to every decision by meaning
 * (0.85-0.89 with the model, #72). With enough in the project, a note and a decision are compared after taking away
 * what the project's notes and decisions have in common (their average), and the bar is the embedder's
 * sameTopicCentered. With fewer, there is no telling what is common, and the plain bar (sameTopic) is used.
 */
const MIN_POOL = 8;
const WORD_FLOOR = 0.1;
const centerOn = (v: ArrayLike<number>, mean: Float64Array) => Float64Array.from(mean, (m, k) => (v[k] ?? 0) - m);

const decisionText = (d: Decision) => `${d.label}：${formatValue(d.value)}`;
const decidedOn = (d: Decision) => d.decidedOn ?? d.validFrom ?? day(d.approvedAt);
const effective = (d: Decision) => !!d.approvedAt && (d.status === 'approved' || d.status === 'retired');
const isCurrent = (d: Decision, asOf: string) => effective(d) && (!d.validFrom || d.validFrom <= asOf) && (!d.validTo || d.validTo > asOf);

export async function searchMemory(
  db: Db,
  req: { query: string; projectIds: string[]; ceiling: Classification; limit?: number; asOf?: string },
  embedder: Embedder | null,
): Promise<MemoryResult> {
  const limit = req.limit ?? 5;
  const asOf = req.asOf ?? localDate(new Date());
  if (!req.projectIds.length) return { hits: [], byMeaning: !!embedder };
  const allowed = CLASSIFICATION_ORDER.slice(0, CLASSIFICATION_ORDER.indexOf(req.ceiling) + 1);
  const rows = await db.query<Row>(
    `select id, project_id, title, body, body_norm, updated_at from documents
     where project_id = any($1::text[]) and classification = any($2::text[])`, [req.projectIds, allowed]);
  if (!rows.length) return { hits: [], byMeaning: !!embedder };
  const aliases = await aliasMap(db);

  // Rank by meaning and by words, then merge the two rankings (reciprocal rank), so either kind of match surfaces.
  const words = bigramScores(normalize(req.query, aliases), rows.map(r => r.body_norm));
  const rank = new Map<string, number>();
  const add = (order: number[]) => order.forEach((i, k) => rank.set(rows[i].id, (rank.get(rows[i].id) ?? 0) + 1 / (60 + k)));
  // With the model, a word match counts only when it shares a real part of the question: a few shared characters
  // (の会, 事の) are noise that would push the meaning match down (#13).
  const floor = embedder ? Number(process.env.SB_WORD_FLOOR ?? WORD_FLOOR) : 0;
  add(rows.map((_, i) => i).filter(i => words[i] > floor).sort((a, b) => words[b] - words[a]));
  let vecs: Map<string, number[]> | undefined;
  if (embedder) {
    vecs = await ensureVectors(db, rows, embedder);
    const [q] = await embedder.embed([req.query], 'query');
    const sims = rows.map(r => cosine(q, vecs!.get(r.id) ?? []));
    add(rows.map((_, i) => i).sort((a, b) => sims[b] - sims[a]).slice(0, limit * 3));
  }
  const top = rows.filter(r => rank.has(r.id)).sort((a, b) => rank.get(b.id)! - rank.get(a.id)!).slice(0, limit);

  // Marks against the ledger, per project.
  const byProject = new Map<string, Decision[]>();
  for (const pid of new Set(top.map(r => r.project_id))) byProject.set(pid, await decisionsFor(db, pid));
  const decisionVecs = new Map<string, Float32Array>();
  if (embedder) {
    const all = [...byProject.values()].flat().filter(effective);
    const v = await embedder.embed(all.map(decisionText), 'passage');
    all.forEach((d, i) => decisionVecs.set(d.id, v[i]));
  }
  // The project's average, when there is enough to take one.
  const means = new Map<string, Float64Array>();
  if (embedder && vecs) {
    for (const [pid, ds] of byProject) {
      const pool = [...rows.filter(r => r.project_id === pid).map(r => vecs!.get(r.id)), ...ds.filter(effective).map(d => decisionVecs.get(d.id))]
        .filter((v): v is number[] | Float32Array => !!v && v.length > 0);
      if (pool.length < MIN_POOL) continue;
      const mean = new Float64Array(pool[0].length);
      for (const v of pool) for (let k = 0; k < mean.length; k++) mean[k] += v[k] / pool.length;
      means.set(pid, mean);
    }
  }
  const sim = (r: Row, d: Decision) => {
    if (!embedder || !vecs) return overlap(r.body_norm, normalize(decisionText(d), aliases));
    const a = vecs.get(r.id) ?? [], b = decisionVecs.get(d.id) ?? [];
    const mean = means.get(r.project_id);
    return mean ? cosine(centerOn(a, mean), centerOn(b, mean)) : cosine(a, b);
  };
  const sameFor = (pid: string) => (!embedder ? OVERLAP_SAME_TOPIC : means.has(pid) ? embedder.sameTopicCentered : embedder.sameTopic);

  const hits = top.map((r): MemoryHit => {
    const ds = byProject.get(r.project_id) ?? [];
    const same = sameFor(r.project_id);
    const current = ds.filter(d => isCurrent(d, asOf));
    const replaced = ds.filter(d => effective(d) && !isCurrent(d, asOf));
    const date = day(r.updated_at);
    const old: string[] = [];
    const cited = new Set<Decision>();
    // Amounts: the same rule as everywhere else.
    for (const a of annotate(r.body_norm, replaced, [], new Map(current.map(d => [d.topicKey, d])))) {
      if (a.kind === 'superseded_value') { old.push(a.message); const d = current.find(c => c.id === a.decisionId); if (d) cited.add(d); }
    }
    for (const d of current) {
      if (cited.has(d) || d.sources.some(s => s.uri === `doc:${r.id}` || s.uri === r.id)) continue;
      const s = sim(r, d);
      const earlier = replaced.filter(p => p.topicKey === d.topicKey);
      const closerToOld = earlier.some(p => sim(r, p) >= same && sim(r, p) > s);
      if (closerToOld) {
        old.push(`失効した決め事と同じ内容。${mmdd(decidedOn(d))}に「${decisionText(d)}」に変わった（現行）`);
        cited.add(d);
      } else if (s >= same && date && date < decidedOn(d)) {
        old.push(`この${r.id.includes('-メモ-') ? 'メモ' : '資料'}（${mmdd(date)}）のあと、${mmdd(decidedOn(d))}に「${decisionText(d)}」と決まった（現行）`);
        cited.add(d);
      }
    }
    // Ended with nothing in its place (#10): a note on the same matter, written before the end, is old.
    const topicsNow = new Set(current.map(d => d.topicKey));
    for (const d of replaced) {
      if (d.retiredReason !== 'expired' || topicsNow.has(d.topicKey) || !d.validTo || !date || date >= d.validTo) continue;
      if (d.sources.some(s => s.uri === `doc:${r.id}` || s.uri === r.id) || sim(r, d) >= same) {
        old.push(`この${r.id.includes('-メモ-') ? 'メモ' : '資料'}にある「${decisionText(d)}」は、${mmdd(d.validTo)}で終わった（置き換える決め事はなく、今はこの決め事はない）`);
      }
    }
    return {
      docId: `doc:${r.id}`, projectId: r.project_id, title: r.title, date,
      snippet: content(r.body).replace(/\s+/g, ' ').slice(0, 160),
      old, current: [...cited].map(d => ({ label: d.label, value: formatValue(d.value), decidedOn: decidedOn(d) })),
    };
  });
  return { hits, byMeaning: !!embedder };
}

/** What the AI receives. States facts and where they come from; the mark comes first so it is not missed. */
export function renderMemory(m: MemoryResult): string {
  if (!m.hits.length) return '（残したメモと資料に、該当するものはありません）';
  const lines = ['【残したメモと資料】' + (m.byMeaning ? '' : '（意味で探す準備中のため、言葉の一致で探した）')];
  const projects = [...new Set(m.hits.map(h => h.projectId))];
  if (m.across) lines.push('案件の指定がなかったので、すべての案件から探した。いま取り組んでいる案件の結果を使い、別の案件の結果は、別の案件の参考として案件名を添えて伝える。');
  let last = '';
  // Per project when several were searched; the best project first, and the order within each kept.
  for (const h of m.across ? projects.flatMap(p => m.hits.filter(h => h.projectId === p)) : m.hits) {
    if (m.across && h.projectId !== last) { lines.push('', `■ 案件：${h.projectId}`); last = h.projectId; }
    lines.push('', `- ${h.old.length ? '［旧い］' : ''}${h.title}（${h.date}、案件 ${h.projectId}、ID ${h.docId}）`, `  抜粋：${h.snippet}`);
    for (const o of h.old) lines.push(`  ※ 旧い：${o}`);
  }
  if (m.hits.some(h => h.old.length)) lines.push('', '［旧い］が付いたものは、今の決め事として使わない。現行は ※ の決め事（終わって今はないものは、そう書いてある）。');
  return lines.join('\n');
}
