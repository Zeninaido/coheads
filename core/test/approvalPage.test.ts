// The approval page as people use it: tabs, setting who may approve, copy text for other AIs,
// what reached the AI, and deleting this computer's data. The page runs in a child process on a free port.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawn, type ChildProcess } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'coheads-page-folder-'));
const data = join(mkdtempSync(join(tmpdir(), 'coheads-page-data-')), '.coheads');
const home = mkdtempSync(join(tmpdir(), 'coheads-page-home-'));
const port = 23400 + Math.floor(Math.random() * 500); // below the range outgoing connections take (32768-), which would make the page fail to open
const base = `http://127.0.0.1:${port}`;
let child: ChildProcess;
let token = '';

const get = async (path: string) => (await fetch(base + path)).text();
const post = async (path: string, form: Record<string, string>, t = token) =>
  fetch(base + path, { method: 'POST', body: new URLSearchParams({ t, ...form }) });
// Records in the shared folder other than "which version I run" (written once when Coheads first opens the folder).
const changes = () => existsSync(join(root, '.coheads', 'events'))
  ? readdirSync(join(root, '.coheads', 'events')).filter(n => n.endsWith('.json'))
      .filter(n => JSON.parse(readFileSync(join(root, '.coheads', 'events', n), 'utf8')).type !== 'version_used')
  : [];
const visible = (html: string) => html.replace(/<title>.*?<\/title>/s, '').replace(/<style>.*?<\/style>/s, '').replace(/<code>.*?<\/code>/gs, '')
  // Named only where people look for it themselves: the extension list and the plugin list.
  .replace('「マイプラグイン」で Coheads を選び', '').replace('プラグインの一覧から Coheads を外します', '').replace('いまの Coheads をアンインストール', '');

