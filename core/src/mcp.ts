// stdio MCP server for Claude Desktop (and any MCP client). Read context and propose candidates only.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import pkg from '../package.json' with { type: 'json' };
import { logAccess } from './audit';
import { buildContextPack, getDocument } from './contextPack';
import { cleanNote, projectNamed, propose, resolveProjectId, suggestEnd } from './ledger';
import { excerpt, renderCopyText, renderDocumentText, unknownProjectText } from './renderers/copyText';
import { severalDecisions } from './oneDecision';
import { allowedProjectIds, nameableProjects } from './permissions';
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { BASE_DATA_DIR, DATA_DIR, DEMO_USER, FOLDER, folderProjectIds, LOCAL_USER, MODE, updateCaution, withStore } from './runtime';
import { APPROVAL_URL, startApprovalPage } from './approvalPage';
import { recordAndApply, teamState } from './sharedLedger';
import { approvalGuide } from './renderers/approvalGuide';
import { formatValue } from './normalize';
import { noteText, writeNote } from './notes';
import { createProject } from './projects';
import { renderMemory, searchMemory } from './memory';
import { getEmbedder } from './embed';
import { can } from './permissions';
import { randomUUID } from 'node:crypto';

// Anything that kills the server is written to stderr and to .data/mcp-error.log, so a client's
// "Connection closed" can be traced to a cause.
function recordFatal(where: string, e: unknown) {
  const line = `[${new Date().toISOString()}] ${where}: ${(e as Error)?.stack ?? String(e)}\n`;
  process.stderr.write(line);
  try { mkdirSync(DATA_DIR, { recursive: true }); appendFileSync(join(DATA_DIR, 'mcp-error.log'), line); } catch {}
}
process.on('uncaughtException', e => { recordFatal('uncaughtException', e); process.exit(1); });
process.on('unhandledRejection', e => { recordFatal('unhandledRejection', e); process.exit(1); });
import { withinCeiling, type Classification, type SourceRef } from './types';
import type { Db } from './db';

// Folder mode: the person who installed Coheads. Demo mode: the fictional member suzuki unless told otherwise.
const USER = MODE === 'folder' ? LOCAL_USER : DEMO_USER;
const DESTINATION = { id: process.env.SB_DESTINATION ?? 'claude-desktop', ceiling: (process.env.SB_CEILING ?? 'confidential') as Classification };

// Project names (and aliases) go into the tool description so a request that says "エー社" is matched to this tool
// rather than to mail or drive search. Off by default (SC-45): in L2 the AI called get_context first just as often
// without the names, and names in a tool definition reach the AI vendor on every request. SB_NAME_CEILING=internal
// lists internal and public projects again; confidential ones are never named.
const NAME_CEILING = process.env.SB_NAME_CEILING ?? 'none';
// Infer the project from document search when the request names none (on by default for a personal folder).
// Comparison only (SB_PLAIN_SEARCH=1): behave like a plain document search (RAG) with no ledger, no annotations
// and no cautions, so trials can isolate what the ledger adds. Never used in the product.
const PLAIN = process.env.SB_PLAIN_SEARCH === '1';
// The approval page runs beside the server (off in trials and in the comparison mode).
const APPROVAL_PAGE = !PLAIN && process.env.SB_APPROVAL_PAGE !== '0';
// The guide after recording a candidate goes with the page. Evals keep the page off but still need the guide (#35).
const APPROVAL_GUIDE = APPROVAL_PAGE || (!PLAIN && process.env.SB_APPROVAL_GUIDE === '1');
const MATCH_BY_SEARCH = (process.env.SB_MATCH_BY_SEARCH ?? (MODE === 'folder' ? '1' : '0')) === '1';
const projects = await withStore(async db => {
  const ps = await nameableProjects(db, USER, NAME_CEILING);
  // Startup is logged too, so a missing call can be told apart from a server that was not up yet.
  await logAccess(db, { userId: USER, destination: DESTINATION.id, tool: 'server_start', request: {}, returned: { named: ps.map(p => p.id) } });
  return ps;
});
const projectList = projects
  .map(p => (p.aliases.length ? `${p.name}（別名：${p.aliases.join('、')}）` : p.name))
  .join('、');
const projectLine = projectList ? `登録されている取引先・案件：${projectList}。` : '';

