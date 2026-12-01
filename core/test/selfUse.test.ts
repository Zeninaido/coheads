// The developer's own-use commands (scripts/self.ts): back up what is installed, keep a few, and put the one before back.
import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { backup, installed, updatedToday, listBackups, paths, prune, replaceExtension, restore } from '../../scripts/self';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'coheads-self-'));
  dirs.push(root);
  const p = paths({ COHEADS_EXT_DIR: join(root, 'ext'), COHEADS_DATA_DIR: join(root, 'data'), COHEADS_BACKUP_DIR: join(root, 'backups') });
  mkdirSync(join(p.ext, 'server'), { recursive: true });
  writeFileSync(join(p.ext, 'manifest.json'), JSON.stringify({ version: '0.5.0' }));
  writeFileSync(join(p.ext, 'server/mcp.js'), 'old');
  mkdirSync(join(p.data, 'models'), { recursive: true });
  writeFileSync(join(p.data, 'models/model.onnx'), 'big');
  mkdirSync(join(p.data, 'folder-1'), { recursive: true });
  writeFileSync(join(p.data, 'folder-1/ledger'), 'v1');
  return { root, p };
}
const install = (root: string, p: ReturnType<typeof paths>, body: string) => {
  const from = join(root, `build-${body}`);
  mkdirSync(join(from, 'server'), { recursive: true });
  writeFileSync(join(from, 'manifest.json'), JSON.stringify({ version: '0.5.1' }));
  writeFileSync(join(from, 'server/mcp.js'), body);
  replaceExtension(p, from);
};

test('backup copies the extension and the data, without the downloaded model', () => {
  const { p } = setup();
  const b = backup(p, 'before-update', new Date('2026-12-01T00:00:00Z'))!;
  expect(b.name).toBe('20261201-090000-before-update'); // Japan time
  expect(readFileSync(join(b.dir, 'extension/server/mcp.js'), 'utf8')).toBe('old');
  expect(readFileSync(join(b.dir, 'data/folder-1/ledger'), 'utf8')).toBe('v1');
  expect(existsSync(join(b.dir, 'data/models'))).toBe(false);
  expect(b.hasData).toBe(true);
});

test('rollback puts the extension before the update back, and leaves the data unless asked', () => {
  const { root, p } = setup();
  const b = backup(p, 'before-update', new Date('2026-12-01T00:00:00Z'))!;
  install(root, p, 'new');
  writeFileSync(join(p.data, 'folder-1/ledger'), 'v2');
  restore(p, b, false, new Date('2026-12-01T01:00:00Z'));
  expect(readFileSync(join(p.ext, 'server/mcp.js'), 'utf8')).toBe('old');
  expect(readFileSync(join(p.data, 'folder-1/ledger'), 'utf8')).toBe('v2');
  // What was there before the rollback is kept, so the rollback itself can be undone.
  const before = listBackups(p).find((x) => x.name.endsWith('before-rollback'))!;
  expect(readFileSync(join(before.dir, 'extension/server/mcp.js'), 'utf8')).toBe('new');
});

test('rollback with data puts the ledger back and keeps the model', () => {
  const { root, p } = setup();
  const b = backup(p, 'before-update', new Date('2026-12-01T00:00:00Z'))!;
  install(root, p, 'new');
  writeFileSync(join(p.data, 'folder-1/ledger'), 'v2');
  mkdirSync(join(p.data, 'folder-2'));
  restore(p, b, true, new Date('2026-12-01T01:00:00Z'));
  expect(readFileSync(join(p.data, 'folder-1/ledger'), 'utf8')).toBe('v1');
  expect(existsSync(join(p.data, 'folder-2'))).toBe(false);
  expect(readFileSync(join(p.data, 'models/model.onnx'), 'utf8')).toBe('big');
});

test('the installed record follows the restored backup', () => {
  const { root, p } = setup();
  mkdirSync(p.backups, { recursive: true });
  const old = { version: '0.5.0', commit: 'aaaaaaa', at: '2026-11-30T00:00:00Z' };
  writeFileSync(join(p.backups, 'installed.json'), JSON.stringify(old));
  const b = backup(p, 'before-update', new Date('2026-12-01T00:00:00Z'))!;
  writeFileSync(join(p.backups, 'installed.json'), JSON.stringify({ ...old, commit: 'bbbbbbb' }));
  install(root, p, 'new');
  restore(p, b, false, new Date('2026-12-01T01:00:00Z'));
  expect(installed(p)?.commit).toBe('aaaaaaa');
});

test('prune keeps the newest backups', () => {
  const { p } = setup();
  for (let h = 0; h < 7; h++) backup(p, 'before-update', new Date(Date.UTC(2026, 11, 1, h)), false);
  const gone = prune(p, 5);
  expect(gone).toEqual(['20261201-100000-before-update', '20261201-090000-before-update']);
  expect(listBackups(p).map((b) => b.name)[0]).toBe('20261201-150000-before-update');
  expect(listBackups(p)).toHaveLength(5);
});

test('update runs once a day (Japan time)', () => {
  const inst = { version: '0.5.0', commit: 'aaaaaaa', at: '2026-12-01T00:03:00Z' }; // 12/1 09:03 JST
  expect(updatedToday(inst, new Date('2026-12-01T14:59:00Z'))).toBe(true); // 12/1 23:59 JST
  expect(updatedToday(inst, new Date('2026-12-01T15:00:00Z'))).toBe(false); // 12/2 00:00 JST
  expect(updatedToday(undefined, new Date('2026-12-01T01:00:00Z'))).toBe(false); // installed by hand
});
