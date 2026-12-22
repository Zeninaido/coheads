// The 「メモと検索」 tab (SC-48): keep anything without an AI, find it again, see what later decisions overtook, and raise
// one note as a candidate (one decision per candidate). The page runs in a child process on a free port.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const P = 'Coheads開発';
const root = mkdtempSync(join(tmpdir(), 'coheads-mempage-folder-'));
const data = join(mkdtempSync(join(tmpdir(), 'coheads-mempage-data-')), '.coheads');
const port = 24900 + Math.floor(Math.random() * 500); // below the range outgoing connections take (32768-), which would make the page fail to open
const base = `http://127.0.0.1:${port}`;
let child: ChildProcess;
let token = '';

const get = async (path: string) => (await fetch(base + path)).text();
const post = async (path: string, form: Record<string, string>) =>
  (await fetch(base + path, { method: 'POST', body: new URLSearchParams({ t: token, ...form }) })).text();
const events = (type: string) => readdirSync(join(root, '.coheads', 'events')).filter(n => n.endsWith('.json'))
  .map(n => JSON.parse(readFileSync(join(root, '.coheads', 'events', n), 'utf8'))).filter(e => e.type === type);
const visible = (html: string) => html.replace(/<title>.*?<\/title>/s, '').replace(/<style>.*?<\/style>/s, '')
  .replace(/\?view=[^"]*/g, ''); // the project's own name, in a link

beforeAll(async () => {
  mkdirSync(join(root, P));
  writeFileSync(join(root, P, '2026-11-20-メモ-散歩.md'), '---\ntitle: ［思いつき］散歩で\ndate: 2026-11-20\n---\n# ［思いつき］散歩で\n\n承認ページの画面の色を緑にしたい。\n');
  const env: Record<string, string> = { ...process.env as Record<string, string>, SB_FOLDER: root, SB_DATA_DIR: data, SB_USER: 'Hiroto', SB_APPROVAL_PORT: String(port), SB_EMBED: 'off' };
  delete env.SB_DATABASE_URL; delete env.SB_ENGINE;
  child = spawn(process.execPath, ['run', join(import.meta.dir, 'fixtures', 'approval-server.ts')], { env, stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise<void>(r => child.stdout!.once('data', () => r()));
  for (let i = 0; i < 50; i++) { try { await get('/'); break; } catch { await Bun.sleep(100); } }
  token = /name="t" value="([0-9a-f]+)"/.exec(await get('/memory'))![1];
}, 30000);
afterAll(() => { child?.kill(); });

describe('メモと検索', () => {
  test('the tab lists recent notes and names no product or tool', async () => {
    const html = await get('/memory');
    expect(html).toContain('<a href="/memory" class="on">メモと検索</a>');
    expect(html).toContain('［思いつき］散歩で');
    expect(visible(html)).not.toMatch(/Coheads(?!開発)|台帳|jot|search_memory|propose_decision/);
  }, 30000);

  test('anything is kept at once, several lines too, and near notes kept before are shown', async () => {
    const html = await post('/memory/keep', { project: P, kind: '学び', text: '承認ページの画面の色は青のままにする\n緑は目が疲れると言われた' });
    expect(html).toContain('残しました');
    const file = readdirSync(join(root, P)).find(n => n.includes('学び-承認ページの画面の色'))!;
    expect(file).toBeTruthy();
    const body = readFileSync(join(root, P, file), 'utf8');
    expect(body).toContain('緑は目が疲れると言われた'); // the second line is kept, not cut
    expect(html).toContain('前に残した、近いもの');
    expect(html).toContain('［思いつき］散歩で');
  }, 30000);

  test('an empty note or a project that is not in the folder is refused, and nothing is written', async () => {
    const before = readdirSync(join(root, P)).length;
    expect(await post('/memory/keep', { project: P, text: '   ' })).toContain('残す内容が空です');
    expect(await post('/memory/keep', { project: 'X社', text: 'なにか' })).toContain('メモを残せません');
    expect(readdirSync(join(root, P)).length).toBe(before);
  }, 30000);

  test('search finds by words when the model is not here, and says so', async () => {
    const html = await get('/memory?q=' + encodeURIComponent('画面の色'));
    expect(html).toContain('意味で探す準備中');
    expect(html).toContain('［思いつき］散歩で');
  }, 30000);

  test('a note becomes one candidate; a bundle is refused', async () => {
    const doc = /name="doc" value="([^"]+散歩[^"]*)"/.exec(await get('/memory'))![1];
    const bundle = await post('/memory/propose', { project: P, doc, label: '画面', text: '色は青とし、文字は大きくする' });
    expect(bundle).toContain('候補にしていません');
    expect(existsSync(join(root, '.coheads', 'events')) ? events('proposed') : []).toHaveLength(0);

    expect(await post('/memory/propose', { project: P, doc, label: '画面の色', text: '承認ページの画面の色は青のまま' })).toContain('理由を一言入れてください');
    const ok = await post('/memory/propose', { project: P, doc, label: '画面の色', text: '承認ページの画面の色は青のまま', reason: '緑は目が疲れる' });
    expect(ok).toContain('候補にしました');
    const [ev] = events('proposed');
    expect(ev.label).toBe('画面の色');
    expect(ev.value).toEqual({ type: 'text', text: '承認ページの画面の色は青のまま' });
    expect(ev.sources[0].uri).toBe(doc);
    expect(ev.reason).toEqual({ text: '緑は目が疲れる' }); // the person's own words, not the note's
    expect(ev.origin).toBe('person');
    expect(await get('/')).toContain('画面の色');
  }, 30000);

  test('a post without the page token is refused', async () => {
    const r = await fetch(base + '/memory/keep', { method: 'POST', body: new URLSearchParams({ t: 'wrong', project: P, text: 'x' }) });
    expect(r.status).toBe(403);
  });
});