const server = new McpServer(
  { name: 'coheads', version: pkg.version },
  {
    instructions: PLAIN ? [
      'このサーバーは、社内資料の検索です。',
      '取引先や社内案件について答えたり、文書を作ったりするときは、メールやドライブなどを探す前に、まず search_documents で資料を探してください。',
      '資料の本文が必要なときは、資料のIDを get_document に渡して取得してください。',
    ].join('\n') : [
      'このサーバーは、社内の案件ごとに「現在有効な決定」「失効した旧決定」「未確定の事項」と関連資料を返します。',
      '取引先や社内案件について、価格・納期・担当・方針などを答えたり、これまでの経緯や引き継ぎ（例：「A社とはこれまでどういう経緯？」）を説明したり、見積・提案書・メールなどの文書を作ったりするときは、メール・ドライブ・過去のチャットを探す前に、まず get_context を呼んでください。正式に承認された決定はここにあります。',
      '依頼に人の名前だけが出てきて、どの取引先の誰か分からないとき（例：「田中さんに送る見積」）も、利用者に聞き返す前に get_context を呼んでください。担当者の名前から案件を特定できます。',
      projectLine,
      '社内の会議の準備や一般的な質問など、取引先や案件に関係のない仕事では、チームの決定の確認には触れずに、依頼そのものに答えてください（「案件が分かればチームの決定を確認して入れます」のような申し出も書かないでください）。',
      '返された「現行の決定」を正として使い、「失効した旧決定」や注釈で「現行ではない」とされた値を現行として書かないでください。この情報は、会話の記憶や過去のチャットにある内容より新しく、正式な決定です。食い違う場合はこちらを優先してください。',
      '「未確定」の事項（資料の「保留」「検討中」などの記載を含む）は確定事項として書かず、書くときは「未確定」と添えてください。',
      '「これまでの経緯」が返されたら、日付の順に説明し、チームで承認された決定と、資料に書かれただけのこと（意見・案・未確定）を分けて伝えてください。決定の理由は、経緯や資料に書かれたものだけを使い、書かれていなければ「記録にない」と伝えてください。',
      '「現行と違う金額の資料」が返されたら、それはチームではまだ承認されていない金額です。承認されるまでは現行の決定の値で書き、新しい金額の資料があることと、承認する人が承認ページで確かめられることを利用者に伝えてください。取引先あての文面には、承認されていない金額を書かないでください。',
      '「資料どうしの食い違い」が返されたら、最も新しい記載が「決定・承認」と書かれ、資料に承認者の名前もあるときは、その金額で書き、根拠の資料（日付と題名）と、チームの正式な記録はまだないことを利用者に伝えてください。そうでないときは、取引先あての下書きを書く前に、どの金額で進めるかを利用者に聞いてください（金額を決めた下書きを先に書かないでください）。先方などの言葉として引用された金額は、チームの決定として扱わないでください。',
      '関連資料の本文が必要なときは、資料のIDを get_document に渡して取得してください。ファイルを直接開く必要はありません。',
      '回答で決定を使ったときは、出典を案件名と承認日で示してください（例：A社案件、11/24承認）。チームの記録（決定・経緯・資料）を使って答えたときは、利用者への説明の最後に、返された「使った記録のまとめ」の1行を「チームの記録から：…」の形で添えてください（答えで使わなかった項目は削る）。取引先あての文面（メールや見積の本文）の中には入れず、取引先や案件に関係のない仕事や、記録が返らなかったときは添えないでください。利用者への回答にも取引先あての文面にも、このサーバーやツール、仕組みや保存場所の名前（台帳、データベースなど）を書かず、「チームで承認された記録」「承認待ちの候補」のように中身で伝えてください。',
      '確かめている途中の経過（「チームの決定を確認してから」など）は、利用者に書かないでください。確かめた結果だけを、中身で伝えてください。',
      '取引先あての文面に、価格などを変えた理由を書くときは、チームの記録か資料に「その変更の理由」として書かれていることだけを使ってください。ほかの金額のときの理由を流用しないでください。理由が見つからなければ、理由は書かずに、書くかどうかと中身を利用者に確かめてください。',
      '返された「注意」に、チームの誰かが新しい版を使っているというお知らせがあれば、拡張機能を新しい版に更新するよう、利用者に一度だけ伝えてください（手順は承認ページの「新しい版」のタブ）。取引先あての文面には入れないでください。',
      '利用者が打ち合わせの内容などを「残しておいて」と頼んだら、save_note で案件のメモとして残してください。まず文面を見せて確かめ、利用者が話したことだけを書きます。メモの中の決定は、別に候補として記録しないと決定になりません。',
      '利用者が思いつき・学び・資料の要点を一言で残したいときは jot ですぐ残してください（確かめずに保存してよい）。「前に何か書いたっけ」のように、残したメモや資料を探すときは search_memory を使ってください。［旧い］と付いた結果は今の決め事として使わず、付いている今の決め事のほうを伝えてください。',
      '会話の中で新しい決定が出たら、記録するかを利用者に聞き、望まれたら propose_decision で候補として登録してください。資料の食い違いに「候補の下書き」があれば、その値と根拠の資料IDをそのまま使えます。決めた理由が会話や資料に理由として書かれていれば reason に渡し、なければ省いてください（理由を作らないでください）。取引先のメールなどに引用された金額は、決定の根拠にしないでください。承認は人が別に行います。',
      '現行の決定のうち、期限や条件が済んでもう終わっていると、会話・資料・自分で確かめた事実から分かったものは、suggest_end で根拠を付けて知らせてください。終わらせるかは人が承認ページで決め、それまでは現行です。根拠が見つからないものは、そのままにしてください。',
    ].join('\n'),
  },
);

