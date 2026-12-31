// A small approval page on this computer (http://127.0.0.1:4319), started by the MCP server. No terminal needed.
// Tabs: candidates to approve, current decisions, notes (keep anything, find it by meaning), who may approve, text to
// paste into other AIs, what reached the AI, how to stop.
// People approve or reject candidates here; the AI can only propose them. Nothing here names the tools or the
// product (only the browser tab title does), so the page reads as "the team's records".
import { randomBytes } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { logAccess } from './audit';
import { buildContextPack, docCandidatesFor } from './contextPack';
import type { DocCandidate } from './conflicts';
import { randomUUID } from 'node:crypto';
import type { Db } from './db';
import { approve, cleanNote, decisionsFor, expire, keepGoing, localDate, propose, reject } from './ledger';
import { defaultEnd, maybeEnded, nextDay, type MaybeEnded } from './endings';
import { getEmbedder } from './embed';
import { noteContent, searchMemory, type MemoryHit } from './memory';
import { writeNote } from './notes';
import { createProject } from './projects';
import { severalDecisions } from './oneDecision';
import { renderCopyText, renderPasteText } from './renderers/copyText';
import type { Classification, DecisionOrigin } from './types';
import { allowedProjectIds, can } from './permissions';
import { formatValue } from './normalize';
import { BASE_DATA_DIR, clearLocalData, FOLDER, folderProjectIds, newerTeamMembers, updateCaution, updateNotice, VERSION, withStore } from './runtime';
import { CLIENTS, clientById, connectHome, isConnected, serverEntry, upsertJson, writeClient } from './connectAi';
import { cleanName, memberVersions, recordAndApply, teamState } from './sharedLedger';

export const APPROVAL_PORT = Number(process.env.SB_APPROVAL_PORT ?? 4319);
export const APPROVAL_URL = `http://127.0.0.1:${APPROVAL_PORT}/`;
const TOKEN = randomBytes(16).toString('hex'); // forms carry it, so other web pages cannot post here
const HOSTS = [`127.0.0.1:${APPROVAL_PORT}`, `localhost:${APPROVAL_PORT}`];
// Same ceiling as the Claude side, so people on other AIs get the same content (acceptance S18).
const COPY_DESTINATION = { id: 'copy', ceiling: (process.env.SB_CEILING ?? 'confidential') as Classification };

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
const parse = (v: any) => (typeof v === 'string' ? JSON.parse(v) : v);
const when = (iso: string | Date) => new Date(iso).toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo', year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const shownValue = (value: any) => (value?.type === 'money' ? formatValue(value) : value?.text ?? JSON.stringify(value));
const tokenField = `<input type="hidden" name="t" value="${TOKEN}">`;

/** Errors from the ledger are for developers; people see what happened and what to do. */
function friendly(e: unknown): string {
  const m = (e as Error)?.message ?? String(e);
  if (m.includes('not an approver')) return 'できませんでした。承認や、承認する人の変更ができるのは、「承認する人」に載っている人だけです。';
  if (m.includes('empty name')) return '名前を入れてください。';
  if (m.includes('only candidates') || m.includes('cannot approve')) return 'その候補は、すでに承認または却下されています。';
  if (m.includes('only approved decisions')) return 'その決定は、すでに終わっているか、置き換えられています。';
  if (m.includes('end date must be after')) return '終わる日は、その決定が有効になった日より後にしてください。';
  if (m.includes('end date must be')) return '終わる日を選んでください。';
  return `できませんでした：${m}`;
}

// Tabs that follow the chosen project (SC-52), and the ones that are about the whole team or this computer.
const PROJECT_TABS = [
  ['/project', '案件'],
  ['/', '承認待ち'],
  ['/current', '現行の決定'],
  ['/memory', 'メモと検索'],
  ['/copy', 'ほかの AI に貼る'],
  ['/log', 'AI に渡したもの'],
] as const;
const SETTING_TABS = [
  ['/team', '承認する人'],
  ['/connect', 'ほかの AI でも使う'],
  ['/update', '新しい版'],
  ['/data', 'やめ方とデータ'],
] as const;

// ---- 案件ごとに見る（SC-52） ----
// One project is chosen above the tabs and every project tab shows only that one; 「すべての案件」 shows them together.
// The choice is kept in a cookie, so links and buttons do not have to carry it. It only narrows what is shown:
// what a person may read or approve is still decided per project.

interface ProjectRow { id: string; name: string; pending: number }
const VIEW_COOKIE = 'project_view';

async function projectRows(db: Db, user: string): Promise<ProjectRow[]> {
  return db.query<ProjectRow>(
    `select p.id, p.name, (select count(*)::int from decisions d where d.project_id = p.id and d.status = 'candidate') as pending
     from projects p where p.id = any($1::text[]) order by p.name`, [await allowedProjectIds(db, user)]);
}

const viewCookie = (id: string) => `${VIEW_COOKIE}=${encodeURIComponent(id)}; Path=/; SameSite=Strict; HttpOnly; Max-Age=31536000`;

/** The project asked for in the address (?view=, empty = all), or else the one chosen last. */
function askedView(req: IncomingMessage, url: URL): string {
  const asked = url.searchParams.get('view');
  if (asked !== null) return asked;
  const kept = String(req.headers.cookie ?? '').split(/;\s*/).find(c => c.startsWith(`${VIEW_COOKIE}=`))?.slice(VIEW_COOKIE.length + 1) ?? '';
  try { return decodeURIComponent(kept); } catch { return ''; }
}

function switcher(path: string, projects: ProjectRow[], view?: string): string {
  const here = PROJECT_TABS.some(t => t[0] === path) ? path : '/project';
  const chip = (id: string, label: string, n: number, on: boolean) =>
    `<a href="${here}?view=${encodeURIComponent(id)}"${on ? ' class="on"' : ''}>${esc(label)}${n ? `<span class="n" title="承認待ち">${n}</span>` : ''}</a>`;
  return `<div class="projects">${chip('', 'すべての案件', projects.reduce((n, p) => n + p.pending, 0), !view)}${projects.map(p => chip(p.id, p.name, p.pending, p.id === view)).join('')}</div>`;
}

function shell(user: string, path: string, body: string, message: string | undefined, projects: ProjectRow[], view?: string): string {
  const tab = [...PROJECT_TABS, ...SETTING_TABS].find(t => t[0] === path)?.[1] ?? '';
  const links = (tabs: readonly (readonly [string, string])[]) => tabs.map(([href, label]) => `<a href="${href}"${href === path ? ' class="on"' : ''}>${label}</a>`).join('');
  return `<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(tab)}（Coheads）</title>
<style>
body{font-family:system-ui,sans-serif;max-width:760px;margin:24px auto;padding:0 16px;color:#222;line-height:1.6}
h1{font-size:20px;margin:16px 0 4px}h2{font-size:16px;margin:24px 0 6px}
nav{display:flex;flex-wrap:wrap;gap:4px;border-bottom:1px solid #ddd} label.pick{font-size:13px;color:#356;margin-right:6px;white-space:nowrap}
nav a{padding:6px 12px;color:#356;text-decoration:none;border-radius:6px 6px 0 0}nav a.on{background:#356;color:#fff}
textarea.memo-in{height:72px;font-family:inherit;font-size:14px}.old{color:#a33;font-weight:bold}details{margin-top:6px}details input[type=text]{width:100%;box-sizing:border-box;margin:2px 0 6px}
.projects{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:14px}.projects a{padding:4px 12px;border:1px solid #bbb;border-radius:16px;color:#222;text-decoration:none;font-size:14px}.projects a.on{background:#222;border-color:#222;color:#fff}
.projects .n{display:inline-block;margin-left:6px;padding:0 7px;border-radius:9px;background:#c60;color:#fff;font-size:12px}
.settings{font-size:13px;color:#777;margin:6px 0 0}.settings a{color:#356;margin-right:12px}.settings a.on{font-weight:bold;color:#222;text-decoration:none}
ul.cards{padding:0}ul.cards>li{list-style:none;border:1px solid #ddd;border-radius:8px;padding:12px 14px;margin:10px 0}
.t{font-size:16px}.m{color:#666;font-size:13px;margin:4px 0 8px}
button{font-size:14px;padding:6px 14px;border-radius:6px;border:1px solid #2a6;background:#2a6;color:#fff;cursor:pointer}
button.sub{background:#fff;color:#a33;border-color:#a33}button.danger{background:#a33;border-color:#a33}
.msg{background:#eef7ee;padding:8px 12px;border-radius:6px}.warn{background:#fff6e5;padding:8px 12px;border-radius:6px}
.from{display:inline-block;padding:0 8px;border-radius:9px;font-size:12px;vertical-align:middle;background:#e8eef5;color:#356}.from.person{background:#fdeeda;color:#850}
input.cmt{width:100%;box-sizing:border-box;margin:0 0 8px}
.note{color:#777;font-size:13px}input[type=text],input[type=date],select{font-size:14px;padding:5px 8px;border:1px solid #bbb;border-radius:6px}
table{border-collapse:collapse;width:100%;font-size:13px}td,th{border-bottom:1px solid #eee;padding:6px 4px;text-align:left;vertical-align:top}
textarea{width:100%;height:320px;font-size:13px;font-family:ui-monospace,monospace;box-sizing:border-box}
ol li,ul.plain li{margin:4px 0}
</style>
${SETTING_TABS.some(t => t[0] === path) ? '' : switcher(path, projects, view)}
<nav>${links(PROJECT_TABS)}</nav>
<div class="settings">全体の設定：${links(SETTING_TABS)}</div>
<p class="m">あなた：${esc(user)}／${FOLDER ? `資料フォルダ：${esc(FOLDER)}` : 'デモ（架空の取引先 A社・B社）'}</p>
${updateNotice() ? `<p class="warn">${esc(updateNotice())}</p>` : ''}
${message ? `<p class="msg">${esc(message)}</p>` : ''}
${body}</html>`;
}

