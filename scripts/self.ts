// The developer's own use (自分使い) on the Mac: install the merged main into Claude Desktop, and go back to the one before.
//   bun run self:update             build main (must equal origin/main), back up what is installed, install the new build.
//                                   Once a day: the version in use stays fixed through the day (--force to override)
//   bun run self:rollback           put back the latest backup's extension (data stays as it is)
//   bun run self:rollback --data    also put back the data (quit Claude Desktop first)
//   bun run self:status             what is installed and which backups there are
// After update or rollback, restart the extension: Claude Desktop → 設定 → 拡張機能 → Coheads をオフ → オン (or restart Desktop).
// Paths can be changed with COHEADS_EXT_DIR, COHEADS_DATA_DIR and COHEADS_BACKUP_DIR (the tests do).
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const ROOT = join(import.meta.dir, '..');
const KEEP = 3; // each backup is about 170MB (mostly the data)

export type Paths = { ext: string; data: string; backups: string };
export type Installed = { version: string; commit: string; at: string };
export type Backup = { name: string; dir: string; installed?: Installed; hasData: boolean };

export function paths(env: Record<string, string | undefined> = process.env): Paths {
  return {
    ext: env.COHEADS_EXT_DIR ?? join(homedir(), 'Library/Application Support/Claude/Claude Extensions/local.mcpb.walkon.coheads'),
    data: env.COHEADS_DATA_DIR ?? join(homedir(), '.coheads'),
    backups: env.COHEADS_BACKUP_DIR ?? join(homedir(), '.coheads-self-backups'),
  };
}

const readJson = <T>(f: string): T | undefined => {
  try { return JSON.parse(readFileSync(f, 'utf8')) as T; } catch { return undefined; }
};
// Local time, so the names match the clock the developer reads (sortable: YYYYMMDD-HHMMSS).
const stamp = (d: Date) => d.toLocaleString('sv-SE', { timeZone: process.env.SB_DISPLAY_TZ ?? 'Asia/Tokyo' }).replace(/[-:]/g, '').replace(' ', '-');

const localDay = (d: Date) => d.toLocaleDateString('sv-SE', { timeZone: process.env.SB_DISPLAY_TZ ?? 'Asia/Tokyo' });
/** self:update already ran today (Japan time). The developer uses one version per day, never one in development. */
export function updatedToday(inst: Installed | undefined, now = new Date()): boolean {
  return !!inst && localDay(new Date(inst.at)) === localDay(now);
}

/** What self:update last installed. Undefined when it was installed by hand. */
export function installed(p: Paths): Installed | undefined {
  return readJson<Installed>(join(p.backups, 'installed.json'));
}

/** Newest first. */
export function listBackups(p: Paths): Backup[] {
  if (!existsSync(p.backups)) return [];
  return readdirSync(p.backups, { withFileTypes: true })
    .filter((e) => e.isDirectory() && existsSync(join(p.backups, e.name, 'extension')))
    .map((e) => {
      const dir = join(p.backups, e.name);
      return { name: e.name, dir, installed: readJson<Installed>(join(dir, 'installed.json')), hasData: existsSync(join(dir, 'data')) };
    })
    .sort((a, b) => b.name.localeCompare(a.name));
}

/** Copies the installed extension (and the data, without the downloaded model) into a new backup. */
export function backup(p: Paths, label: string, now = new Date(), withData = true): Backup | undefined {
  if (!existsSync(p.ext)) return undefined;
  const name = `${stamp(now)}-${label}`;
  const dir = join(p.backups, name);
  mkdirSync(dir, { recursive: true });
  cpSync(p.ext, join(dir, 'extension'), { recursive: true });
  if (withData && existsSync(p.data)) {
    // The model is about 120MB and can be downloaded again; everything else is the ledger and the indexes.
    cpSync(p.data, join(dir, 'data'), { recursive: true, filter: (src) => src !== join(p.data, 'models') });
  }
  const inst = installed(p);
  if (inst) writeFileSync(join(dir, 'installed.json'), JSON.stringify(inst, null, 2) + '\n');
  return { name, dir, installed: inst, hasData: existsSync(join(dir, 'data')) };
}

/** Keeps the newest `keep` backups. */
export function prune(p: Paths, keep = KEEP): string[] {
  const gone = listBackups(p).slice(keep).map((b) => b.name);
  for (const n of gone) rmSync(join(p.backups, n), { recursive: true, force: true });
  return gone;
}

/** Replaces the installed extension with the contents of `from` (a folder). */
export function replaceExtension(p: Paths, from: string) {
  const tmp = `${p.ext}.new`;
  rmSync(tmp, { recursive: true, force: true });
  cpSync(from, tmp, { recursive: true });
  rmSync(p.ext, { recursive: true, force: true });
  renameSync(tmp, p.ext);
}

