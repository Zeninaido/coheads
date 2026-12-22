// Looking at one project at a time (SC-52): the approval page narrowed to a project, making one there, and the search
// that keeps other projects' results apart.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { renderMemory, type MemoryHit } from '../src/memory';
import { writeEvent } from '../src/sharedLedger';

const root = mkdtempSync(join(tmpdir(), 'coheads-view-'));
const data = join(mkdtempSync(join(tmpdir(), 'coheads-view-data-')), '.coheads');
const port = 24400 + Math.floor(Math.random() * 400); // below the range outgoing connections take (32768-), which would make the page fail to open
const base = `http://127.0.0.1:${port}`;
let child: ChildProcess;
let token = '';
const A = '架空プロダクト', B = '連載・記事';
const v = (id: string) => `view=${encodeURIComponent(id)}`;
const get = async (path: string, cookie = '') => (await fetch(base + path, { headers: { cookie } })).text();
const main = (html: string) => html.slice(html.indexOf('<h1>')); // below the switcher and the tabs

beforeAll(async () => {
  for (const [i, p] of [A, B].entries()) {
    mkdirSync(join(root, p));
    writeFileSync(join(root, p, '2026-12-01-メモ-名前.md'), `---\ntitle: 名前の案（${p}）\ndate: 2026-12-01\n---\n名前の案を考えた。\n`);
    const put = (id: string, label: string, text: string, at: string) => writeEvent(root, { v: 1, type: 'proposed', at, by: 'Hiroto', decisionId: id, projectId: p, topicKey: `topic.${label}`, label, value: { type: 'text', text }, sources: [] });
    put(`now${i}`, `決定${i}`, `現行の中身${i}`, '2026-12-01T00:00:00.000Z');
    writeEvent(root, { v: 1, type: 'approved', at: '2026-12-01T00:00:01.000Z', by: 'Hiroto', decisionId: `now${i}` });
    put(`wait${i}`, `候補${i}`, `候補の中身${i}`, '2026-12-02T00:00:00.000Z');
  }
  const env: Record<string, string> = { ...process.env as Record<string, string>, SB_FOLDER: root, SB_DATA_DIR: data, SB_USER: 'Hiroto', SB_APPROVAL_PORT: String(port), SB_EMBED: 'off' };
  delete env.SB_DATABASE_URL; delete env.SB_ENGINE;
  child = spawn(process.execPath, ['run', join(import.meta.dir, 'fixtures', 'approval-server.ts')], { env, stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise<void>(r => child.stdout!.once('data', () => r()));
  for (let i = 0; i < 50; i++) { try { await get('/data'); break; } catch { await Bun.sleep(100); } }
  token = /name="t" value="([0-9a-f]+)"/.exec(await get('/data'))![1];
}, 30000);
afterAll(() => { child?.kill(); });

describe('案件ごとに見る', () => {
  test('案件を選ぶと、どのタブもその案件だけになり、選んだ案件を覚えている', async () => {
    const r = await fetch(`${base}/?${v(A)}`);
    const cookie = r.headers.get('set-cookie')!.split(';')[0];
    const html = main(await r.text());
    expect(html).toContain('候補の中身0');
    expect(html).not.toContain('候補の中身1');
    expect(html).toContain(`${B}（1件）`); // the other project's waiting ones are pointed to, not shown
    const current = main(await get('/current', cookie));
    expect(current).toContain('現行の中身0');
    expect(current).not.toContain('現行の中身1');
    const found = main(await get('/memory?q=' + encodeURIComponent('名前の案'), cookie));
    expect(found).toContain(`名前の案（${A}）`);
    expect(found).not.toContain(`名前の案（${B}）`);
    expect(main(await get('/memory?all=1&q=' + encodeURIComponent('名前の案'), cookie))).toContain(`名前の案（${B}）`);
  }, 30000);

  test('「すべての案件」では、案件ごとの見出しで分けて全部を出す', async () => {
    const html = main(await get('/?view=', `project_view=${encodeURIComponent(A)}`));
    expect(html).toContain(`<h2>${A}（1件）</h2>`);
    expect(html).toContain(`<h2>${B}（1件）</h2>`);
    // A project that is gone falls back to all of them.
    expect(main(await get(`/?${v('なくなった案件')}`))).toContain('候補の中身1');
  }, 30000);

  test('案件のページに、今の決め事・承認待ち・最近変わったことが出る', async () => {
    const html = main(await get(`/project?${v(A)}`));
    expect(html).toContain('承認待ちが1件あります');
    expect(html).toContain('決定0：<b>現行の中身0</b>');
    expect(html).toContain('決定0：承認された');
    expect(html).not.toContain('決定1');
  }, 30000);

  test('ページから案件を作ると、その案件が開く。作れない名前は理由を出す', async () => {
    const make = (name: string, t = token) => fetch(`${base}/project/create`, { method: 'POST', body: new URLSearchParams({ t, name }) });
    const r = await make('新しい取引先');
    expect(r.headers.get('set-cookie')).toContain(encodeURIComponent('新しい取引先'));
    expect(await r.text()).toContain('案件「新しい取引先」を作りました。');
    expect(existsSync(join(root, '新しい取引先'))).toBe(true);
    expect(await (await make('../外')).text()).toContain('使えません');
    expect((await make('だめ', 'wrong')).status).toBe(403);
    expect(existsSync(join(root, 'だめ'))).toBe(false);
  }, 30000);

  test('このパソコンのデータを消したあと、案件の一覧のために作り直さない', async () => {
    await fetch(`${base}/data/clear`, { method: 'POST', headers: { cookie: `project_view=${encodeURIComponent(A)}` }, body: new URLSearchParams({ t: token, ok: '1' }) });
    expect(existsSync(data)).toBe(false);
  }, 30000);
});

test('案件の指定なしで探した結果は、案件ごとに分けて AI に渡す', () => {
  const hit = (projectId: string, title: string): MemoryHit => ({ docId: `doc:${title}`, projectId, title, date: '2026-12-01', snippet: 'x', old: [], current: [] });
  const text = renderMemory({ hits: [hit(A, 'い'), hit(B, 'ろ'), hit(A, 'は')], byMeaning: true, across: true });
  expect(text).toContain('別の案件の参考として案件名を添えて');
  expect(text.match(/■ 案件：.*/g)).toEqual([`■ 案件：${A}`, `■ 案件：${B}`]);
  expect(text.indexOf('- は')).toBeLessThan(text.indexOf(`■ 案件：${B}`));
  expect(renderMemory({ hits: [hit(A, 'い')], byMeaning: true })).not.toContain('■ 案件');
});
