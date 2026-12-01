// Do the 「旧い」 marks land only on notes about the same matter as a later decision? (#72)
// Runs the real search (searchMemory) with the real model over the made-up project in marks.json, for a few bars.
//   cd core && bun ../eval/search/run_marks.ts [bar ...]      (default bars: 0.1 0.15 0.2)
// The model is read from ~/.coheads/models (or SB_DATA_DIR/models); it is downloaded there the first time.
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect, reset } from '../../core/src/db';
import { FolderAdapter } from '../../core/src/adapters/folder';
import { approve, propose } from '../../core/src/ledger';
import { grant } from '../../core/src/permissions';
import { searchMemory } from '../../core/src/memory';
import { getEmbedder } from '../../core/src/embed';
import { noteText } from '../../core/src/notes';

type Set_ = { project: string; decisions: { key: string; text: string; validFrom: string }[]; memos: { date: string; text: string; must?: string[]; may?: string[] }[] };
const set: Set_ = JSON.parse(readFileSync(join(import.meta.dir, 'marks.json'), 'utf8'));
const P = set.project;
const bars = process.argv.slice(2).map(Number).filter(n => n > 0);

const root = mkdtempSync(join(tmpdir(), 'coheads-marks-'));
mkdirSync(join(root, P));
// Written the way a one-line note (jot) is: the title is the note itself, with the lines that say who kept it.
const file = (i: number) => `${set.memos[i].date}-メモ-${String(i).padStart(2, '0')}`;
set.memos.forEach((m, i) => writeFileSync(join(root, P, `${file(i)}.md`),
  noteText({ projectId: P, title: `［メモ］${m.text}`, body: m.text, date: m.date, by: 'Claude（下書き）', now: new Date(`${m.date}T18:00:00+09:00`) })));

const db = await connect();
await reset(db);
await db.query(`insert into workspaces values ('local', 'personal', 'eval')`);
await db.query(`insert into projects values ($1, 'local', $1, $2::text[], 'internal')`, [P, []]);
await grant(db, { subject: { type: 'user', id: 'u' }, relation: 'approver', resource: { type: 'project', id: P } });
await new FolderAdapter(db, root, { [P]: P }, { prefixIds: true }).ingest();
const by = { type: 'user' as const, id: 'u' };
for (const d of set.decisions) {
  const p = await propose(db, { projectId: P, topicKey: `topic.${d.key}`, label: d.key, value: { type: 'text', text: d.text }, validFrom: d.validFrom, sources: [], by });
  await approve(db, p.id, 'u', new Date(`${d.validFrom}T12:00:00+09:00`));
}

const model = await getEmbedder(process.env.SB_DATA_DIR ?? join(homedir(), '.coheads'));
if (!model) { console.error('モデルがまだありません（ダウンロードを始めました）。しばらくしてからもう一度。'); process.exit(1); }

for (const bar of bars.length ? bars : [0.1, 0.15, 0.2]) {
  const e = { ...model, sameTopicCentered: bar };
  let hit = 0, miss = 0, wrong = 0;
  const notes: string[] = [];
  for (const [i, m] of set.memos.entries()) {
    const r = await searchMemory(db, { query: m.text, projectIds: [P], ceiling: 'internal', asOf: '2026-12-31', limit: 3 }, e);
    const h = r.hits.find(x => x.docId.endsWith(file(i)));
    if (!h) { notes.push(`  m${i} 見つからない`); continue; }
    const got = new Set(h.current.map(c => c.label));
    for (const k of m.must ?? []) if (got.has(k)) hit++; else { miss++; notes.push(`  取りこぼし m${i}「${m.text.slice(0, 20)}」→ ${k}`); }
    for (const k of got) if (!(m.must ?? []).includes(k) && !(m.may ?? []).includes(k)) { wrong++; notes.push(`  誤り m${i}「${m.text.slice(0, 20)}」→ ${k}`); }
  }
  const must = set.memos.reduce((n, m) => n + (m.must?.length ?? 0), 0);
  console.log(`bar ${bar}: 付くべき印 ${hit}/${must}、誤った印 ${wrong}`);
  for (const n of notes) console.log(n);
}
await db.close();