/** Puts back a backup's extension, and its data when asked. The current state is backed up first. */
export function restore(p: Paths, b: Backup, withData: boolean, now = new Date()) {
  backup(p, 'before-rollback', now, withData);
  replaceExtension(p, join(b.dir, 'extension'));
  if (withData) {
    if (!b.hasData) throw new Error(`${b.name} にデータの控えがありません`);
    for (const e of readdirSync(p.data)) if (e !== 'models') rmSync(join(p.data, e), { recursive: true, force: true });
    cpSync(join(b.dir, 'data'), p.data, { recursive: true });
  }
  if (b.installed) writeFileSync(join(p.backups, 'installed.json'), JSON.stringify(b.installed, null, 2) + '\n');
  else rmSync(join(p.backups, 'installed.json'), { force: true });
}

function sh(cmd: string[], cwd = ROOT): string {
  const r = Bun.spawnSync(cmd, { cwd, stdout: 'pipe', stderr: 'inherit' });
  if (r.exitCode !== 0) throw new Error(`${cmd.join(' ')} が失敗しました`);
  return r.stdout.toString().trim();
}

function serverRunning(p: Paths): boolean {
  return Bun.spawnSync(['pgrep', '-f', join(p.ext, 'server')]).exitCode === 0;
}

function describe(b: Backup) {
  const i = b.installed ? `${b.installed.version} ${b.installed.commit.slice(0, 7)}` : '手で入れた版';
  return `${b.name}（${i}${b.hasData ? '、データあり' : ''}）`;
}

function update(p: Paths, force: boolean) {
  const last = installed(p);
  if (!force && updatedToday(last)) {
    throw new Error(`今日はもう入れ替えました（${last!.commit.slice(0, 7)}、${new Date(last!.at).toLocaleTimeString('ja-JP', { timeZone: 'Asia/Tokyo', hour: '2-digit', minute: '2-digit' })}）。使う版は1日1回だけ入れ替えます。壊れて使えないときは bun run self:rollback、どうしても入れ直すときは --force`);
  }
  if (sh(['git', 'rev-parse', '--abbrev-ref', 'HEAD']) !== 'main') throw new Error('main に切り替えてから実行してください（マージ済みの版だけを使う）');
  if (sh(['git', 'status', '--porcelain'])) throw new Error('作業中の変更があります。main をきれいにしてから実行してください');
  sh(['git', 'pull', '--ff-only', '--quiet']);
  const commit = sh(['git', 'rev-parse', 'HEAD']);
  if (commit !== sh(['git', 'rev-parse', 'origin/main'])) throw new Error('main が origin/main と違います');
  const now = installed(p);
  if (now?.commit === commit) { console.log(`もう ${commit.slice(0, 7)} が入っています`); return; }
  sh(['bun', 'run', 'build']);
  const version = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version as string;
  const b = backup(p, 'before-update');
  if (b) console.log(`控え：${describe(b)}`);
  const unpacked = join(p.backups, '.unpacked');
  rmSync(unpacked, { recursive: true, force: true });
  sh(['unzip', '-q', join(ROOT, 'dist/coheads.mcpb'), '-d', unpacked]);
  replaceExtension(p, unpacked);
  rmSync(unpacked, { recursive: true, force: true });
  mkdirSync(p.backups, { recursive: true });
  writeFileSync(join(p.backups, 'installed.json'), JSON.stringify({ version, commit, at: new Date().toISOString() }, null, 2) + '\n');
  for (const n of prune(p)) console.log(`古い控えを消しました：${n}`);
  console.log(`入れました：${version} ${commit.slice(0, 7)}`);
  console.log('Claude Desktop → 設定 → 拡張機能 → Coheads をオフ → オン にすると新しい版で動きます。');
  console.log('戻すとき：bun run self:rollback');
}

function rollback(p: Paths, withData: boolean) {
  const b = listBackups(p).find((x) => !x.name.endsWith('before-rollback'));
  if (!b) throw new Error('戻せる控えがありません');
  if (withData && serverRunning(p)) throw new Error('データを戻すときは、先に Claude Desktop を終了してください');
  restore(p, b, withData);
  console.log(`戻しました：${describe(b)}${withData ? '（データも）' : ''}`);
  console.log('Claude Desktop → 設定 → 拡張機能 → Coheads をオフ → オン にすると戻した版で動きます。');
}

function status(p: Paths) {
  const i = installed(p);
  const v = readJson<{ version: string }>(join(p.ext, 'manifest.json'))?.version;
  console.log(`入っている版：${v ?? 'なし'}${i ? `（${i.commit.slice(0, 7)}、${i.at}）` : '（手で入れた版）'}`);
  const bs = listBackups(p);
  console.log(bs.length ? `控え（新しい順）：\n${bs.map((b) => `  ${describe(b)}`).join('\n')}` : '控え：なし');
}

if (import.meta.main) {
  const [cmd, ...rest] = process.argv.slice(2);
  const p = paths();
  try {
    if (cmd === 'update') update(p, rest.includes('--force'));
    else if (cmd === 'rollback') rollback(p, rest.includes('--data'));
    else if (cmd === 'status') status(p);
    else { console.error('usage: bun scripts/self.ts update [--force] | rollback [--data] | status'); process.exit(1); }
  } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  }
}