// ---- 承認待ち ----

// Tick or untick every "選ぶ" box, and ask before acting on the ticked ones.
const pickAll = (form: string) => `<button type="button" class="sub" onclick="document.querySelectorAll('input[form=${form}]').forEach(function(b){b.checked=true})">すべて選ぶ</button> <button type="button" class="sub" onclick="document.querySelectorAll('input[form=${form}]').forEach(function(b){b.checked=false})">選ぶのをやめる</button>`;
const PICK_ALL = pickAll('bulk');
const BULK_CONFIRM = "var n=document.querySelectorAll('input[form=bulk]:checked').length;if(!n){alert('選ばれた候補がありません。各候補の「選ぶ」にチェックを入れてください。');return false}var a=event.submitter&&event.submitter.value==='reject'?'却下':'承認';return confirm('選んだ'+n+'件を'+a+'します。よろしいですか？')";

// ---- 承認・却下のコメント（SC-53） ----

const ORIGIN: Record<DecisionOrigin, string> = { ai: 'AI が拾った', person: '人が出した' };
const originMark = (o?: string | null) => (o === 'ai' || o === 'person' ? `<span class="from ${o}">${ORIGIN[o]}</span> ` : '');

/** The comment box beside the two buttons. Never required: an empty one must not stop anyone (SC-54). */
function decideForm(action: string, hidden: string, rejectLabel: string): string {
  // Enter in the box must not press the first button (approve) by itself.
  return `<form method="post" action="${action}">${tokenField}${hidden}
         <input type="text" class="cmt" name="note" maxlength="300" aria-label="コメント" placeholder="コメント（なくてもよい）" onkeydown="if(event.key==='Enter')event.preventDefault()">
         <button name="do" value="approve">承認する</button> <button name="do" value="reject" class="sub">${rejectLabel}</button></form>`;
}

/** Candidates this person put forward that someone else rejected in the last two weeks, with what they wrote. */
async function returnedView(user: string, view?: string): Promise<string> {
  const rows = await withStore(async db => (await db.query<any>(
    `select d.label, d.value, d.recorded_by, d.outcome_note, e.at, e.by, p.name as project
     from decisions d join projects p on p.id = d.project_id join decision_events e on e.decision_id = d.id and e.type = 'rejected'
     where d.status = 'rejected' and d.origin = 'person' and d.project_id = any($1::text[]) and e.at > now() - interval '14 days' order by e.at desc`,
    [view ? [view] : await allowedProjectIds(db, user)]))
    .filter(r => parse(r.recorded_by)?.id === user && parse(r.by)?.id !== user));
  return rows.length ? `<h2>あなたが出して、却下された候補（2週間以内）</h2><ul class="cards">${rows.map(r => `<li><div class="t">${view ? '' : `${esc(r.project)}：`}${esc(r.label)} → ${esc(shownValue(parse(r.value)))}</div>
      <div class="m">${esc(when(r.at))}に${esc(parse(r.by)?.id)}が却下${r.outcome_note ? `<br>理由：${esc(r.outcome_note)}` : ''}</div></li>`).join('')}</ul>` : '';
}

/** Cards under a heading per project, or without one when a single project is shown. Rows come sorted by project. */
function byProject<T>(rows: T[], view: string | undefined, name: (r: T) => string, card: (r: T) => string): string {
  const list = (rs: T[]) => `<ul class="cards">${rs.map(card).join('')}</ul>`;
  if (!rows.length) return '';
  if (view) return list(rows);
  return [...new Set(rows.map(name))].map(n => { const rs = rows.filter(r => name(r) === n); return `<h2>${esc(n)}（${rs.length}件）</h2>${list(rs)}`; }).join('');
}

async function candidatesView(user: string, view?: string, projects: ProjectRow[] = []): Promise<string> {
  const rows = await withStore(async db => {
    const cands = await db.query<any>(
      `select d.id, d.label, d.value, d.valid_from::text as valid_from, d.decided_on::text as decided_on, d.recorded_at, d.recorded_by, d.sources, d.reason, d.origin, d.replaces, p.name as project, d.project_id
       from decisions d join projects p on p.id = d.project_id where d.status = 'candidate' and d.project_id = any($1::text[]) order by p.name, d.recorded_at`, [view ? [view] : await allowedProjectIds(db, user)]);
    const out = [];
    for (const c of cands) {
      const ids: string[] = parse(c.replaces) ?? [];
      const replacing = ids.length ? (await db.query<{ label: string }>('select label from decisions where id = any($1::text[])', [ids])).map(r => r.label) : [];
      out.push({ ...c, replacing, mine: await can(db, user, 'approver', c.project_id) });
    }
    return out;
  });
  const mine = rows.filter(r => r.mine);
  // Narrowed to one project, candidates of the others are out of sight: say that they are there.
  const elsewhere = view ? projects.filter(p => p.id !== view && p.pending) : [];
  const bulk = mine.length >= 2;
  const card = (r: any) => {
    const by = parse(r.recorded_by)?.id ?? '';
    const src = (parse(r.sources) ?? []).map((s: any) => s.title ?? s.uri).join('、');
    const quotes = (parse(r.sources) ?? []).map((s: any) => s.quote).filter(Boolean);
    const buttons = r.mine
      ? decideForm('/decide', `<input type="hidden" name="id" value="${esc(r.id)}">`, '却下する')
      : '<p class="note">承認できるのは、「承認する人」に載っている人だけです。</p>';
    const pick = bulk && r.mine ? `<label class="pick"><input type="checkbox" name="id" value="${esc(r.id)}" form="bulk"> 選ぶ</label> ` : '';
    return `<li><div class="t">${pick}${originMark(r.origin)}${esc(r.label)} → <b>${esc(shownValue(parse(r.value)))}</b></div>
      <div class="m">${r.decided_on ? `決めた日：${esc(r.decided_on)}／` : ''}適用開始：${esc(r.valid_from ?? '承認した日')}／候補を出した人：${esc(by)}${src ? `／根拠：${esc(src)}` : ''}${quotes.map((q: string) => `<br>元の文：「${esc(q)}」`).join('')}${parse(r.reason)?.text ? `<br>理由：${esc(parse(r.reason).text)}` : '<br>理由：記載なし'}${r.replacing.length ? `<br>置き換える現行の決定：${esc(r.replacing.join('、'))}（同じ決定を置き換える候補がすべて承認か却下されたときに、置き換わります）` : ''}</div>${buttons}</li>`;
  };
  const items = byProject(rows, view, r => r.project, card);
  const fromDocs = await docCandidatesView(user, view);
  const ending = await endingView(user, view);
  // Several at once only by choice (#82): each candidate stays readable on its own card, and only the ones ticked
  // there are approved or rejected. Nothing is ticked to begin with, so a candidate arriving meanwhile is never taken.
  const all = bulk
    ? `<form id="bulk" method="post" action="/decide-all" onsubmit="${BULK_CONFIRM}">${tokenField}
       <p class="note">ふだんは1件ずつ、内容を読んで承認・却下してください。いくつかまとめるときは、下の各候補の「選ぶ」にチェックを入れてから押します。</p>
       ${PICK_ALL}
       <p><input type="text" class="cmt" name="note" maxlength="300" aria-label="まとめて付けるコメント" placeholder="選んだ候補すべてに付けるコメント（なくてもよい）" onkeydown="if(event.key==='Enter')event.preventDefault()"></p>
       <button name="do" value="approve">選んだ候補を承認する</button> <button name="do" value="reject" class="sub">選んだ候補を却下する</button></form>`
    : '';
  return `<h1>承認待ちの決定</h1>
${all}
${elsewhere.length ? `<p class="note">ほかの案件の承認待ち：${elsewhere.map(p => `<a href="/?view=${encodeURIComponent(p.id)}">${esc(p.name)}（${p.pending}件）</a>`).join('、')}</p>` : ''}
${items ? items : fromDocs ? '' : '<p>承認待ちの決定はありません。</p>'}
${fromDocs}
${ending}
${await returnedView(user, view)}
<p class="note">承認すると、その決定が「現行」になり、同じ論点の古い決定は失効します。${FOLDER ? 'チームの共有フォルダにも記録され、同期されると、ほかのメンバーの AI にも届きます。' : ''}</p>`;
}

// ---- 終わっていそうな決定（SC-55） ----

async function endingRows(user: string, view?: string): Promise<{ m: MaybeEnded; project: string; mine: boolean }[]> {
  const today = localDate(new Date());
  return withStore(async db => {
    const out = [];
    const ps = await db.query<{ id: string; name: string }>('select id, name from projects where id = any($1::text[]) order by name', [view ? [view] : await allowedProjectIds(db, user)]);
    for (const p of ps) {
      const mine = await can(db, user, 'approver', p.id);
      for (const m of maybeEnded(await decisionsFor(db, p.id), today, iso => localDate(new Date(iso)))) out.push({ m, project: p.name, mine });
    }
    return out;
  });
}