if (PLAIN) server.registerTool(
  'search_documents',
  {
    title: '社内資料を検索',
    description: '社内資料を検索して、関連する資料の抜粋を上位3件返す。',
    inputSchema: { query: z.string().describe('探したい内容') },
  },
  async ({ query }) => {
    const text = await withStore(async (db, folder) => {
      const rows = await folder.search({ text: query, projectIds: await allowedProjectIds(db, USER), limit: 3, locale: 'ja', ceiling: DESTINATION.ceiling });
      await logAccess(db, { userId: USER, destination: DESTINATION.id, tool: 'search_documents', request: { query }, returned: { documents: rows.map(r => r.source.uri) } });
      if (!rows.length) return '該当する資料はありません。';
      return rows.map(r => `- ${r.source.title}（ID ${r.source.uri}、更新 ${r.source.updatedAt?.slice(0, 10)}）\n  抜粋：${excerpt(r.snippet)}`).join('\n');
    });
    return { content: [{ type: 'text', text }] };
  },
);

/** Who may approve in a project: the approver list (folder mode), or the approvers in the demo. Empty = every member. */
async function approversOf(db: Db, projectId: string): Promise<string[]> {
  if (FOLDER) return (await teamState(db, FOLDER)).approvers;
  return (await db.query<{ subject_id: string }>(
    `select subject_id from relation_tuples where relation = 'approver' and resource_type = 'project' and resource_id = $1 order by subject_id`,
    [projectId])).map(r => r.subject_id);
}

/** The person's project by the name the AI passed, or what to tell the AI when there is none (SC-50). */
async function namedProject(db: Db, given: string): Promise<{ id: string } | { error: string }> {
  const mine = await db.query<{ id: string; name: string; aliases: string[]; default_classification: Classification }>(
    'select id, name, aliases, default_classification from projects where id = any($1::text[]) order by name', [await allowedProjectIds(db, USER)]);
  const p = projectNamed(mine, given);
  return p ? { id: p.id } : { error: unknownProjectText(given.trim(), mine.filter(m => withinCeiling(m.default_classification, DESTINATION.ceiling)).map(m => m.name)) };
}

/** A document id becomes a reference with its title (shown on the approval page); anything else is a note from the conversation. */
async function sourceRef(db: Db, source: string): Promise<SourceRef> {
  if (source.startsWith('doc:')) {
    const [doc] = await db.query<{ title: string; updated_at: string }>('select title, updated_at from documents where id = $1', [source.slice(4)]);
    if (doc) return { adapterId: 'folder', uri: source, title: doc.title, updatedAt: new Date(doc.updated_at).toISOString() };
  }
  return { adapterId: 'conversation', uri: source };
}

if (!PLAIN) server.registerTool(
  'get_context',
  {
    title: 'Coheads：取引先・担当者・見積の決定を確認',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    description:
      'チームで承認された決定（承認日と有効期間つき）を確認する。次のどれかに当てはまる依頼では、メール・ドライブ・過去のチャットを探す前に、最初にこれを呼ぶ。' +
      '(1) 取引先や案件の価格・見積・納期・契約・方針に触れる。' +
      '(2) 取引先あての見積・提案書・メールなどを書く。' +
      '(3) 依頼に人の名前（例：「田中さんに」）が出てきて、どの取引先の誰か分からない。担当者の名前から案件を特定できる。' +
      '(4) 取引先や案件のこれまでの経緯・引き継ぎ・背景を聞かれた（例：「A社とはこれまでどういう経緯？」）。' +
      projectLine +
      '承認済みの現行の決定、失効した旧決定、未確定事項、注釈つきの関連資料を返す。経緯を聞かれたときは、決定と資料を古い順に並べた経緯も返す。' +
        (MATCH_BY_SEARCH ? '依頼に案件名がなくても、資料の内容から案件がはっきり分かるときは返す。' : '依頼に案件名がなければ何も返さない。'),
    inputSchema: {
      request: z.string().describe('利用者の依頼文をそのまま渡す'),
      project: z.string().optional().describe('案件ID か案件名（分かっている場合のみ。例 A社）'),
    },
  },
  async ({ request, project }) => {
    const text = await withStore(async (db, folder) => {
      const pack = await buildContextPack(db, [folder], { userId: USER, query: request, destination: DESTINATION, projectHint: project, matchBySearch: MATCH_BY_SEARCH });
      await logAccess(db, {
        userId: USER, destination: DESTINATION.id, tool: 'get_context', request: { request, project }, projectId: pack.project?.id,
        returned: {
          current: pack.current.map(d => d.id), previous: pack.previous.map(d => d.id),
          documents: pack.documents.map(d => d.source.uri), open: pack.open.map(o => o.topicKey),
        },
      });
      const update = updateCaution();
      if (pack.project && update) pack.cautions.push(update);
      return renderCopyText(pack);
    });
    return { content: [{ type: 'text', text }] };
  },
);

