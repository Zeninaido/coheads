// Connecting other AIs on this computer: our entry is added or replaced, the person's own settings stay as written.
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { clientById, isConnected, removeFromToml, serverEntry, tomlHasUs, upsertJson, upsertToml, writeClient } from '../src/connectAi';

const entry = { command: '/Applications/ChatGPT.app/Contents/Resources/cua_node/bin/node', args: ['/Users/a b/Claude Extensions/x/server/mcp.js'], env: { SB_USER: '鈴木', SB_FOLDER: '/Users/a b/資料', SB_DESTINATION: 'chatgpt-desktop' } };

const theirs = `model = "gpt-5"

[mcp_servers.other]
command = "npx"
args = ["other"]

[mcp_servers.other.env]
KEY = "1"
`;

describe('config.toml (ChatGPT / Codex)', () => {
  test("adds our tables after the person's own, and keeps theirs as written", () => {
    const out = upsertToml(theirs, entry);
    expect(out.startsWith(theirs.trimEnd())).toBe(true);
    expect(out).toContain('[mcp_servers.coheads]');
    expect(out).toContain('args = ["/Users/a b/Claude Extensions/x/server/mcp.js"]');
    expect(out).toContain('[mcp_servers.coheads.env]');
    expect(out).toContain('SB_USER = "鈴木"');
    expect(tomlHasUs(out)).toBe(true);
  });

  test('connecting again replaces ours instead of adding a second one', () => {
    const twice = upsertToml(upsertToml(theirs, entry), { ...entry, env: { SB_USER: '佐藤' } });
    expect(twice.match(/\[mcp_servers\.coheads\]/g)).toHaveLength(1);
    expect(twice).toContain('SB_USER = "佐藤"');
    expect(twice).not.toContain('鈴木');
    expect(twice).toContain('[mcp_servers.other.env]');
  });

  test('removing takes out only ours, also when another table follows it', () => {
    const mixed = upsertToml('', entry) + '\n[mcp_servers.after]\ncommand = "x"\n';
    const out = removeFromToml(mixed);
    expect(tomlHasUs(out)).toBe(false);
    expect(out).toContain('[mcp_servers.after]');
    expect(removeFromToml(upsertToml(theirs, entry))).toBe(theirs);
  });
});

test("another tool's comment after ours, and blank lines elsewhere, stay as written", () => {
  const marked = `# other:start\n[mcp_servers.other]\ncommand = "x"\n\n\n[mcp_servers.coheads]\ncommand = "old"\n\n[mcp_servers.coheads.env]\nSB_USER = "a"\n# other:end\n\n[mcp_servers.last]\ncommand = "y"\n`;
  const removed = removeFromToml(marked);
  expect(removed).toBe(`# other:start\n[mcp_servers.other]\ncommand = "x"\n\n\n# other:end\n\n[mcp_servers.last]\ncommand = "y"\n`);
  const again = upsertToml(marked, entry);
  expect(again).toContain('# other:end');
  expect(again).toContain('command = "x"\n\n\n'); // the person's own spacing is not squeezed
  expect(again.match(/\[mcp_servers\.coheads\]/g)).toHaveLength(1);
});

describe('mcp.json (Cursor, Gemini CLI)', () => {
  test('adds and removes ours, keeping other servers and settings', () => {
    const before = JSON.stringify({ theme: 'dark', mcpServers: { other: { command: 'x' } } });
    const added = JSON.parse(upsertJson(before, entry));
    expect(added.theme).toBe('dark');
    expect(added.mcpServers.other.command).toBe('x');
    expect(added.mcpServers.coheads.args).toEqual(entry.args);
    const removed = JSON.parse(upsertJson(JSON.stringify(added), null));
    expect(removed.mcpServers).toEqual({ other: { command: 'x' } });
  });
});

describe('the entry', () => {
  test('ChatGPT uses its own Node when present; otherwise the runtime that runs us, as Node', () => {
    const own = serverEntry('chatgpt', { script: '/x/server/mcp.js', execPath: '/Claude Helper', electronAsNode: true, chatgptNode: '/ChatGPT/node' });
    expect(own.command).toBe('/ChatGPT/node');
    expect(own.env.ELECTRON_RUN_AS_NODE).toBeUndefined();
    expect(own.env.SB_DESTINATION).toBe('chatgpt-desktop');
    const cursor = serverEntry('cursor', { script: '/x/server/mcp.js', execPath: '/Claude Helper', electronAsNode: true, chatgptNode: '/ChatGPT/node' });
    expect(cursor.command).toBe('/Claude Helper');
    expect(cursor.env.ELECTRON_RUN_AS_NODE).toBe('1');
    expect(cursor.args).toEqual(['/x/server/mcp.js']);
  });

  test('writing keeps the file as it was beside it, once', () => {
    const home = mkdtempSync(join(tmpdir(), 'coheads-connect-'));
    mkdirSync(join(home, '.codex'));
    writeFileSync(join(home, '.codex', 'config.toml'), theirs);
    const chatgpt = clientById('chatgpt')!;
    writeClient(chatgpt, entry, home);
    writeClient(chatgpt, entry, home);
    expect(readFileSync(join(home, '.codex', 'config.toml.before-coheads'), 'utf8')).toBe(theirs);
    expect(isConnected(chatgpt, home)).toBe(true);
    writeClient(chatgpt, null, home);
    expect(isConnected(chatgpt, home)).toBe(false);
    expect(readFileSync(join(home, '.codex', 'config.toml'), 'utf8')).toBe(theirs);
    const cursor = clientById('cursor')!;
    writeClient(cursor, entry, home);
    expect(existsSync(join(home, '.cursor', 'mcp.json.before-coheads'))).toBe(false); // nothing to keep
    expect(isConnected(cursor, home)).toBe(true);
  });
});
