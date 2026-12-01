// Does searching by meaning find what words alone miss? (#13)
// Runs the real search (searchMemory) over the made-up projects in memory_set.json, twice: words only (no model) and
// words + meaning (the model). Counts whether the best answer is first, and whether any right answer is in the top 3.
//   cd core && bun ../eval/search/run_memory_search.ts
// The model is read from ~/.coheads/models (or SB_DATA_DIR/models); it is downloaded there the first time.
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect, reset } from '../../core/src/db';
import { FolderAdapter } from '../../core/src/adapters/folder';
import { searchMemory } from '../../core/src/memory';
import { getEmbedder, type Embedder } from '../../core/src/embed';
import { noteText } from '../../core/src/notes';

type Doc = { id: string; project: string; date: string; kind: 'memo' | 'doc'; title?: string; body?: string; text?: string };
type Query = { id: string; project: string; query: string; category: string; relevant: string[] };
const set: { docs: Doc[]; queries: Query[] } = JSON.parse(readFileSync(join(import.meta.dir, 'memory_set.json'), 'utf8'));
const projects = [...new Set(set.docs.map(d => d.project))];

const root = mkdtempSync(join(tmpdir(), 'coheads-memsearch-'));
for (const p of projects) mkdirSync(join(root, p));
// Memos are written the way a one-line note (jot) is; documents as plain Markdown with front matter.
for (const d of set.docs) {
  const text = d.kind === 'memo'
    ? noteText({ projectId: d.project, title: `［メモ］${d.text}`, body: d.text!, date: d.date, by: 'Claude（下書き）', now: new Date(`${d.date}T18:00:00+09:00`) })
    : `---\ntitle: ${d.title}\ndate: ${d.date}\n---\n# ${d.title}\n\n${d.body}\n`;
  writeFileSync(join(root, d.project, `${d.date}-${d.id}.md`), text);
}

const db = await connect();
await reset(db);
await db.query(`insert into workspaces values ('local', 'personal', 'eval')`);
for (const p of projects) await db.query(`insert into projects values ($1, 'local', $1, $2::text[], 'internal')`, [p, []]);
await new FolderAdapter(db, root, Object.fromEntries(projects.map(p => [p, p])), { prefixIds: true }).ingest();

const model = await getEmbedder(process.env.SB_DATA_DIR ?? join(homedir(), '.coheads'));
if (!model) { console.error('モデルがまだありません（ダウンロードを始めました）。しばらくしてからもう一度。'); process.exit(1); }

const idOf = (docId: string) => docId.match(/-([a-z]\d{2})$/)?.[1] ?? docId;
type Row = { id: string; category: string; query: string; words: string[]; meaning: string[] };
const rows: Row[] = [];
const run = async (q: Query, e: Embedder | null) =>
  (await searchMemory(db, { query: q.query, projectIds: [q.project], ceiling: 'internal', limit: 3, asOf: '2026-12-31' }, e)).hits.map(h => idOf(h.docId));
for (const q of set.queries) rows.push({ id: q.id, category: q.category, query: q.query, words: await run(q, null), meaning: await run(q, model) });

const score = (got: string[], q: Query) => ({ first: got[0] === q.relevant[0], top3: got.some(g => q.relevant.includes(g)) });
const qOf = (r: Row) => set.queries.find(q => q.id === r.id)!;
const table = (filter: (r: Row) => boolean, label: string) => {
  const rs = rows.filter(filter);
  const n = (mode: 'words' | 'meaning', k: 'first' | 'top3') => rs.filter(r => score(r[mode], qOf(r))[k]).length;
  return `| ${label}（${rs.length}問） | ${n('words', 'first')} | ${n('words', 'top3')} | ${n('meaning', 'first')} | ${n('meaning', 'top3')} |`;
};
const lines = [
  '| 質問 | 言葉だけ：1位 | 言葉だけ：上位3件 | 意味も：1位 | 意味も：上位3件 |', '| --- | --- | --- | --- | --- |',
  table(() => true, '全体'),
  ...[...new Set(rows.map(r => r.category))].map(c => table(r => r.category === c, c)),
  '', '| 問 | 質問 | 正解 | 言葉だけ | 意味も |', '| --- | --- | --- | --- | --- |',
  ...rows.map(r => {
    const q = qOf(r), mark = (got: string[]) => `${got.join(' ') || '（なし）'}${score(got, q).top3 ? '' : ' ✗'}`;
    return `| ${r.id} | ${r.query} | ${q.relevant.join(' ')} | ${mark(r.words)} | ${mark(r.meaning)} |`;
  }),
];
console.log(lines.join('\n'));
if (process.argv.includes('--save')) writeFileSync(join(import.meta.dir, 'memory_search_results.md'), `# 意味で探す評価の結果（${new Date().toISOString().slice(0, 10)}、${model.id}）\n\n${lines.join('\n')}\n`);
await db.close();