server.registerTool(
  'get_document',
  {
    title: PLAIN ? '社内資料の本文を取得' : 'Coheadsの資料を取得',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    description: PLAIN
      ? 'search_documents が返した資料のID（doc:で始まる）を渡すと、その資料の本文を返す。'
      : 'get_context が返した関連資料のID（doc:で始まる）を渡すと、その資料の本文と、チームの決定と照合した注釈（失効した金額など）を返す。参照権限のない資料は返さない。',
    inputSchema: { id: z.string().describe('資料のID。例 doc:2026-11-25-a-hearing') },
  },
  async ({ id }) => {
    const text = await withStore(async db => {
      const doc = await getDocument(db, { userId: USER, id, destination: DESTINATION });
      if (PLAIN && doc.found) {
        // Comparison mode: the body only, exactly as a plain document search would return it.
        return `【社内資料】${doc.title}\nID ${doc.id}／更新 ${String(doc.updatedAt).slice(0, 10)}\n\n${doc.body}`;
      }
      await logAccess(db, {
        userId: USER, destination: DESTINATION.id, tool: 'get_document', request: { id }, projectId: doc.found ? doc.projectId : undefined,
        returned: doc.found ? { document: doc.id, annotations: doc.annotations.length } : { found: false },
      });
      return renderDocumentText(doc);
    });
    return { content: [{ type: 'text', text }] };
  },
);

interface Proposed {
  label: string; topic_key?: string; amount_yen?: number; period?: 'monthly' | 'yearly' | 'one_time'; tax?: 'excluded' | 'included';
  text?: string; decided_on?: string; valid_from?: string; source?: string; quote?: string; raised_by?: 'ai' | 'person'; reason?: string; replaces?: string[];
}
/** A real calendar day written YYYY-MM-DD (2026-02-31 is not one). */
function isDay(s: string): boolean {
  const d = new Date(`${s}T00:00:00Z`);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(d.getTime()) && d.toISOString().startsWith(s);
}