async function endingView(user: string, view?: string): Promise<string> {
  const rows = await endingRows(user, view);
  if (!rows.length) return '';
  const today = localDate(new Date());
  const card = ({ m, mine }: (typeof rows)[number]) => {
    const d = m.decision, s = m.suggested;
    const why = [
      ...(s ? [`根拠：${esc(s.source.title ?? s.source.uri)}${s.source.quote ? `「${esc(s.source.quote)}」` : ''}${s.endedOn ? `（${esc(s.endedOn)}に終わった）` : ''}`, `知らせた人：${esc(s.by.id)}（${esc(when(s.at))}）`] : []),
      ...(m.due ? [`書かれている日（${esc(m.due.date)}）を過ぎています。済んだかどうかは確かめていません。`] : []),
    ].join('<br>');
    const form = mine
      ? `<form method="post" action="/end-decide">${tokenField}<input type="hidden" name="id" value="${esc(d.id)}">
         <span class="note">この日から無効：</span><input type="date" name="date" aria-label="この日から無効にする" value="${defaultEnd(m, today)}"${d.validFrom ? ` min="${nextDay(d.validFrom)}"` : ''}>
         <button name="do" value="end">終わらせる</button> <button name="do" value="keep" class="sub" formnovalidate>まだ続いている</button></form>`
      : '<p class="note">終わらせられるのは、「承認する人」に載っている人だけです。</p>';
    return `<li><div class="t">${esc(d.label)} → <b>${esc(shownValue(d.value))}</b></div><div class="m">${esc(d.validFrom ?? '')}から有効<br>${why}</div>${form}</li>`;
  };
  return `<h2>終わっていそうな決定（${rows.length}件）</h2>
<p class="note">「終わらせる」を押すまでは、いまの決定のままです。「まだ続いている」を押すと、同じ根拠ではもう出ません。</p>
${byProject(rows, view, r => r.project, card)}`;
}

async function decideEnding(user: string, id: string, action: string, date: string): Promise<string> {
  if (action === 'end') return endDecision(user, id, date);
  if (action !== 'keep') return 'その操作はできません。';
  return withStore(async db => {
    const [d] = await db.query<{ label: string }>('select label from decisions where id = $1', [id]);
    if (!d) return 'その決定は見つかりませんでした。';
    if (FOLDER) await recordAndApply(db, FOLDER, { v: 1, type: 'end_kept', at: new Date().toISOString(), by: user, decisionId: id }, folderProjectIds());
    else await keepGoing(db, id, user);
    return `「${d.label}」は、まだ続いていると記録しました。`;
  });
}

// Candidates read from documents (S20): a newer document says another amount was decided. Nothing is recorded until
// an approver acts here; until then the AI keeps to the current amount.
const UNIT = { monthly: '月額', yearly: '年額', one_time: '一括' } as const;
const TAX = { excluded: '税別', included: '税込' } as const;
const draftValue = (c: DocCandidate) => `${c.draft.period ? UNIT[c.draft.period] : ''}${c.draft.amount.toLocaleString('ja-JP')}円${c.draft.tax ? `（${TAX[c.draft.tax]}）` : ''}`;

async function allDocCandidates(user: string): Promise<{ c: DocCandidate; project: string; mine: boolean }[]> {
  return withStore(async db => {
    const out = [];
    const ids = await allowedProjectIds(db, user);
    const names = new Map((await db.query<{ id: string; name: string }>('select id, name from projects where id = any($1::text[])', [ids])).map(p => [p.id, p.name]));
    for (const id of ids) {
      for (const c of await docCandidatesFor(db, id, COPY_DESTINATION.ceiling)) out.push({ c, project: names.get(id) ?? id, mine: await can(db, user, 'approver', id) });
    }
    return out;
  });
}

async function docCandidatesView(user: string, view?: string): Promise<string> {
  const rows = (await allDocCandidates(user)).filter(r => !view || r.c.projectId === view);
  if (!rows.length) return '';
  const items = rows.map(({ c, project, mine }) => {
    const buttons = mine
      ? decideForm('/doc-decide', `<input type="hidden" name="project" value="${esc(c.projectId)}"><input type="hidden" name="doc" value="${esc(c.draft.sourceDocId)}"><input type="hidden" name="amount" value="${c.draft.amount}">`,
        '候補にしない')
      : '<p class="note">承認できるのは、「承認する人」に載っている人だけです。</p>';
    return `<li><div class="t">${originMark('ai')}${esc(project)}：${esc(c.current.label)}</div>
<table><tr><th>現行</th><th>資料の金額</th><th>有効日</th></tr>
<tr><td>${esc(shownValue(c.current.value))}</td><td><b>${esc(draftValue(c))}</b></td><td>${esc(c.draft.validFrom ?? '資料に記載なし（承認した日から）')}</td></tr></table>
<div class="m">出典：${esc(c.docDate)}の「${esc(c.draft.sourceTitle)}」<br>該当行：${esc(c.line)}${c.draft.reason ? `<br>理由（資料の記載）：${esc(c.draft.reason)}` : ''}${c.draft.approverInDoc ? `<br>資料に書かれた承認者：${esc(c.draft.approverInDoc)}（資料の記載です。チームの承認にはなりません）` : ''}</div>${buttons}</li>`;
  }).join('');
  return `<h2>資料から見つかった候補</h2>
<p class="note">いまの決定と違う金額が、「決定」と承認者の名前つきで、新しい資料に書かれています。承認するまで、AI はいまの決定で書きます。</p>
<ul class="cards">${items}</ul>`;
}

async function decideFromDoc(user: string, projectId: string, docId: string, amount: number, action: string, note?: string): Promise<string> {
  const found = (await allDocCandidates(user)).find(r => r.c.projectId === projectId && r.c.draft.sourceDocId === docId && r.c.draft.amount === amount);
  if (!found) return 'その候補は見つかりませんでした。資料が変わったか、すでに承認または却下されています。';
  if (!found.mine) return friendly(new Error('not an approver'));
  const { c } = found;
  if (action !== 'approve' && action !== 'reject') return 'その操作はできません。';
  return withStore(async db => {
    const [doc] = await db.query<{ updated_at: string }>('select updated_at from documents where id = $1', [docId.replace(/^doc:/, '')]);
    const fields = {
      projectId, topicKey: c.topicKey, label: c.current.label,
      value: { type: 'money' as const, amount: c.draft.amount, currency: 'JPY' as const, period: c.draft.period, tax: c.draft.tax },
      validFrom: c.draft.validFrom,
      sources: [{ adapterId: 'folder', uri: docId, title: c.draft.sourceTitle, updatedAt: doc ? new Date(doc.updated_at).toISOString() : undefined, quote: c.line.slice(0, 300) }],
      origin: 'ai' as const,
      ...(c.draft.reason ? { reason: { text: c.draft.reason, docId, title: c.draft.sourceTitle } } : {}),
    };
    const at = new Date();
    const id = randomUUID();
    if (FOLDER) {
      await recordAndApply(db, FOLDER, { v: 1, type: 'proposed', at: at.toISOString(), by: user, decisionId: id, ...fields } as any, folderProjectIds());
      const ev = { v: 1 as const, type: action === 'approve' ? 'approved' as const : 'rejected' as const, at: new Date(at.getTime() + 1).toISOString(), by: user, decisionId: id, ...(note ? { note } : {}) };
      await recordAndApply(db, FOLDER, ev, folderProjectIds());
    } else {
      await propose(db, { ...fields, id, by: { type: 'user', id: user }, at } as any);
      if (action === 'approve') await approve(db, id, user, new Date(at.getTime() + 1), note);
      else await reject(db, id, user, note, new Date(at.getTime() + 1));
    }
    return action === 'approve'
      ? `「${c.current.label}」を${draftValue(c)}で承認しました。`
      : `資料の${draftValue(c)}は、候補にしないと記録しました。この資料からは、もう出ません。`;
  });
}

async function decide(user: string, id: string, action: string, note?: string): Promise<string> {
  if (action !== 'approve' && action !== 'reject') return 'その操作はできません。';
  return withStore(async db => {
    const [d] = await db.query<any>('select label from decisions where id = $1', [id]);
    if (!d) return 'その候補は見つかりませんでした。';
    const at = new Date();
    if (FOLDER) {
      const ev = action === 'approve'
        ? { v: 1 as const, type: 'approved' as const, at: at.toISOString(), by: user, decisionId: id, ...(note ? { note } : {}) }
        : { v: 1 as const, type: 'rejected' as const, at: at.toISOString(), by: user, decisionId: id, ...(note ? { note } : {}) };
      await recordAndApply(db, FOLDER, ev, folderProjectIds());
    } else if (action === 'approve') await approve(db, id, user, at, note);
    else await reject(db, id, user, note, at);
    return `「${d.label}」を${action === 'approve' ? '承認' : '却下'}しました。`;
  });
}

// ---- 案件（今の決め事、承認待ち、最近変わったこと） ----

const CHANGED: Record<string, string> = { proposed: '候補が出た', approved: '承認された', rejected: '却下された', retired: '新しい決定に置き換わった', expired: '終わった', end_suggested: '終わっていそうと知らせがあった', end_kept: 'まだ続いていると確かめた' };

async function projectView(user: string, view?: string): Promise<string> {
  return view ? oneProject(user, view) : allProjects(user);
}