beforeAll(async () => {
  mkdirSync(join(root, 'A社'));
  cpSync(join(import.meta.dir, '..', '..', 'corpus', 'a-sha', '2026-10-28-a-proposal-v1.md'), join(root, 'A社', '提案書v1.md'));
  const env: Record<string, string> = { ...process.env as Record<string, string>, SB_FOLDER: root, SB_DATA_DIR: data, SB_USER: '鈴木', SB_APPROVAL_PORT: String(port), SB_CONNECT_HOME: home };
  delete env.SB_DATABASE_URL; delete env.SB_ENGINE; // the page always uses this computer's own store
  child = spawn(process.execPath, ['run', join(import.meta.dir, 'fixtures', 'approval-server.ts')], { env, stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise<void>(r => child.stdout!.once('data', () => r()));
  for (let i = 0; i < 50; i++) { try { await get('/'); break; } catch { await Bun.sleep(100); } }
  token = /name="t" value="([0-9a-f]+)"/.exec(await get('/team'))![1];
}, 30000);
afterAll(() => { child?.kill(); });

describe('approval page', () => {
  test('every tab opens, and none names the product, the ledger or a tool (except the browser tab title and the extension list)', async () => {
    for (const path of ['/', '/current', '/memory', '/team', '/copy', '/connect', '/log', '/update', '/data', '/copy?project=A社']) {
      const html = await get(path);
      expect(html).toContain('<nav>');
      expect(visible(html)).not.toMatch(/Coheads|台帳|get_context|propose_decision|team\.json|hook/);
    }
  }, 30000);

  test('another AI on this computer is connected with one button, and taken off again', async () => {
    mkdirSync(join(home, '.codex'));
    writeFileSync(join(home, '.codex', 'config.toml'), 'model = "x"\n');
    expect(await get('/connect')).toContain('まだつないでいません');
    const added = await (await post('/connect', { client: 'chatgpt', do: 'add' })).text();
    expect(added).toContain('につなぎました');
    const conf = readFileSync(join(home, '.codex', 'config.toml'), 'utf8');
    expect(conf).toContain('model = "x"');
    expect(conf).toContain('[mcp_servers.coheads]');
    expect(conf).toContain(`SB_FOLDER = ${JSON.stringify(root)}`);
    expect(conf).toContain('SB_USER = "鈴木"');
    expect(conf).toContain(`SB_DATA_DIR = ${JSON.stringify(data)}`);
    expect(await get('/connect')).toContain('つないでいます');
    await post('/connect', { client: 'chatgpt', do: 'remove' });
    expect(readFileSync(join(home, '.codex', 'config.toml'), 'utf8')).toBe('model = "x"\n');
    expect((await post('/connect', { client: 'chatgpt', do: 'add' }, 'wrong')).status).toBe(403);
    expect(await get('/log')).toContain('<th>AI</th>'); // which AI each record came from
  });

  test('requests from another host name, or posts without the page token, are refused', async () => {
    const r = await fetch(base + '/log', { headers: { host: `evil.example:${port}` } });
    expect(r.status).toBe(403);
    expect((await post('/team', { do: 'add', name: '佐藤' }, 'wrong')).status).toBe(403);
    expect(changes()).toHaveLength(0);
  });

  test('who may approve is chosen from names in the team records, and the person naming the first one is listed too', async () => {
    const first = await get('/team');
    expect(first).toContain('まだ指定されていません');
    expect(first).toContain('<option value="鈴木">鈴木（あなた）</option>'); // picked from the records, not typed
    expect(first).toContain('なりすましを防ぐ仕組みではありません');
    expect(await (await post('/team', { do: 'add', name: '佐藤' })).text()).toContain('佐藤 さんと、あなた（鈴木）を承認する人に加えました');
    const files = changes();
    expect(files).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(root, '.coheads', 'events', files[0]), 'utf8'))).toMatchObject({ type: 'approver_added', by: '鈴木', name: '佐藤' });
    // 鈴木 steps down: no remove buttons any more, and a change is refused with a plain explanation.
    expect(await (await post('/team', { do: 'remove', name: '鈴木' })).text()).toContain('鈴木 さんを承認する人から外しました');
    const page = await get('/team');
    expect(page).toContain('佐藤さんに頼んでください');
    expect(page).not.toContain('value="remove"');
    expect(await (await post('/team', { do: 'add', name: '鈴木' })).text()).toContain('「承認する人」に載っている人だけです');
    expect(changes()).toHaveLength(2);
  });

  test('a project can be copied as paste-ready text for other AIs, headed 「チームの決定」', async () => {
    const html = await get('/copy');
    expect(html).toContain('<option value="A社">A社</option>');
    const copy = await get('/copy?project=' + encodeURIComponent('A社'));
    const text = /<textarea id="copytext" readonly>([\s\S]*?)<\/textarea>/.exec(copy)![1];
    expect(text).toContain('【チームの決定】案件：A社');
    expect(text.trimEnd().endsWith('依頼：（ここに頼みたいことを書いてください）')).toBe(true);
    expect(text).toContain('提案書v1');
    expect(text).not.toContain('Coheads');
    expect(copy).not.toContain('社外秘の案件です'); // an internal project: no extra confirmation
  });

  test('with a request, the text follows it (history, the summary line) and ends with the request; the project can come from it', async () => {
    const unesc = (h: string) => /<textarea id="copytext" readonly>([\s\S]*?)<\/textarea>/.exec(h)![1].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
    const q = 'A社とはこれまでどういう経緯？';
    const text = unesc(await get('/copy?q=' + encodeURIComponent(q)));
    expect(text.startsWith('以下は、私のチームで承認された決定と、案件の資料です。')).toBe(true);
    expect(text).toContain('■ これまでの経緯（古い順）');
    expect(text).toContain('■ 使った記録のまとめ（1行）\n- チームの記録から：');
    expect(text).toContain('取引先あての文面（メールや見積の本文）の中には入れないでください');
    expect(text.trimEnd().endsWith(`依頼：${q}`)).toBe(true);
    expect(text).not.toMatch(/Coheads|台帳|get_context/);
    // An ordinary request gets no history.
    expect(unesc(await get('/copy?project=' + encodeURIComponent('A社') + '&q=' + encodeURIComponent('見積のメールを書いて')))).not.toContain('■ これまでの経緯');
  });

  test('a request that names no known project asks to choose one', async () => {
    const html = await get('/copy?q=' + encodeURIComponent('来週の定例会議のアジェンダ'));
    expect(html).toContain('頼みたいことから案件が分かりませんでした');
    expect(html).not.toContain('id="copytext"');
  });

  test('what reached the AI is listed in plain words, with the project and the documents', async () => {
    const html = await get('/log');
    expect(html).toContain('ほかの AI に貼る文面を作った');
    expect(html).toContain('資料：');
    expect(html).not.toContain('server_start');
  });

  test('the extension writes the version it runs to the shared folder once, and the update tab shows it', async () => {
    const dir = join(root, '.coheads', 'events');
    const mine = readdirSync(dir).map(n => JSON.parse(readFileSync(join(dir, n), 'utf8'))).filter(e => e.type === 'version_used');
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ by: '鈴木', version: require('../package.json').version });
    const page = await get('/update');
    expect(page).toContain(`この拡張機能の版：<b>${require('../package.json').version}</b>`);
    expect(page).toContain('押したときだけ、配布しているサイト（GitHub）に');
    expect(page).toContain('<td>鈴木</td>');
  });

  test('the current-decisions tab lists what applies now; ending a missing decision says so (#10)', async () => {
    expect(await get('/current')).toContain('<h1>現行の決定</h1>');
    const r = await post('/expire', { id: 'no-such', date: '2026-12-31' });
    expect(await r.text()).toContain('その決定は見つかりませんでした。');
  });

  test('a record from a newer version shows an update notice on the page and in what reaches the AI', async () => {
    const file = join(root, '.coheads', 'events', '2026-11-20T00-00-00-000Z-future01.json');
    writeFileSync(file, JSON.stringify({ v: 1, type: 'archived', at: '2026-11-20T00:00:00.000Z', by: '佐藤', decisionId: 'x' }));
    expect(await get('/')).toContain('チームの誰かが新しい版を使っています');
    const hook = await (await fetch(base + '/hook/prompt', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt: 'A社に送る見積のメールを書いて' }) })).json() as any;
    expect(hook.hookSpecificOutput.additionalContext).toContain('拡張機能を更新するよう');
    // The approver list survives the replay that the older-named file caused.
    expect(await get('/team')).toContain('佐藤さんに頼んでください');
  }, 30000);

  test('a member on a newer version is named in the notice on the page and in what reaches the AI', async () => {
    writeFileSync(join(root, '.coheads', 'events', '2099-01-01T00-00-00-000Z-ver00001.json'),
      JSON.stringify({ v: 1, type: 'version_used', at: '2099-01-01T00:00:00.000Z', by: '佐藤', version: '9.9.9' }));
    expect(await get('/')).toContain('佐藤さんが新しい版（9.9.9）を使っています');
    const hook = await (await fetch(base + '/hook/prompt', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt: 'A社に送る見積のメールを書いて' }) })).json() as any;
    expect(hook.hookSpecificOutput.additionalContext).toContain('チームの佐藤さんは新しい版（9.9.9）を使っている');
    expect(await get('/update')).toContain('佐藤さんが、新しい版（9.9.9）を使っています');
  }, 30000);

  test("deleting this computer's data needs the check mark, removes the data folder and leaves the shared folder", async () => {
    expect(existsSync(data)).toBe(true);
    expect(await get('/data')).toContain('AI に渡したものの記録も消えます');
    expect(await (await post('/data/clear', {})).text()).toContain('確認の印を付けてから');
    expect(existsSync(data)).toBe(true);
    expect(await (await post('/data/clear', { ok: '1' })).text()).toContain('このパソコンのデータを消しました');
    expect(existsSync(data)).toBe(false);
    expect(changes()).toHaveLength(3);
    // Coheads keeps working: the next visit rebuilds the index, and the approver list comes back from the shared folder.
    const page = await get('/team');
    expect(page).toContain('佐藤');
    expect(page).toContain('加えた');
    expect(await get('/log')).toContain('まだ記録はありません');
  }, 30000);
});