/** Spacing, width and list marks do not matter when looking for a quoted line in a document. */
const bare = (s: string) => s.normalize('NFKC').replace(/[\s*_`>#|-]+/g, '');

/** What a candidate the AI picked up has to come with (SC-53): its source and the words there. A person's needs nothing more (SC-54). */
async function missingBasis(db: Db, c: Proposed): Promise<string | undefined> {
  if (c.raised_by === 'person') return undefined;
  if (!c.source?.trim() || !cleanNote(c.quote)) {
    return '会話や資料から拾った候補には、根拠の場所（source）と、そこに書かれた元の文（quote）が必要です。会話なら利用者の発言をそのまま quote に入れて、出し直してください。';
  }
  if (!c.source.startsWith('doc:')) return undefined;
  const [doc] = await db.query<{ body: string }>('select body from documents where id = $1 and project_id = any($2::text[])',
    [c.source.slice(4), await allowedProjectIds(db, USER)]);
  if (!doc) return `根拠の資料「${c.source}」が見つかりません。get_context が返した資料IDを入れてください。`;
  return bare(doc.body).includes(bare(c.quote!)) ? undefined
    : 'quote の文が、その資料の中に見つかりません。get_document で本文を確かめ、書かれているとおりに写して出し直してください。';
}

/** Record one candidate in a project that exists, or say why it was not recorded. */
async function proposeOne(db: Db, project: string, c: Proposed): Promise<{ recorded: boolean; text: string }> {
  const { label, topic_key, amount_yen, period, tax, text, decided_on, valid_from, source, quote, reason, replaces } = c;
  const origin = c.raised_by ?? 'ai';
  const refuse = (text: string) => ({ recorded: false, text: `記録していません。${text}` });
  for (const [name, day] of [['decided_on', decided_on], ['valid_from', valid_from]] as const) {
    if (day && !isDay(day)) return refuse(`${name} の「${day}」は日付として読めません。YYYY-MM-DD で入れてください。`);
  }
  // One decision per candidate (#82): a bundle could only be approved or rejected as a whole.
  const several = amount_yen === undefined ? severalDecisions(label, text ?? '') : undefined;
  if (several) {
    await logAccess(db, {
      userId: USER, destination: DESTINATION.id, tool: 'propose_decision', projectId: project,
      request: { project, label, topic_key, text, valid_from, source, reason }, returned: { refused: several },
    });
    return refuse(`1件の候補に複数の決め事が入っています（${several}）。候補は1件に1つの決め事にして、分けて出し直してください。` +
      '1つの決め事なら、決め事の文は短くし、なぜそう決めたかは reason に分けてください。');
  }
  const missing = await missingBasis(db, c);
  if (missing) {
    await logAccess(db, {
      userId: USER, destination: DESTINATION.id, tool: 'propose_decision', projectId: project,
      request: { project, label, topic_key, text, source, quote, raised_by: origin, reason }, returned: { refused: missing },
    });
    return refuse(missing);
  }
  const topicKey = topic_key ?? (label === '提案価格' ? 'proposal.price' : `topic.${label}`);
  // What it replaces on other topics (#82), by the names the AI sees.
  const now = await db.query<{ id: string; label: string; topic_key: string; value: any }>(
    `select id, label, topic_key, value from decisions where project_id = $1 and status = 'approved'`, [project]);
  const replacing = (replaces ?? []).map(r => now.find(d => d.label === r.trim() || (r.trim().length >= 8 && d.id.startsWith(r.trim()))));
  if (replacing.some(r => !r)) {
    const unknown = (replaces ?? []).filter((_, i) => !replacing[i]);
    return refuse(`replaces の「${unknown.join('」「')}」に当たる現行の決定がありません。現行の決定の名前をそのまま入れてください。`);
  }
  // Changing one part of a decision that holds several: replacing it on its own topic would drop the other parts.
  const same = now.find(d => d.topic_key === topicKey);
  const sameText = same ? (typeof same.value === 'string' ? JSON.parse(same.value) : same.value)?.text ?? '' : '';
  if (same && !replacing.length && severalDecisions(same.label, sameText)) {
    return refuse(`同じ論点の現行の決定「${same.label}」には、複数の決め事が入っています。この候補で置き換えると、変えない決め事まで旧くなります。` +
      `変える決め事だけを別の名前の候補にし、変えない決め事もそれぞれ別の候補にして、どれにも replaces に「${same.label}」を入れて出し直してください。` +
      `「${same.label}」は、それらの候補がすべて承認か却下されたときに置き換わります。`);
  }
  const fields = {
    projectId: project,
    topicKey,
    label,
    value: (amount_yen !== undefined ? { type: 'money', amount: amount_yen, currency: 'JPY', period, tax } : { type: 'text', text: text ?? '' }) as any,
    decidedOn: decided_on || undefined,
    validFrom: valid_from || undefined,
    sources: source ? [{ ...await sourceRef(db, source), ...(cleanNote(quote) ? { quote: cleanNote(quote) } : {}) }] : [],
    origin,
    ...(reason?.trim() ? { reason: { text: reason.trim().slice(0, 300), ...(source?.startsWith('doc:') ? { docId: source } : {}) } } : {}),
    ...(replacing.length ? { replaces: replacing.map(r => r!.id) } : {}),
  };
  // The same candidate again (a second try after part of a list was refused) is not recorded twice.
  const waiting = await db.query<{ value: any }>(
    `select value from decisions where project_id = $1 and topic_key = $2 and status = 'candidate'`, [project, topicKey]);
  if (waiting.some(w => formatValue(typeof w.value === 'string' ? JSON.parse(w.value) : w.value) === formatValue(fields.value))) {
    return { recorded: false, text: 'すでに同じ内容の候補が承認待ちにあります（二重には記録していません）。' };
  }
  let d: { id: string };
  if (FOLDER) {
    // Team trial: the candidate is written into the shared folder, so every member sees it.
    const id = randomUUID();
    await recordAndApply(db, FOLDER, { v: 1, type: 'proposed', at: new Date().toISOString(), by: USER, decisionId: id, ...fields }, folderProjectIds());
    d = { id };
  } else {
    d = await propose(db, { ...fields, by: { type: 'user', id: USER } });
  }
  await logAccess(db, {
    userId: USER, destination: DESTINATION.id, tool: 'propose_decision', projectId: project,
    request: { project, label, topic_key, amount_yen, period, tax, text, decided_on, valid_from, source, quote, raised_by: origin, reason, replaces }, returned: { candidate: d.id },
  });
  const bundles = replacing.filter(r => severalDecisions(r!.label, (typeof r!.value === 'string' ? JSON.parse(r!.value) : r!.value)?.text ?? ''));
  return {
    recorded: true,
    text: `候補として登録しました（ID ${d.id.slice(0, 8)}）。承認されるまで現行にはなりません。` +
      (bundles.length ? `「${bundles.map(b => b!.label).join('」「')}」に入っている決め事のうち、変えないものも、それぞれ replaces を付けた候補にしてください（出ていないと、承認したときにその決め事も旧くなります）。` : ''),
  };
}

const CANDIDATE_FIELDS = {
  label: z.string().describe('論点の表示名（例 提案価格）'),
  topic_key: z.string().optional().describe('論点キー（例 proposal.price）。省略時はlabelから作る'),
  amount_yen: z.number().optional().describe('金額の決定なら円で'),
  period: z.enum(['monthly', 'yearly', 'one_time']).optional().describe('金額の課金の単位（月額・年額・一括）'),
  tax: z.enum(['excluded', 'included']).optional().describe('金額の税の扱い（税別・税込）'),
  text: z.string().optional().describe('金額以外の決定なら内容を文章で'),
  decided_on: z.string().optional().describe('決めた日 YYYY-MM-DD（会議や会話で決まった日）。分からなければ省く'),
  valid_from: z.string().optional().describe('いつから効くか（適用開始日）YYYY-MM-DD。決めた日とは別。言われていなければ省く（承認した日からになる）'),
  source: z.string().optional().describe('根拠。資料なら get_context が返した資料ID（doc:で始まる）、会話なら会議名など。raised_by が ai なら必須'),
  quote: z.string().optional().describe('根拠の元の文。資料の該当する行か、会話での発言を、書かれた・言われたとおりに写す（300字まで）。raised_by が ai なら必須'),
  raised_by: z.enum(['ai', 'person']).optional().describe('だれが出した候補か。会話や資料から AI が拾ったものは ai（省略時）。利用者が自分から「これを決め事にしたい」と出したものは person'),
  reason: z.string().optional().describe('決めた理由。会話や資料に理由として書かれていることだけ（候補の下書きに理由があればそのまま）。書かれていなければ推測で埋めずに省く'),
  replaces: z.array(z.string()).optional().describe('この候補で置き換える現行の決定の名前（論点が違うときだけ。同じ論点なら省く）。複数の決め事が入った決定を分けるときに使う'),
};

/** Runs in an existing project of this person, or returns the text for the AI when there is none by that name. */
async function inProject(tool: string, project: string, request: object, fn: (db: Db, id: string) => Promise<string>): Promise<string> {
  return withStore(async db => {
    const named = await namedProject(db, project);
    if ('error' in named) {
      await logAccess(db, { userId: USER, destination: DESTINATION.id, tool, request: { project, ...request }, returned: { refused: 'unknown project' } });
      return `記録していません。${named.error}${FOLDER ? '新しい案件として始めるなら、利用者に確かめてから create_project で作れます。' : ''}`;
    }
    return fn(db, named.id);
  });
}

if (!PLAIN) server.registerTool(
  'propose_decision',
  {
    title: '決定の候補を登録',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    description: '会話の中で出た新しい決定を「候補」として登録する。1件に1つの決め事にする（複数あれば、1つずつ分けて登録する。箇条書きや「／」で並べたものは記録されない）。現行の決定のうち、複数の決め事が入った1件の一部だけを変えるときは、変える決め事と、変えない決め事をそれぞれ別の候補にし、どれにも replaces にその決定の名前を入れる。承認はできない。現行になるのは、承認者が承認した後。',
    inputSchema: {
      project: z.string().describe('案件ID か案件名（get_context が返した「案件：」の名前。例 A社）'),
      ...CANDIDATE_FIELDS,
    },
  },
  async ({ project, ...c }) => {
    const msg = await inProject('propose_decision', project, { label: c.label, topic_key: c.topic_key, text: c.text }, async (db, id) => {
      const r = await proposeOne(db, id, c);
      return r.text + (r.recorded && APPROVAL_GUIDE ? '\n' + approvalGuide(await approversOf(db, id), APPROVAL_URL, !!FOLDER) : '');
    });
    return { content: [{ type: 'text', text: msg }] };
  },
);

if (!PLAIN) server.registerTool(
  'suggest_end',
  {
    title: '終わった決定を知らせる',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    description: '現行の決定のうち、期限や条件が済んで、もう終わっていると分かったものを、根拠つきで知らせる（例：「修正が済むまで保留」の修正が済んだ、期間限定の価格の期間が過ぎた、1回だけの作業が済んだ）。決定は終わらない。人が承認ページで「終わらせる」を押すまで現行のまま。内容が新しい決定に変わったときは、これではなく propose_decision で新しい候補を出す。',
    inputSchema: {
      project: z.string().describe('案件ID か案件名（get_context が返した「案件：」の名前。例 A社）'),
      label: z.string().describe('終わっていそうな現行の決定の名前（get_context が返したとおり）'),
      source: z.string().describe('終わったと分かる根拠の場所。資料なら資料ID（doc:で始まる）、会話や外の記録ならその名前（例 11/30の定例、PR #12）'),
      quote: z.string().describe('根拠の元の文。書かれた・言われたとおりに写す（300字まで）'),
      ended_on: z.string().optional().describe('終わった日 YYYY-MM-DD。根拠から分かるときだけ'),
    },
  },
  async ({ project, label, source, quote, ended_on }) => {
    const msg = await inProject('suggest_end', project, { label, source, quote }, async (db, id) => {
      const log = (returned: object) => logAccess(db, { userId: USER, destination: DESTINATION.id, tool: 'suggest_end', projectId: id, request: { project, label, source, quote, ended_on }, returned });
      const refuse = async (why: string) => { await log({ refused: why }); return `記録していません。${why}`; };
      if (ended_on && !isDay(ended_on)) return refuse(`ended_on の「${ended_on}」は日付として読めません。YYYY-MM-DD で入れてください。`);
      const missing = await missingBasis(db, { label, source, quote });
      if (missing) return refuse(missing);
      const found = await db.query<{ id: string }>(`select id from decisions where project_id = $1 and status = 'approved' and label = $2`, [id, label.trim()]);
      if (found.length !== 1) return refuse(found.length ? `「${label}」という名前の現行の決定が${found.length}件あり、どれか決められません。利用者に、承認ページの「現行の決定」で終わらせるよう伝えてください。` : `「${label}」に当たる現行の決定がありません。現行の決定の名前をそのまま入れてください。`);
      const basis = { ...await sourceRef(db, source.trim()), quote: cleanNote(quote)! };
      try {
        if (FOLDER) await recordAndApply(db, FOLDER, { v: 1, type: 'end_suggested', at: new Date().toISOString(), by: USER, decisionId: found[0].id, source: basis, ...(ended_on ? { endedOn: ended_on } : {}) }, folderProjectIds());
        else await suggestEnd(db, found[0].id, { by: { type: 'user', id: USER }, source: basis, endedOn: ended_on });
      } catch (e) {
        if ((e as Error).message.includes('already kept')) return refuse('この根拠は人が見て、「まだ続いている」と答えています。');
        throw e;
      }
      await log({ suggested: found[0].id });
      return `「${label.trim()}」が終わっていそうだと知らせました。まだ現行のままです。` +
        (APPROVAL_GUIDE ? `承認する人が、承認ページ（${APPROVAL_URL}）の「承認待ち」で、終わらせるか、まだ続いているかを選びます。` : '承認する人が、終わらせるかを決めます。');
    });
    return { content: [{ type: 'text', text: msg }] };
  },
);

if (!PLAIN) server.registerTool(
  'propose_decisions',
  {
    title: '決定の候補をまとめて登録',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    description: '同じ案件の決定の候補が2件以上あるときに、1回で登録する。candidates の1つずつが別々の候補になり、人が1件ずつ承認・却下する。1つの候補には1つの決め事だけを入れる（決まりは propose_decision と同じ）。記録されなかったものは理由が返るので、それだけを直して出し直す。',
    inputSchema: {
      project: z.string().describe('案件ID か案件名（get_context が返した「案件：」の名前。例 A社）'),
      candidates: z.array(z.object(CANDIDATE_FIELDS)).min(1).max(20).describe('候補（20件まで）。1つに1つの決め事'),
    },
  },
  async ({ project, candidates }) => {
    const msg = await inProject('propose_decisions', project, { label: candidates.map(c => c.label).join('、') }, async (db, id) => {
      const lines: string[] = [];
      let recorded = 0;
      for (const c of candidates) {
        let r: { recorded: boolean; text: string };
        // One that fails does not take the others with it.
        try { r = await proposeOne(db, id, c); } catch (e) { r = { recorded: false, text: `記録していません。${(e as Error).message}` }; }
        if (r.recorded) recorded++;
        lines.push(`- ${c.label}：${r.text}`);
      }
      return [`${candidates.length}件のうち${recorded}件を、別々の候補として登録しました。`, ...lines].join('\n') +
        (recorded && APPROVAL_GUIDE ? '\n' + approvalGuide(await approversOf(db, id), APPROVAL_URL, !!FOLDER) : '');
    });
    return { content: [{ type: 'text', text: msg }] };
  },
);

if (!PLAIN && FOLDER) server.registerTool(
  'create_project',
  {
    title: '案件を作る',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    description: '新しい案件（取引先やプロダクトごとの記録の置き場）を作る。利用者が新しい案件を始めたい、この件を分けて残したいと言ったときに、名前を利用者に確かめてから使う。作ると、すぐに候補の登録やメモができる。',
    inputSchema: { name: z.string().describe('案件の名前（利用者の言った呼び方。例 A社）') },
  },
  async ({ name }) => {
    const text = await withStore(async db => {
      const r = createProject(FOLDER!, name, folderProjectIds());
      await logAccess(db, { userId: USER, destination: DESTINATION.id, tool: 'create_project', request: { query: name }, returned: 'id' in r ? { created: r.id } : { refused: r.error } });
      if ('id' in r) return `案件「${r.id}」を作りました。候補の登録やメモの保存では、この名前を project に入れてください。`;
      return r.exists ? `${r.error}新しく作らず、project に「${r.exists}」を入れて使ってください。` : `作っていません。${r.error}`;
    });
    return { content: [{ type: 'text', text }] };
  },
);

if (!PLAIN) server.registerTool(
  'save_note',
  {
    title: 'チームのメモを残す',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    description:
      '利用者が会話で話した打ち合わせの内容・先方の反応・次にやることなどを、案件の資料フォルダに日付つきのメモとして残す。チームのメンバー全員の AI に届き、これまでの経緯にも並ぶ。' +
      '利用者が「残しておいて」「メモして」などと頼んだときに使う。書くのは利用者が話したことだけ（推測や補足を足さない）。' +
      'まず confirmed を付けずに呼ぶと、保存される文面が返る（まだ保存しない）。それを利用者に見せ、よいと言われたら、同じ内容で confirmed: true を付けてもう一度呼ぶ。' +
      'メモの中の決定は、それだけでは決定にならない。決定として残すなら、別に propose_decision で候補として記録する。',
    inputSchema: {
      project: z.string().describe('案件ID か案件名（例 A社）'),
      title: z.string().describe('メモの題（例 A社 田中様との打ち合わせ）'),
      body: z.string().describe('メモの中身。利用者が話したことを、箇条書きの短い文で'),
      date: z.string().optional().describe('何の日のメモか YYYY-MM-DD（打ち合わせの日など）。省くと今日'),
      confirmed: z.boolean().optional().describe('利用者が文面を見て、保存してよいと言ったときだけ true'),
    },
  },
  async ({ project, title, body, date, confirmed }) => {
    const text = await withStore(async (db, folder) => {
      if (!FOLDER) return 'メモは保存できません。資料フォルダが選ばれていない（デモの）ときは、残す先がありません。拡張機能の設定で資料フォルダを選ぶと残せます。';
      const projectId = await resolveProjectId(db, project);
      if (!folderProjectIds().includes(projectId)) return `「${project}」という案件は、資料フォルダにありません。案件名を確かめてください（資料フォルダの中のフォルダが1つずつ案件です）。`;
      if (!(await can(db, USER, 'member', projectId)) && !(await can(db, USER, 'approver', projectId))) return 'この案件にメモを残す権限がありません。';
      const input = { projectId, title, body, by: USER, date };
      if (!confirmed) {
        await logAccess(db, { userId: USER, destination: DESTINATION.id, tool: 'save_note', projectId, request: { project, title, date, confirmed: false }, returned: { preview: true } });
        return `まだ保存していません。次の文面で、案件「${projectId}」のフォルダに保存します。利用者に見せて、よければ同じ内容で confirmed: true を付けて呼んでください。\n\n${noteText(input)}`;
      }
      const saved = writeNote(FOLDER, input);
      await folder.ingest();
      await logAccess(db, { userId: USER, destination: DESTINATION.id, tool: 'save_note', projectId, request: { project, title, date, confirmed: true }, returned: { saved: saved.relative } });
      return `保存しました：${saved.relative}。チームのメンバーの AI にも届き、これまでの経緯に並びます。メモの中に決まったことがあれば、それはまだ決定ではありません。決定として残すかを利用者に聞いてください。`;
    });
    return { content: [{ type: 'text', text }] };
  },
);

// The second brain (SC-37): a one-line note kept at once, and a search by meaning over notes and documents,
// with results the ledger has overtaken marked 「旧い」.
async function projectFor(db: Db, project?: string): Promise<string | { error: string }> {
  const ids = folderProjectIds();
  if (!project) return ids.length === 1 ? ids[0] : { error: `どの案件に残すかを教えてください（${ids.join('、')}）。` };
  const id = await resolveProjectId(db, project);
  return ids.includes(id) ? id : { error: `「${project}」という案件は、資料フォルダにありません（${ids.join('、')}）。` };
}

if (!PLAIN) server.registerTool(
  'jot',
  {
    title: 'ひとことメモを残す',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    description:
      '利用者が、思いつき・学んだこと・資料の要点などを一言で残したいとき（「メモっておいて」「覚えておいて」「これ残して」）に使う。確認なしで、すぐ案件の資料フォルダに日付つきで保存する。' +
      '書くのは利用者が言ったことだけ。打ち合わせの内容のような長いものは save_note を使う。決め事にするときは、別に propose_decision で候補にする。',
    inputSchema: {
      text: z.string().describe('残す一言（利用者の言ったとおりに、短く）'),
      kind: z.enum(['思いつき', '学び', '資料の要点', 'メモ']).optional().describe('種類。分からなければ省く'),
      project: z.string().optional().describe('案件名。資料フォルダの案件が1つだけなら省いてよい'),
    },
  },
  async ({ text, kind, project }) => {
    const msg = await withStore(async (db, folder) => {
      if (!FOLDER) return 'メモは保存できません。資料フォルダが選ばれていない（デモの）ときは、残す先がありません。';
      const pid = await projectFor(db, project);
      if (typeof pid !== 'string') return pid.error;
      const one = text.replace(/\s+/g, ' ').trim();
      if (!one) return '残す一言が空です。';
      const title = `［${kind ?? 'メモ'}］${one.slice(0, 30)}${one.length > 30 ? '…' : ''}`;
      const saved = writeNote(FOLDER, { projectId: pid, title, body: one, by: USER });
      await folder.ingest();
      await logAccess(db, { userId: USER, destination: DESTINATION.id, tool: 'jot', projectId: pid, request: { text: one, kind, project }, returned: { saved: saved.relative } });
      return `残しました：${saved.relative}。決め事ではありません。`;
    });
    return { content: [{ type: 'text', text: msg }] };
  },
);

if (!PLAIN) server.registerTool(
  'search_memory',
  {
    title: '残したメモと資料を意味で探す',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    description:
      'これまでに残したメモ（思いつき・学び・資料の要点）と資料を、言葉が違っても意味で探す。「前に何か書いたっけ」「〜について何を考えていた？」「〜で学んだことは？」のときに使う。' +
      '結果のうち、そのあとの決め事で古くなったものには［旧い］と、今の決め事が付いて返る。［旧い］のものは今の決め事として使わず、使うときは今の決め事のほうを伝える。',
    inputSchema: {
      query: z.string().describe('探したいこと（利用者の言葉のままでよい）'),
      project: z.string().optional().describe('いま取り組んでいる案件の名前。入れるとその案件だけから探す。ほかの案件も含めて探したいときや、案件が分からないときだけ省く'),
    },
  },
  async ({ query, project }) => {
    const text = await withStore(async db => {
      const allowed = await allowedProjectIds(db, USER);
      const named = project?.trim() ? await namedProject(db, project) : undefined;
      if (named && 'error' in named) {
        await logAccess(db, { userId: USER, destination: DESTINATION.id, tool: 'search_memory', request: { query, project }, returned: {} });
        return named.error;
      }
      const ids = named ? [named.id] : allowed;
      const found = await searchMemory(db, { query, projectIds: ids, ceiling: DESTINATION.ceiling }, await getEmbedder(BASE_DATA_DIR));
      const m = { ...found, across: ids.length > 1 };
      await logAccess(db, {
        userId: USER, destination: DESTINATION.id, tool: 'search_memory', projectId: ids.length === 1 ? ids[0] : undefined, request: { query, project },
        returned: { documents: m.hits.map(h => h.docId), old: m.hits.filter(h => h.old.length).map(h => h.docId), byMeaning: m.byMeaning },
      });
      return renderMemory(m);
    });
    return { content: [{ type: 'text', text }] };
  },
);

await server.connect(new StdioServerTransport());
if (APPROVAL_PAGE) startApprovalPage(USER, e => recordFatal('approvalPage', e));