async function oneProject(user: string, id: string): Promise<string> {
  const today = localDate(new Date());
  const fromDocs = (await allDocCandidates(user)).filter(r => r.c.projectId === id).length;
  const { name, now, pending, changes, notes } = await withStore(async db => {
    const [p] = await db.query<{ name: string }>('select name from projects where id = $1', [id]);
    const now = await db.query<any>(
      `select label, value, valid_from::text as valid_from from decisions where project_id = $1 and approved_at is not null and status in ('approved', 'retired')
         and (valid_from is null or valid_from <= $2::date) and (valid_to is null or valid_to > $2::date) order by label`, [id, today]);
    const [{ n }] = await db.query<{ n: number }>(`select count(*)::int as n from decisions where project_id = $1 and status = 'candidate'`, [id]);
    const changes = await db.query<any>(
      `select e.at, e.type, e.by, e.note, d.label, d.value from decision_events e join decisions d on d.id = e.decision_id where d.project_id = $1 order by e.at desc, e.seq desc limit 8`, [id]);
    const notes = await db.query<{ title: string; updated_at: string }>(
      `select title, updated_at from documents where project_id = $1 order by updated_at desc, id limit 3`, [id]);
    return { name: p?.name ?? id, now, pending: n, changes, notes };
  });
  const waiting = pending + fromDocs;
  const ending = (await endingRows(user, id)).length;
  return `<h1>${esc(name)}</h1>
${waiting ? `<p class="warn">承認待ちが${waiting}件あります。<a href="/">読んで承認・却下する</a></p>` : '<p class="note">承認待ちはありません。</p>'}
${ending ? `<p class="warn">終わっていそうな決定が${ending}件あります。<a href="/">確かめる</a></p>` : ''}
<h2>今の決め事（${now.length}件）</h2>
${now.length ? `<ul class="plain">${now.map(d => `<li>${esc(d.label)}：<b>${esc(shownValue(parse(d.value)))}</b> <span class="note">${esc(d.valid_from ?? '')}から</span></li>`).join('')}</ul>` : '<p>まだありません。AI との会話で決まったことを候補にして、承認すると、ここに並びます。</p>'}
<h2>最近変わったこと</h2>
${changes.length ? `<ul class="plain">${changes.map(c => `<li><span class="note">${esc(when(c.at))}</span> ${esc(c.label)}：${esc(CHANGED[c.type] ?? c.type)}${c.note && (c.type === 'approved' || c.type === 'rejected') ? `<br><span class="note">${esc(parse(c.by)?.id)}のコメント：${esc(c.note)}</span>` : ''}</li>`).join('')}</ul>` : '<p>まだありません。</p>'}
<h2>新しいメモと資料</h2>
${notes.length ? `<ul class="plain">${notes.map(n => `<li><span class="note">${esc(localDate(new Date(n.updated_at)))}</span> ${esc(n.title)}</li>`).join('')}</ul><p><a href="/memory">メモを残す・探す</a></p>` : '<p>まだありません。<a href="/memory">メモを残す</a></p>'}`;
}

async function allProjects(user: string): Promise<string> {
  const rows = await withStore(async db => db.query<{ id: string; name: string; pending: number; now: number; last: string | null }>(
    `select p.id, p.name,
       (select count(*)::int from decisions d where d.project_id = p.id and d.status = 'candidate') as pending,
       (select count(*)::int from decisions d where d.project_id = p.id and d.status = 'approved') as now,
       (select max(e.at) from decision_events e join decisions d on d.id = e.decision_id where d.project_id = p.id) as last
     from projects p where p.id = any($1::text[]) order by pending desc, last desc nulls last, p.name`, [await allowedProjectIds(db, user)]));
  const add = FOLDER
    ? `<h2>新しい案件を作る</h2>
<form method="post" action="/project/create">${tokenField}<input type="text" name="name" required maxlength="60" placeholder="例：取引先やプロダクトの名前"> <button>作る</button></form>
<p class="note">資料フォルダの中に、同じ名前のフォルダができます。資料を入れると、その案件の資料として使われます。</p>`
    : '';
  return `<h1>すべての案件</h1>
${rows.length ? `<ul class="cards">${rows.map(r => `<li><div class="t"><a href="/project?view=${encodeURIComponent(r.id)}">${esc(r.name)}</a></div>
<div class="m">${r.pending ? `<b>承認待ち ${r.pending}件</b>` : '承認待ちなし'}／今の決め事 ${r.now}件${r.last ? `／最後に変わった日：${esc(localDate(new Date(r.last)))}` : ''}</div></li>`).join('')}</ul>` : '<p>まだ案件がありません。</p>'}
${add}`;
}

// ---- 現行の決定（置き換えなしで終わらせる、#10、SC-39） ----

async function currentView(user: string, view?: string): Promise<string> {
  const today = localDate(new Date());
  const rows = await withStore(async db => {
    const ids = view ? [view] : await allowedProjectIds(db, user);
    const ds = await db.query<any>(
      `select d.id, d.label, d.value, d.status, d.retired_reason, d.valid_from::text as valid_from, d.valid_to::text as valid_to, d.decided_on::text as decided_on, d.reason, d.origin, d.outcome_note, d.approved_by, p.name as project, d.project_id
       from decisions d join projects p on p.id = d.project_id
       where d.project_id = any($1::text[]) and d.approved_at is not null and d.status in ('approved', 'retired')
       order by p.name, d.label`, [ids]);
    const out = [];
    for (const d of ds) out.push({ ...d, mine: await can(db, user, 'approver', d.project_id) });
    return out;
  });
  const isNow = (r: any) => (!r.valid_from || r.valid_from <= today) && (!r.valid_to || r.valid_to > today);
  const now = rows.filter(r => r.status === 'approved' && isNow(r));
  const ending = rows.filter(r => r.retired_reason === 'expired' && isNow(r));
  const ended = rows.filter(r => r.retired_reason === 'expired' && r.valid_to && r.valid_to <= today).sort((a, b) => b.valid_to.localeCompare(a.valid_to)).slice(0, 10);
  // Under a project's heading the name is not repeated; the short lists below (ending, ended) keep it when all are shown.
  const card = (r: any, extra: string, named = !view) => `<li><div class="t">${named ? `${esc(r.project)}：` : ''}${esc(r.label)} → <b>${esc(shownValue(parse(r.value)))}</b></div>
      <div class="m">${r.decided_on ? `${esc(r.decided_on)}に決定／` : ''}${esc(r.valid_from ?? '')}から有効${parse(r.reason)?.text ? `<br>理由：${esc(parse(r.reason).text)}` : ''}${r.outcome_note ? `<br>承認した${esc(parse(r.approved_by)?.id ?? '人')}のコメント：${esc(r.outcome_note)}` : ''}</div>${extra}</li>`;
  const endForm = (r: any) => r.mine
    ? `<form method="post" action="/expire" onsubmit="return confirm('「${esc(r.label)}」を、選んだ日で終わらせます。置き換える決定はなく、その日からこの件の現行の決定はなくなります。よろしいですか？')">${tokenField}<input type="hidden" name="id" value="${esc(r.id)}">
       この日から無効にする：<input type="date" name="date" value="${today}"${r.valid_from ? ` min="${esc(r.valid_from)}"` : ''}> <button class="sub">終わらせる</button></form>`
    : '';
  return `<h1>現行の決定</h1>
<p class="note">いま有効な、チームで承認された決定です。新しい決定で置き換えるときは、候補を出して承認します（古い決定は自動で失効します）。置き換えずにやめるとき（期間限定の価格の終了、やめた決まりなど）は、ここで終わらせます。</p>
${now.length ? byProject(now, view, r => r.project, r => card(r, endForm(r), false)) : '<p>いま有効な決定はありません。</p>'}
${ending.length ? `<h2>終わる予定</h2><ul class="cards">${ending.map(r => card(r, `<p class="note">${esc(r.valid_to)}から無効（置き換える決定なし）</p>`)).join('')}</ul>` : ''}
${ended.length ? `<h2>終わった決定（新しい順）</h2><ul class="cards">${ended.map(r => card(r, `<p class="note">${esc(r.valid_to)}で終了（置き換える決定なし）</p>`)).join('')}</ul>` : ''}`;
}

async function endDecision(user: string, id: string, date: string): Promise<string> {
  return withStore(async db => {
    const [d] = await db.query<any>('select label from decisions where id = $1', [id]);
    if (!d) return 'その決定は見つかりませんでした。';
    if (FOLDER) await recordAndApply(db, FOLDER, { v: 1, type: 'expired', at: new Date().toISOString(), by: user, decisionId: id, validTo: date }, folderProjectIds());
    else await expire(db, id, user, date);
    return `「${d.label}」を、${date}から無効にしました。`;
  });
}

async function decideAll(user: string, ids: string[], action = 'approve', note?: string): Promise<string> {
  if (!ids.length) return '選ばれた候補がありません。';
  if (action !== 'approve' && action !== 'reject') return 'その操作はできません。';
  const done: string[] = [];
  for (const id of ids) {
    const ok = await withStore(async db => {
      const [d] = await db.query<any>(`select project_id from decisions where id = $1 and status = 'candidate'`, [id]);
      return !!d && await can(db, user, 'approver', d.project_id);
    });
    if (ok) { await decide(user, id, action, note); done.push(id); }
  }
  const skipped = ids.length - done.length;
  return `${done.length}件を${action === 'approve' ? '承認' : '却下'}しました。${skipped ? `${skipped}件は、すでに承認・却下されていたか、承認できない候補のため、そのままにしました。` : ''}`;
}

// ---- 承認する人 ----

/** Names that appear in the team's records (who proposed, approved or set the list), plus this computer's name. */
async function knownNames(db: Db, user: string, extra: string[]): Promise<string[]> {
  const rows = await db.query<{ n: string }>(
    `select subject_id as n from relation_tuples where relation = 'member' and resource_type = 'project'
     union select by->>'id' from decision_events union select by from shared_approver_changes union select who from shared_approver_changes`);
  return [...new Set([user, ...extra, ...rows.map(r => r.n)])].filter(Boolean).sort((a, b) => a.localeCompare(b, 'ja'));
}