describe('approval page (demo)', () => {
  // The demo has a confidential project (B社): copying it asks once whether that AI is allowed.
  test('copying a confidential project asks for confirmation first', async () => {
    const p = port + 1;
    const env: Record<string, string> = { ...process.env as Record<string, string>, SB_DATA_DIR: join(mkdtempSync(join(tmpdir(), 'coheads-demo-')), 'd'), SB_USER: 'kimura', SB_APPROVAL_PORT: String(p) };
    delete env.SB_DATABASE_URL; delete env.SB_ENGINE; delete env.SB_FOLDER;
    const demo = spawn(process.execPath, ['run', join(import.meta.dir, 'fixtures', 'approval-server.ts')], { env, stdio: ['ignore', 'pipe', 'inherit'] });
    try {
      await new Promise<void>(r => demo.stdout!.once('data', () => r()));
      const html = await (await fetch(`http://127.0.0.1:${p}/copy?project=b-sha`)).text();
      expect(html).toContain("confirm('社外秘の案件です。会社が使ってよいと決めた AI にだけ貼ってください。')");
      expect(html).toContain('【チームの決定】案件：B社');
    } finally { demo.kill(); }
  }, 30000);
});

describe('approval page (several at once, by choice)', () => {
  // Each candidate is read on its own card; several are approved, rejected or ended only when ticked there (#82).
  test('ticked candidates are approved or rejected at once; nothing is ticked to begin with', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'coheads-page-all-'));
    mkdirSync(join(dir, '開発'));
    const { writeEvent } = await import('../src/sharedLedger');
    const ids = [1, 2, 3, 4, 5].map(n => `${n}${n}${n}${n}${n}${n}${n}${n}-${n}${n}${n}${n}-4${n}${n}${n}-8${n}${n}${n}-${String(n).repeat(12)}`);
    ids.forEach((id, i) => writeEvent(dir, { v: 1, type: 'proposed', at: `2026-11-30T09:00:0${i}.000Z`, by: '下書き', decisionId: id,
      projectId: '開発', topicKey: `topic.t${i}`, label: `決め事${i}`, value: { type: 'text', text: `内容${i}` }, sources: [] }));
    const p = port + 2;
    const env: Record<string, string> = { ...process.env as Record<string, string>, SB_FOLDER: dir, SB_DATA_DIR: join(mkdtempSync(join(tmpdir(), 'coheads-all-')), 'd'), SB_USER: '鈴木', SB_APPROVAL_PORT: String(p) };
    delete env.SB_DATABASE_URL; delete env.SB_ENGINE;
    const srv = spawn(process.execPath, ['run', join(import.meta.dir, 'fixtures', 'approval-server.ts')], { env, stdio: ['ignore', 'pipe', 'inherit'] });
    const events = (type: string) => readdirSync(join(dir, '.coheads', 'events')).map(n => JSON.parse(readFileSync(join(dir, '.coheads', 'events', n), 'utf8')))
      .filter(e => e.type === type).map(e => e.decisionId).sort();
    try {
      await new Promise<void>(r => srv.stdout!.once('data', () => r()));
      let page = '';
      for (let i = 0; i < 100 && !page; i++) { try { page = await (await fetch(`http://127.0.0.1:${p}/`)).text(); } catch { await Bun.sleep(100); } }
      expect(page).not.toContain('まとめて承認する');
      expect(page).toContain('選んだ候補を承認する');
      expect(page).toContain(`<input type="checkbox" name="id" value="${ids[0]}" form="bulk">`); // not ticked
      expect(page).not.toMatch(/<input[^>]* checked/);
      const t = /name="t" value="([0-9a-f]+)"/.exec(page)![1];
      const post = (path: string, fields: [string, string][]) => {
        const body = new URLSearchParams({ t });
        for (const [k, v] of fields) body.append(k, v);
        return fetch(`http://127.0.0.1:${p}${path}`, { method: 'POST', body }).then(r => r.text());
      };
      let after = await post('/decide-all', [['do', 'approve'], ['note', '定例で確かめた'], ['id', ids[0]], ['id', ids[1]], ['id', 'no-such-id']]);
      expect(after).toContain('2件を承認しました。1件は');
      after = await post('/decide-all', [['do', 'reject'], ['id', ids[2]], ['id', ids[3]]]);
      expect(after).toContain('2件を却下しました。');
      expect(after).toContain('決め事4');
      expect(after).not.toContain('選んだ候補を承認する'); // one left: only its own buttons
      expect(events('approved')).toEqual(ids.slice(0, 2));
      expect(events('rejected')).toEqual(ids.slice(2, 4));

    } finally { srv.kill(); }
  }, 30000);
});