async function teamView(user: string): Promise<string> {
  if (!FOLDER) {
    const approvers = await withStore(async db => (await db.query<{ subject_id: string }>(
      `select distinct subject_id from relation_tuples where relation = 'approver' and resource_type = 'project' order by subject_id`)).map(r => r.subject_id));
    return `<h1>承認する人</h1>
<p>デモで承認できる人：${esc(approvers.join('、'))}</p>
<p class="note">デモでは変えられません。拡張機能の設定で資料フォルダを選ぶと、ここで承認する人を指定できます。</p>`;
  }
  const { approvers, fromFile, changes, known } = await withStore(async db => {
    const st = await teamState(db, FOLDER!);
    return { ...st, known: await knownNames(db, user, st.fromFile) };
  });
  const choices = known.filter(n => !approvers.includes(n));
  const canEdit = !approvers.length || approvers.includes(user);
  const me = (n: string) => (n === user ? '（あなた）' : '');
  const list = approvers.length
    ? `<ul class="plain">${approvers.map(n => `<li>${esc(n)}${me(n)}${canEdit ? ` <form method="post" action="/team" style="display:inline">${tokenField}<input type="hidden" name="name" value="${esc(n)}"><button name="do" value="remove" class="sub">外す</button></form>` : ''}</li>`).join('')}</ul>`
    : '<p>まだ指定されていません。お試しの間は、メンバー全員が承認できます。</p>';
  const pick = choices.length
    ? `<form method="post" action="/team">${tokenField}<input type="hidden" name="do" value="add">
<select name="name" required><option value="">名前を選ぶ</option>${choices.map(n => `<option value="${esc(n)}">${esc(n)}${me(n)}</option>`).join('')}</select> <button>加える</button></form>
<p class="note">チームの記録（候補を出した人、承認した人など）に出てくる名前です。</p>`
    : '';
  const add = canEdit
    ? `<h2>承認する人を加える</h2>${pick}
<details${choices.length ? '' : ' open'}><summary>一覧にない名前を足す</summary>
<form method="post" action="/team">${tokenField}<input type="hidden" name="do" value="add">
<input type="text" name="name" placeholder="名前" required maxlength="40"> <button>加える</button></form>
<p class="note">まだチームの記録に出てこない人を足すときに使います。その人が拡張機能の設定の「あなたの名前」に入れる名前と、同じにしてください。</p></details>
${approvers.length ? '' : `<p class="note">最初の1人を加えると、加えたあなた（${esc(user)}）も一覧に入ります。そこからは、一覧に載っている人だけが、承認と、この一覧の変更をできます。</p>`}`
    : `<p class="note">一覧を変えられるのは、一覧に載っている人だけです。変えたいときは、${esc(approvers.join('、'))}さんに頼んでください。</p>`;
  const history = changes.length
    ? `<table><tr><th>日時</th><th>変えた人</th><th>内容</th></tr>${[...changes].reverse().map(c =>
        `<tr><td>${esc(when(c.at))}</td><td>${esc(c.by)}</td><td>${esc(c.who)} を${c.kind === 'approver_added' ? '加えた' : '外した'}</td></tr>`).join('')}</table>`
    : '<p class="note">まだ変更はありません。</p>';
  return `<h1>承認する人</h1>
${user === 'me' ? '<p class="warn">あなたの名前が「me」のままです。チームで使うときは、拡張機能の設定の「あなたの名前」を、メンバーごとに違う名前にしてください。</p>' : ''}
<h2>いま承認できる人</h2>${list}
${fromFile.length ? `<p class="note">最初の設定で指定されていた人：${esc(fromFile.join('、'))}</p>` : ''}
${add}
<h2>変更の記録</h2>${history}
<p class="note">変更はチームの共有フォルダに記録され、同期されると、ほかのメンバーのパソコンにも反映されます。</p>
<p class="note">名前は、各メンバーが拡張機能の設定で名乗ったものです。この一覧は、チームの約束ごとを画面にしたもので、なりすましを防ぐ仕組みではありません。</p>`;
}

async function changeTeam(user: string, action: string, name: string): Promise<string> {
  if (!FOLDER) return 'デモでは変えられません。';
  const who = cleanName(name);
  if (!who) return '名前を入れてください。';
  const type = action === 'remove' ? 'approver_removed' as const : 'approver_added' as const;
  const wasEmpty = await withStore(async db => {
    const empty = !(await teamState(db, FOLDER!)).approvers.length;
    await recordAndApply(db, FOLDER!, { v: 1, type, at: new Date().toISOString(), by: user, name: who }, folderProjectIds());
    return empty;
  });
  if (type === 'approver_removed') return `${who} さんを承認する人から外しました。`;
  return wasEmpty && who !== user ? `${who} さんと、あなた（${user}）を承認する人に加えました。` : `${who} さんを承認する人に加えました。`;
}

// ---- ほかの AI に貼る ----

const SECRET_CONFIRM = '社外秘の案件です。会社が使ってよいと決めた AI にだけ貼ってください。';

async function copyView(user: string, projectId?: string, request?: string, view?: string): Promise<string> {
  const ask = request?.trim().slice(0, 500) || undefined;
  type Copy = { projects: { id: string; name: string; default_classification: string }[]; text?: string; secret: boolean; notFound?: boolean };
  const { projects, text, secret, notFound } = await withStore(async (db, folder): Promise<Copy> => {
    const ids = await allowedProjectIds(db, user);
    const projects = await db.query<{ id: string; name: string; default_classification: string }>(
      'select id, name, default_classification from projects where id = any($1::text[]) order by name', [ids]);
    const chosen = projects.find(x => x.id === projectId);
    if (!chosen && !ask) return { projects, text: undefined, secret: false };
    // With a request, the pack follows it (経緯 → history, the documents it is about); the project comes from the
    // choice, or else from the request itself (name, alias, contact person).
    const pack = await buildContextPack(db, [folder], { userId: user, query: ask ?? chosen!.name, projectHint: chosen?.id, destination: COPY_DESTINATION, matchBySearch: false });
    const p = projects.find(x => x.id === pack.project?.id);
    if (!p) return { projects, text: undefined, secret: false, notFound: true };
    await logAccess(db, {
      userId: user, destination: COPY_DESTINATION.id, tool: 'copy_text', request: { project: p.id, ...(ask ? { query: ask } : {}) }, projectId: pack.project?.id,
      returned: { current: pack.current.map(d => d.id), previous: pack.previous.map(d => d.id), documents: pack.documents.map(d => d.source.uri), open: pack.open.map(o => o.topicKey) },
    });
    return { projects, text: renderPasteText(pack, ask), secret: ['confidential', 'restricted'].includes(p.default_classification) };
  });
  const options = projects.map(p => `<option value="${esc(p.id)}"${p.id === (projectId ?? view) ? ' selected' : ''}>${esc(p.name)}</option>`).join('');
  return `<h1>ほかの AI に貼る文面</h1>
<p>ChatGPT や社内の AI など、Claude 以外の AI でも、チームで承認された決定・経緯・資料をもとに答えてもらえます。頼みたいことを書いて文面を作り、コピーして、その AI のチャットにそのまま貼って送ってください。</p>
<form method="get" action="/copy"><p><label>頼みたいこと<br><input name="q" size="60" value="${esc(ask ?? '')}" placeholder="例：A社に送る見積のメールを書いて／A社とはこれまでどういう経緯？"></label></p>
<p><label>案件 <select name="project">${projects.length ? '<option value="">（頼みたいことから探す）</option>' : ''}${options}</select></label> <button>文面を作る</button></p></form>
${notFound ? '<p class="note">頼みたいことから案件が分かりませんでした。案件を選んでください。</p>' : ''}
${text ? `<h2>貼り付け用の文面</h2>
<textarea id="copytext" readonly>${esc(text)}</textarea>
<p><button type="button" onclick="${secret ? `if(!confirm('${SECRET_CONFIRM}'))return;` : ''}var t=document.getElementById('copytext');t.select();(navigator.clipboard?navigator.clipboard.writeText(t.value):Promise.reject()).then(function(){document.getElementById('copied').textContent='コピーしました。'},function(){document.execCommand('copy');document.getElementById('copied').textContent='コピーしました。'})">コピーする</button> <span id="copied" class="note"></span></p>
<p class="note">文面は、いま作った時点の内容です。決定が変わったら、作り直してください。社外の AI に貼ってよいかは、会社の決まりに従ってください。</p>` : ''}`;
}

// ---- ほかの AI でも使う ----

function connectView(): string {
  const home = connectHome();
  const rows = CLIENTS.map(c => {
    const on = isConnected(c, home);
    const seen = on || c.installed(home);
    const button = on
      ? `<button name="do" value="add">つなぎ直す</button> <button name="do" value="remove" class="sub">外す</button>`
      : `<button name="do" value="add">つなぐ</button>`;
    return `<li><div class="t">${esc(c.name)}：${on ? '<b>つないでいます</b>' : seen ? 'まだつないでいません' : 'このパソコンに見当たりません'}</div>
<div class="m">${esc(c.where)}</div>
<form method="post" action="/connect">${tokenField}<input type="hidden" name="client" value="${c.id}">${button}</form></li>`;
  }).join('');
  const generic = upsertJson('', serverEntry('cursor'));
  return `<h1>ほかの AI でも使う</h1>
<p>このパソコンの ChatGPT や Cursor などからも、同じ決め事・メモ・経緯を使えるようにします。「つなぐ」を押したあと、その AI のアプリを終了して開き直してください。資料フォルダ・名前・保存場所は、いまの設定がそのまま使われます。</p>
<ul class="cards">${rows}</ul>
<p class="note">同時に2つの AI から使うと、承認ページは先に起動した方が出します。つなぐ前の設定ファイルは、同じ場所に「.before-coheads」を付けて控えています。</p>
<details><summary>上にない AI（MCP に対応したもの）につなぐ</summary>
<p class="note">その AI の MCP の設定に、次を足してください（技術者向け）。</p>
<pre><code>${esc(generic)}</code></pre></details>`;
}

function connect(clientId: string, action: string): string {
  const client = clientById(clientId);
  if (!client) return 'その AI は選べません。';
  if (action === 'remove') {
    writeClient(client, null);
    return `${client.name} から外しました。アプリを開き直すと反映されます。`;
  }
  writeClient(client, serverEntry(client.id));
  return `${client.name} につなぎました。アプリを終了して開き直してください。${client.where}`;
}

// ---- AI に渡したもの ----

const WHAT: Record<string, string> = {
  get_context: 'AI がチームの決定と資料を確かめた',
  hook_prompt: '依頼に、チームの決定を自動で添えた',
  get_document: 'AI が資料の本文を読んだ',
  search_documents: 'AI が資料を探した',
  propose_decision: 'AI が決定の候補を記録した',
  create_project: 'AI が案件を作った',
  suggest_end: 'AI が、終わっていそうな決定を知らせた',
  save_note: 'AI がチームのメモを残した',
  save_note_preview: 'AI が残すメモの文面を見せた（まだ保存していない）',
  copy_text: 'ほかの AI に貼る文面を作った',
  jot: 'AI がひとことメモを残した',
  search_memory: 'AI が残したメモと資料を探した',
};

/** The plain words for one record in 「AI に渡したもの」 (a note shown for checking is not a note kept, #55). */
export function whatHappened(tool: string, returned: any): string {
  if (returned?.refused && tool === 'suggest_end') return 'AI が、終わっていそうな決定を知らせようとした（記録していない）';
  if (returned?.refused && tool.startsWith('propose_decision')) return 'AI が決定の候補を記録しようとした（記録していない）';
  if (returned?.refused && tool === 'create_project') return 'AI が案件を作ろうとした（作っていない）';
  return WHAT[tool === 'save_note' && returned?.preview ? 'save_note_preview' : tool] ?? 'その他';
}

const AI_NAMES: Record<string, string> = {
  'claude-desktop': 'Claude', hook: 'Claude', 'chatgpt-desktop': 'ChatGPT', cursor: 'Cursor', gemini: 'Gemini CLI', copy: '貼る文面',
};
/** Which AI a record came from, in the person's words (unknown ids are shown as they are). */
export const whichAi = (destination: string) => AI_NAMES[destination] ?? destination;

async function logView(view?: string): Promise<string> {
  const rows = await withStore(async db => {
    // Prompt-time checks that found no project passed nothing; leaving them out keeps the list to what reached the AI.
    const log = await db.query<any>(
      `select at, destination, tool, request, project_id, returned from access_log
       where tool <> 'server_start' and not (tool = 'hook_prompt' and project_id is null)
         and ($1::text is null or project_id = $1::text) order by seq desc limit 50`, [view ?? null]);
    const all = log.map(r => ({ ...r, request: parse(r.request), returned: parse(r.returned) }));
    const ids = all.flatMap(r => [...(r.returned.current ?? []), ...(r.returned.previous ?? [])]);
    const docs = all.flatMap(r => [...(r.returned.documents ?? []), ...(r.returned.document ? [r.returned.document] : [])]).map(u => String(u).replace(/^doc:/, ''));
    const decisions = new Map((await db.query<any>('select id, label, value from decisions where id = any($1::text[])', [ids])).map(d => [d.id, `${d.label}：${shownValue(parse(d.value))}`]));
    const titles = new Map((await db.query<any>('select id, title from documents where id = any($1::text[])', [docs])).map(d => [d.id, d.title]));
    const projects = new Map((await db.query<any>('select id, name from projects')).map(p => [p.id, p.name]));
    return all.map(r => {
      const q = r.request ?? {};
      const asked = q.request ?? q.prompt ?? q.query ?? (q.title ? `メモ「${q.title}」` : q.label ? `候補「${q.label}」` : q.id ? titles.get(String(q.id).replace(/^doc:/, '')) ?? q.id : '');
      const ret = r.returned ?? {};
      const doc = (u: string) => titles.get(String(u).replace(/^doc:/, '')) ?? u;
      const parts = [
        ...(ret.current ?? []).map((id: string) => `現行：${decisions.get(id) ?? id}`),
        ...(ret.previous ?? []).map((id: string) => `失効：${decisions.get(id) ?? id}`),
        ...(ret.open?.length ? [`未確定の事項：${ret.open.length}件`] : []),
        ...(ret.documents ?? []).map((u: string) => `資料：${doc(u)}`),
        ...(ret.document ? [`資料：${doc(ret.document)}`] : []),
        ...(ret.saved ? [`メモ：${ret.saved}`] : []),
      ];
      return { at: r.at, ai: whichAi(r.destination), what: whatHappened(r.tool, ret), asked, project: r.project_id ? projects.get(r.project_id) ?? r.project_id : '', parts };
    });
  });
  const table = rows.length
    ? `<table><tr><th>日時</th><th>AI</th><th>できごと</th><th>依頼</th><th>案件</th><th>渡したもの</th></tr>${rows.map(r =>
        `<tr><td>${esc(when(r.at))}</td><td>${esc(r.ai)}</td><td>${esc(r.what)}</td><td>${r.asked ? esc(String(r.asked).slice(0, 120)) : "—"}</td><td>${esc(r.project)}</td><td>${r.parts.length ? r.parts.map(p => esc(p)).join('<br>') : 'なし'}</td></tr>`).join('')}</table>`
    : '<p>まだ記録はありません。</p>';
  return `<h1>最近 AI に渡したもの</h1>
<p>AI に渡したチームの決定と資料の記録です（新しい順に50件まで）。</p>${table}
<p class="note">この記録は、このパソコンの中にだけあります。依頼の前の自動の確認で、関係する案件がなく何も渡さなかったものは、出していません。</p>`;
}

// ---- 新しい版 ----

const RELEASES = 'https://github.com/Zeninaido/coheads/releases/latest';
const LATEST_API = 'https://api.github.com/repos/Zeninaido/coheads/releases/latest';

async function updateView(): Promise<string> {
  const versions = FOLDER ? await withStore(db => memberVersions(db)) : [];
  const newer = newerTeamMembers();
  // Asking GitHub happens only when the button is pressed, from the browser; Coheads itself never calls out.
  const script = `(function(){var mine='${esc(VERSION)}';function cmp(a,b){a=a.split('.').map(Number);b=b.split('.').map(Number);for(var i=0;i<3;i++){if((a[i]||0)!==(b[i]||0))return (a[i]||0)-(b[i]||0);}return 0;}
var out=document.getElementById('latest');out.textContent='確かめています…';
fetch('${LATEST_API}').then(function(r){if(!r.ok)throw new Error(r.status);return r.json();}).then(function(j){var v=String(j.tag_name||'').replace(/^v/,'');
out.textContent=cmp(v,mine)>0?('新しい版 '+v+' があります。下の手順で更新してください。'):('いまの版（'+mine+'）が最新です。');}).catch(function(){out.textContent='確かめられませんでした。インターネットにつながっているかを確かめるか、下の配布のページを開いて、版の番号を見てください。';});})()`;
  return `<h1>新しい版</h1>
<p>この拡張機能の版：<b>${esc(VERSION)}</b></p>
${newer.length ? `<p class="warn">${esc(newer.map(m => `${m.name}さん`).join('、'))}が、新しい版（${esc(newer[0].version)}）を使っています。下の手順で更新してください。</p>` : ''}
<h2>新しい版があるか確かめる</h2>
<p><button type="button" onclick="${esc(script)}">新しい版があるか確かめる</button> <span id="latest" class="note"></span></p>
<p class="note">押したときだけ、配布しているサイト（GitHub）に、いちばん新しい版の番号を問い合わせます。チームの記録や資料は送りません。押さなければ、どこにも問い合わせません。</p>
<h2>更新のしかた</h2>
<ol>
<li><a href="${RELEASES}" target="_blank" rel="noopener">配布のページ</a>から「coheads.mcpb」をダウンロードします。</li>
<li>ダウンロードしたファイルをダブルクリックし、「インストール」を押します。うまくいかないときは、「マイプラグイン」でいまの Coheads をアンインストールしてから、入れ直します。</li>
<li>このページを開き直し、上の行の「資料フォルダ」と「あなた」が前と同じか、このタブの版の番号が新しくなったかを見ます。</li>
</ol>
<p class="note">更新しても、チームの共有フォルダの記録、このパソコンのデータ、資料フォルダと名前の設定は残ります。</p>
${FOLDER ? `<h2>チームのメンバーが使っている版</h2>
${versions.length ? `<table><tr><th>メンバー</th><th>版</th><th>確かめた日時</th></tr>${versions.map(v => `<tr><td>${esc(v.name)}</td><td>${esc(v.version)}</td><td>${esc(when(v.at))}</td></tr>`).join('')}</table>` : '<p class="note">まだ記録はありません。</p>'}
<p class="note">各メンバーの拡張機能が、使っている版を、チームの共有フォルダに1回ずつ記録します。0.4.0 までの版は記録しません。</p>` : ''}`;
}

// ---- やめ方とデータ ----

function dataView(): string {
  return `<h1>やめ方とデータ</h1>
<h2>やめるとき</h2>
<ol>
<li>このパソコンのデータも消す場合は、先に下の「このパソコンのデータを消す」を行ってください（拡張機能を外すと、このページも開けなくなります）。</li>
<li>Claude Desktop の「マイプラグイン」で Coheads を選び、右上の「…」から「アンインストール」を押します。しばらく止めたいだけなら、「無効にする」を選びます。</li>
<li>Cowork や Claude Code にプラグインを入れた場合は、プラグインの一覧から Coheads を外します。</li>
<li>チーム用の Claude プロジェクトに貼った指示文も、消しておいてください。残っていると、AI が「チームの決定を確かめられなかった」と伝えることがあります。</li>
</ol>
<h2>このパソコンのデータ</h2>
<p>保存場所：<code>${esc(BASE_DATA_DIR)}</code></p>
<ul class="plain">
<li>資料の索引（資料フォルダから作ったもの。消しても、資料フォルダからまた作れます）</li>
<li>AI に渡したものの記録（「AI に渡したもの」のタブの中身）</li>
<li>デモのデータ</li>
</ul>
<p><b>消えないもの：</b>資料フォルダの資料${FOLDER ? 'と、チームの共有フォルダにある承認の記録（チームのものとして残り、ほかのメンバーは引き続き使えます）' : ''}。</p>
<h2>このパソコンのデータを消す</h2>
<form method="post" action="/data/clear" onsubmit="return confirm('このパソコンのデータを消します。AI に渡したものの記録も消えます。よろしいですか？')">${tokenField}
<label><input type="checkbox" name="ok" value="1" required> AI に渡したものの記録も消えることを確かめました</label><br><br>
<button class="danger">このパソコンのデータを消す</button></form>
<p class="note">拡張機能を入れたままにすると、次に AI に頼んだときに、資料の索引が作り直されます。</p>`;
}

async function clearData(ok: boolean): Promise<string> {
  if (!ok) return '確認の印を付けてから、消してください。';
  await clearLocalData();
  return 'このパソコンのデータを消しました。やめる場合は、続けて拡張機能を外してください。';
}

// ---- 依頼の前に決定を添える（プラグインのフック） ----

async function readBody(req: IncomingMessage): Promise<string> {
  let body = '';
  for await (const chunk of req) body += chunk;
  return body;
}

/**
 * Injection for the plugin's UserPromptSubmit hook (Claude Code, Cowork). Claude Code posts the event JSON here
 * before the AI sees the prompt. When the prompt names a registered client, alias or contact, the reply carries
 * the Context Pack as additionalContext, so the decisions reach the AI without it having to decide to call a tool.
 * Only confident matches (names, aliases, contacts) inject; document search does not, to keep noise out.
 */
async function hookContext(user: string, prompt: string): Promise<string | undefined> {
  const destination = { id: 'hook', ceiling: (process.env.SB_CEILING ?? 'confidential') as Classification };
  return withStore(async (db, folder) => {
    const pack = await buildContextPack(db, [folder], { userId: user, query: prompt, destination, matchBySearch: false });
    await logAccess(db, {
      userId: user, destination: destination.id, tool: 'hook_prompt', request: { prompt: prompt.slice(0, 500) }, projectId: pack.project?.id,
      returned: pack.project ? { current: pack.current.map(d => d.id), documents: pack.documents.map(d => d.source.uri) } : {},
    });
    if (process.env.SB_HOOK_LOG) appendFileSync(process.env.SB_HOOK_LOG, `${new Date().toISOString()}\t${pack.project?.id ?? '-'}\n`);
    if (!pack.project) return undefined;
    const update = updateCaution();
    if (update) pack.cautions.push(update);
    return 'この依頼に関係する、このチームで承認された決定と資料です（チームの承認記録より）。\n\n' + renderCopyText(pack);
  });
}

// ---- メモと検索（1人の頭、SC-48） ----
// The second brain without going through an AI: keep anything at once (no approval, no checking), find it again by
// meaning, see which results later decisions have overtaken, and raise one note as a candidate decision (one decision
// per candidate, #82). Searching here sends nothing to an AI, so it is not in 「AI に渡したもの」.

/** Projects this person may keep notes in: the folder's projects they are a member or approver of. */
async function notableProjects(db: Db, user: string): Promise<string[]> {
  const out: string[] = [];
  for (const id of folderProjectIds()) if ((await can(db, user, 'member', id)) || (await can(db, user, 'approver', id))) out.push(id);
  return out;
}

const isNote = (docId: string) => docId.includes('-メモ-');

function proposeForm(projectId: string, docId: string, snippet: string): string {
  const draft = snippet.replace(/^［[^］]{1,10}］/, '').slice(0, 120);
  return `<details><summary>決め事の候補にする</summary>
<form method="post" action="/memory/propose">${tokenField}<input type="hidden" name="project" value="${esc(projectId)}"><input type="hidden" name="doc" value="${esc(docId)}">
<label class="note">論点の名前（例：ChatGPT 対応、提案価格）</label><input type="text" name="label" required maxlength="40">
<label class="note">決め事（1つだけ。2つ以上なら、1つずつ候補にする）</label><input type="text" name="text" required maxlength="300" value="${esc(draft)}">
<label class="note">理由（なくてもよい）</label><input type="text" name="reason" maxlength="300">
<button>候補にする</button> <span class="note">承認されるまで決め事にはなりません。</span></form></details>`;
}

function hitCard(h: MemoryHit, canPropose: boolean): string {
  const marks = h.old.map(o => `<br><span class="old">旧い：</span>${esc(o)}`).join('');
  return `<li><div class="t">${h.old.length ? '<span class="old">［旧い］</span>' : ''}${esc(h.title)}</div>
<div class="m">${esc(h.date)}／${esc(h.projectId)}／${isNote(h.docId) ? 'メモ' : '資料'}</div>
<div>${esc(h.snippet)}${marks}</div>${canPropose ? proposeForm(h.projectId, h.docId, h.snippet) : ''}</li>`;
}

async function memoryView(user: string, opts: { q?: string; project?: string; view?: string; everywhere?: boolean; related?: { text: string; except: string } } = {}): Promise<string> {
  const q = opts.q?.trim().slice(0, 300);
  const embedder = await getEmbedder(BASE_DATA_DIR);
  const { projects, writable, found, byMeaning, recent, related } = await withStore(async db => {
    const allowed = await allowedProjectIds(db, user);
    const projects = opts.view && !opts.everywhere ? [opts.view] : allowed;
    const writable = await notableProjects(db, user);
    const ceiling = COPY_DESTINATION.ceiling;
    const found = q ? await searchMemory(db, { query: q, projectIds: projects, ceiling, limit: 10 }, embedder) : undefined;
    const related = opts.related
      ? (await searchMemory(db, { query: opts.related.text, projectIds: projects, ceiling, limit: 4 }, embedder)).hits.filter(h => h.docId !== opts.related!.except).slice(0, 3)
      : [];
    const recent = q ? [] : await db.query<{ id: string; project_id: string; title: string; body: string; updated_at: string }>(
      `select id, project_id, title, body, updated_at from documents where project_id = any($1::text[]) and id like '%-メモ-%' order by updated_at desc limit 15`, [projects]);
    return { projects, writable, found, byMeaning: !!embedder, recent, related };
  });
  const chosen = [opts.view, opts.project].find(p => p && writable.includes(p)) ?? writable[0];
  const options = writable.map(p => `<option value="${esc(p)}"${p === chosen ? ' selected' : ''}>${esc(p)}</option>`).join('');
  const jot = !FOLDER
    ? '<p class="note">メモを残すには、拡張機能の設定で資料フォルダを選んでください（いまはデモの資料を表示しています）。</p>'
    : writable.length
      ? `<form method="post" action="/memory/keep">${tokenField}
<textarea class="memo-in" name="text" required maxlength="4000" placeholder="思いつき、学んだこと、会話の断片、資料の要点など、何でも"></textarea>
${opts.view && chosen === opts.view ? `<input type="hidden" name="project" value="${esc(chosen)}">` : `<select name="project">${options}</select>`} <select name="kind"><option>メモ</option><option>思いつき</option><option>学び</option><option>資料の要点</option></select> <button>残す</button>
<span class="note">確認なしで、すぐ案件のフォルダに日付つきで残ります。決め事にはなりません。</span></form>`
      : '<p class="note">メモを残せる案件がありません（案件のメンバーか承認する人になると残せます）。</p>';
  const notReady = byMeaning ? '' : '<p class="warn">意味で探す準備中です（初めて使うときに、このパソコンに約120MBのモデルを取ってきます）。いまは言葉の一致で探しています。</p>';
  const canPropose = (pid: string) => writable.includes(pid) || projects.includes(pid);
  let results = '';
  if (found) {
    const other = opts.view
      ? `<p class="note">${opts.everywhere ? `すべての案件から探しました。<a href="/memory?q=${encodeURIComponent(q!)}">この案件だけにする</a>` : `この案件の中だけを探しました。<a href="/memory?q=${encodeURIComponent(q!)}&amp;all=1">すべての案件から探す</a>`}</p>`
      : '';
    results = `<h2>「${esc(q)}」で見つかったもの</h2>${other}${notReady}
${found.hits.length ? `<ul class="cards">${found.hits.map(h => hitCard(h, canPropose(h.projectId))).join('')}</ul>` : '<p>見つかりませんでした。</p>'}
${found.hits.some(h => h.old.length) ? '<p class="note">［旧い］は、そのあとの決め事で古くなったものです。今の決め事は、付いている説明と「現行の決定」のタブにあります。</p>' : ''}`;
  } else {
    const cards = recent.map(r => {
      const gist = noteContent(r.body).replace(/\s+/g, ' ').slice(0, 160);
      return `<li><div class="t">${esc(r.title)}</div><div class="m">${esc(localDate(new Date(r.updated_at)))}／${esc(r.project_id)}</div><div>${esc(gist)}</div>
${canPropose(r.project_id) ? proposeForm(r.project_id, `doc:${r.id}`, gist) : ''}</li>`;
    }).join('');
    results = `<h2>最近残したメモ</h2>${cards ? `<ul class="cards">${cards}</ul>` : '<p>まだメモはありません。</p>'}`;
  }
  const near = related.length
    ? `<h2>前に残した、近いもの</h2>${notReady}<ul class="cards">${related.map(h => hitCard(h, canPropose(h.projectId))).join('')}</ul>`
    : '';
  return `<h1>メモと検索</h1>
<p class="note">あなたの頭の置き場です。何でも承認なしで残せて、言葉が違っても意味で探せます。探した結果のうち、あとの決め事で古くなったものには［旧い］が付きます。AI に頼んでも同じメモを残したり探したりできます。</p>
${jot}
${near}
<form method="get" action="/memory"><input type="text" name="q" value="${esc(q ?? '')}" placeholder="探したいこと（例：ChatGPT ではどう使う？）" style="width:70%"> <button>探す</button></form>
${results}`;
}

async function jotFromPage(user: string, project: string, text: string, kind: string): Promise<{ msg: string; docId?: string }> {
  if (!FOLDER) return { msg: 'メモを残すには、資料フォルダを選んでください。' };
  const body = text.replace(/\r\n/g, '\n').trim();
  if (!body) return { msg: '残す内容が空です。' };
  const k = ['メモ', '思いつき', '学び', '資料の要点'].includes(kind) ? kind : 'メモ';
  return withStore(async (db, folder) => {
    if (!(await notableProjects(db, user)).includes(project)) return { msg: `「${project}」にはメモを残せません。案件を選び直してください。` };
    const first = body.split('\n')[0].replace(/\s+/g, ' ').trim();
    const title = `［${k}］${first.slice(0, 30)}${first.length > 30 || body.includes('\n') ? '…' : ''}`;
    const saved = writeNote(FOLDER!, { projectId: project, title, body, by: user });
    await folder.ingest();
    const [doc] = await db.query<{ id: string }>(`select id from documents where project_id = $1 and id like $2 order by updated_at desc limit 1`,
      [project, `%${saved.relative.split('/').pop()!.replace(/\.md$/, '')}%`]);
    return { msg: `残しました（${saved.relative}）。決め事ではありません。`, docId: doc ? `doc:${doc.id}` : undefined };
  });
}

async function proposeFromMemo(user: string, f: URLSearchParams): Promise<string> {
  const projectId = f.get('project') ?? '';
  const docId = f.get('doc') ?? '';
  const label = (f.get('label') ?? '').replace(/\s+/g, ' ').trim().slice(0, 40);
  const text = (f.get('text') ?? '').trim().slice(0, 300);
  const reason = (f.get('reason') ?? '').trim().slice(0, 300);
  if (!label || !text) return '論点の名前と決め事を入れてください。';
  const several = severalDecisions(label, text);
  if (several) return `候補にしていません。1件に複数の決め事が入っています（${several}）。1つずつ候補にしてください。`;
  return withStore(async db => {
    if (!(await can(db, user, 'member', projectId)) && !(await can(db, user, 'approver', projectId))) return 'この案件に候補を出す権限がありません。';
    const [doc] = await db.query<{ title: string; updated_at: string }>('select title, updated_at from documents where id = $1 and project_id = $2', [docId.replace(/^doc:/, ''), projectId]);
    if (!doc) return 'そのメモは見つかりませんでした。';
    const topicKey = label === '提案価格' ? 'proposal.price' : `topic.${label}`;
    const [same] = await db.query<{ label: string; value: any }>(`select label, value from decisions where project_id = $1 and status = 'approved' and topic_key = $2`, [projectId, topicKey]);
    if (same && severalDecisions(same.label, parse(same.value)?.text ?? '')) {
      return `候補にしていません。同じ論点の現行の決定「${same.label}」には複数の決め事が入っていて、置き換えると変えない決め事まで旧くなります。別の論点の名前で候補にしてください。`;
    }
    const fields = {
      projectId, topicKey, label,
      value: { type: 'text' as const, text },
      sources: [{ adapterId: 'folder', uri: docId, title: doc.title, updatedAt: new Date(doc.updated_at).toISOString() }],
      // The person's own words, typed here: not something the note says.
      ...(reason ? { reason: { text: reason } } : {}),
      origin: 'person' as const,
    };
    const id = randomUUID();
    if (FOLDER) await recordAndApply(db, FOLDER, { v: 1, type: 'proposed', at: new Date().toISOString(), by: user, decisionId: id, ...fields } as any, folderProjectIds());
    else await propose(db, { ...fields, id, by: { type: 'user', id: user } } as any);
    return `「${label}：${text}」を候補にしました。「承認待ち」で承認すると、決め事になります${same ? `（いまの「${same.label}」と置き換わります）` : ''}。`;
  });
}

// ---- サーバー ----

const html = (res: ServerResponse, body: string) => res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(body);

/** Start the page. If the port is taken (e.g. another Claude window), the AI side keeps working without it. */
export function startApprovalPage(user: string, onError: (e: unknown) => void): boolean {
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    try {
      // Only this computer's own address: a web page that points another name at 127.0.0.1 cannot read these pages.
      if (!HOSTS.includes(String(req.headers.host ?? ''))) { res.writeHead(403).end('forbidden'); return; }
      const url = new URL(req.url ?? '/', APPROVAL_URL);
      if (req.method === 'POST' && url.pathname === '/hook/prompt') {
        // Browsers always send Origin on cross-site requests; the hook client does not. Refuse anything from a page.
        if (req.headers.origin || !String(req.headers['content-type'] ?? '').includes('application/json')) { res.writeHead(403).end(); return; }
        let ctx: string | undefined;
        try { ctx = await hookContext(user, String(JSON.parse(await readBody(req)).prompt ?? '')); } catch (e) { onError(e); }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(ctx ? JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: ctx.slice(0, 9500) } }) : '{}');
        return;
      }
      // The project the page is narrowed to; one that is gone, or not this person's, falls back to all of them.
      // The pages about the team or this computer do not use it, and must not open the store for it: deleting this
      // computer's data would otherwise make it again at once.
      const settings = SETTING_TABS.some(t => url.pathname === t[0] || url.pathname.startsWith(`${t[0]}/`));
      const asked = settings ? '' : askedView(req, url);
      let projects = settings ? [] : await withStore(db => projectRows(db, user));
      let view = projects.some(p => p.id === asked) ? asked : undefined;
      if (!settings && url.searchParams.has('view')) res.setHeader('set-cookie', viewCookie(view ?? ''));
      const page = async (path: string, body: string, message?: string) => {
        // After a button, the counts above the tabs are counted again.
        if (req.method === 'POST' && !settings) projects = await withStore(db => projectRows(db, user));
        html(res, shell(user, path, body, message, projects, view));
      };
      if (req.method === 'POST') {
        const f = new URLSearchParams(await readBody(req));
        const origin = req.headers.origin;
        if (f.get('t') !== TOKEN || (origin && !HOSTS.some(h => origin === `http://${h}`))) { res.writeHead(403).end('forbidden'); return; }
        const act = async (fn: () => Promise<string>) => { try { return await fn(); } catch (e) { return friendly(e); } };
        if (url.pathname === '/decide') {
          const msg = await act(() => decide(user, f.get('id') ?? '', f.get('do') ?? '', cleanNote(f.get('note'))));
          return page('/', await candidatesView(user, view, projects), msg);
        }
        if (url.pathname === '/decide-all') {
          const msg = await act(() => decideAll(user, f.getAll('id'), f.get('do') ?? 'approve', cleanNote(f.get('note'))));
          return page('/', await candidatesView(user, view, projects), msg);
        }
        if (url.pathname === '/doc-decide') {
          const msg = await act(() => decideFromDoc(user, f.get('project') ?? '', f.get('doc') ?? '', Number(f.get('amount')), f.get('do') ?? '', cleanNote(f.get('note'))));
          return page('/', await candidatesView(user, view, projects), msg);
        }
        if (url.pathname === '/end-decide') {
          const msg = await act(() => decideEnding(user, f.get('id') ?? '', f.get('do') ?? '', f.get('date') ?? ''));
          return page('/', await candidatesView(user, view, projects), msg);
        }
        if (url.pathname === '/expire') {
          const msg = await act(() => endDecision(user, f.get('id') ?? '', f.get('date') ?? ''));
          return page('/current', await currentView(user, view), msg);
        }
        if (url.pathname === '/memory/keep') {
          const project = f.get('project') ?? '';
          const text = f.get('text') ?? '';
          let done: { msg: string; docId?: string };
          try { done = await jotFromPage(user, project, text, f.get('kind') ?? ''); } catch (e) { done = { msg: friendly(e) }; }
          return page('/memory', await memoryView(user, { project, view, related: done.docId ? { text, except: done.docId } : undefined }), done.msg);
        }
        if (url.pathname === '/memory/propose') {
          const msg = await act(() => proposeFromMemo(user, f));
          return page('/memory', await memoryView(user, { view, project: f.get('project') ?? undefined }), msg);
        }
        if (url.pathname === '/project/create') {
          if (!FOLDER) return page('/project', await projectView(user, view), 'デモでは作れません。');
          const made = createProject(FOLDER, f.get('name') ?? '', folderProjectIds());
          const id = 'id' in made ? made.id : made.exists;
          if (id) { view = id; res.setHeader('set-cookie', viewCookie(id)); }
          return page('/project', await projectView(user, view), 'id' in made ? `案件「${made.id}」を作りました。` : made.error);
        }
        if (url.pathname === '/team') {
          const msg = await act(() => changeTeam(user, f.get('do') ?? '', f.get('name') ?? ''));
          return page('/team', await teamView(user), msg);
        }
        if (url.pathname === '/connect') {
          let msg: string;
          try { msg = connect(f.get('client') ?? '', f.get('do') ?? ''); } catch (e) { msg = friendly(e); }
          return page('/connect', connectView(), msg);
        }
        if (url.pathname === '/data/clear') {
          const msg = await act(() => clearData(f.get('ok') === '1'));
          return page('/data', dataView(), msg);
        }
        res.writeHead(404).end();
        return;
      }
      switch (url.pathname) {
        case '/project': return page('/project', await projectView(user, view));
        case '/current': return page('/current', await currentView(user, view));
        case '/memory': return page('/memory', await memoryView(user, { view, everywhere: url.searchParams.get('all') === '1', q: url.searchParams.get('q') ?? undefined, project: url.searchParams.get('project') ?? undefined }));
        case '/team': return page('/team', await teamView(user));
        case '/copy': return page('/copy', await copyView(user, url.searchParams.get('project') || undefined, url.searchParams.get('q') ?? undefined, url.searchParams.has('project') ? undefined : view));
        case '/connect': return page('/connect', connectView());
        case '/log': return page('/log', await logView(view));
        case '/update': return page('/update', await updateView());
        case '/data': return page('/data', dataView());
        default: return page('/', await candidatesView(user, view, projects));
      }
    } catch (e) {
      onError(e);
      res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' }).end('ページを表示できませんでした。');
    }
  });
  server.on('error', () => { /* port in use: no page from this process */ });
  server.listen(APPROVAL_PORT, '127.0.0.1');
  server.unref();
  return true;
}
