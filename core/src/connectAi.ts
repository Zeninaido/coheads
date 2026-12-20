// Use the same head from other AIs on this computer: ChatGPT (its desktop app and Codex share ~/.codex/config.toml),
// Cursor (~/.cursor/mcp.json) and Gemini CLI (~/.gemini/settings.json). The approval page writes the entry with one
// button, so nobody edits these files by hand. The entry starts this same server with the same folder, name and
// store, so every AI sees the same decisions, notes and history.
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { BASE_DATA_DIR, FOLDER, LOCAL_USER } from './runtime';

export const SERVER_NAME = 'coheads';

export type ServerEntry = { command: string; args: string[]; env: Record<string, string> };

export type Client = {
  id: 'chatgpt' | 'cursor' | 'gemini';
  name: string;
  /** Where the client keeps its MCP servers. */
  file: (home: string) => string;
  /** Present when the app seems installed (its settings folder exists). */
  installed: (home: string) => boolean;
  format: 'toml' | 'json';
  /** Where the tools show up, in the person's words. */
  where: string;
};

// ChatGPT for Mac carries its own Node; with it, ChatGPT does not depend on Claude being installed (#21, 11/30).
const CHATGPT_NODE = '/Applications/ChatGPT.app/Contents/Resources/cua_node/bin/node';

export const CLIENTS: Client[] = [
  {
    id: 'chatgpt', name: 'ChatGPT（デスクトップアプリ・Codex）', format: 'toml',
    file: h => join(h, '.codex', 'config.toml'),
    installed: h => existsSync(join(h, '.codex')) || existsSync('/Applications/ChatGPT.app'),
    where: 'ChatGPT アプリでは、作業フォルダを選んで始めるスレッド（Codex）で使えます。ふつうのチャットからはまだ呼べないため、そちらは「ほかの AI に貼る」の文面を使ってください。',
  },
  {
    id: 'cursor', name: 'Cursor', format: 'json',
    file: h => join(h, '.cursor', 'mcp.json'),
    installed: h => existsSync(join(h, '.cursor')),
    where: 'Cursor のチャット（Agent）で使えます。',
  },
  {
    id: 'gemini', name: 'Gemini CLI', format: 'json',
    file: h => join(h, '.gemini', 'settings.json'),
    installed: h => existsSync(join(h, '.gemini')),
    where: 'Gemini CLI のチャットで使えます。',
  },
];

/** The settings home; tests point it elsewhere. */
export const connectHome = () => process.env.SB_CONNECT_HOME ?? homedir();

/**
 * The command that starts this same server from another AI. Claude Desktop runs extensions with its own runtime
 * (Electron as Node), so the entry keeps the flag that makes it behave as Node. ChatGPT uses its own Node when present.
 */
export function serverEntry(client: Client['id'], opts: { execPath?: string; script?: string; electronAsNode?: boolean; chatgptNode?: string | null } = {}): ServerEntry {
  const script = resolve(opts.script ?? process.argv[1] ?? '');
  const chatgptNode = opts.chatgptNode === undefined ? (existsSync(CHATGPT_NODE) ? CHATGPT_NODE : null) : opts.chatgptNode;
  const useChatgptNode = client === 'chatgpt' && !!chatgptNode;
  const env: Record<string, string> = {
    SB_DATA_DIR: BASE_DATA_DIR,
    SB_USER: LOCAL_USER,
    SB_DESTINATION: client === 'chatgpt' ? 'chatgpt-desktop' : client,
    ...(FOLDER ? { SB_FOLDER: FOLDER } : {}),
    ...(process.env.SB_CEILING ? { SB_CEILING: process.env.SB_CEILING } : {}),
    ...(process.env.SB_NAME_CEILING ? { SB_NAME_CEILING: process.env.SB_NAME_CEILING } : {}),
  };
  if (!useChatgptNode && (opts.electronAsNode ?? process.env.ELECTRON_RUN_AS_NODE === '1')) env.ELECTRON_RUN_AS_NODE = '1';
  return { command: useChatgptNode ? chatgptNode! : opts.execPath ?? process.execPath, args: [script], env };
}

// ---- config.toml (ChatGPT / Codex) ----

const tomlString = (s: string) => JSON.stringify(s); // JSON's escapes are valid in TOML basic strings
const tomlKey = (k: string) => (/^[A-Za-z0-9_-]+$/.test(k) ? k : tomlString(k));
const OUR_HEADER = new RegExp(`^\\s*\\[\\s*mcp_servers\\.(?:"${SERVER_NAME}"|${SERVER_NAME})(?:\\.[^\\]]*)?\\s*\\]`);

/**
 * Removes our [mcp_servers.coheads] tables (and their sub-tables); everything else is kept as written. We never
 * write comments, so a comment after our tables belongs to someone else (another tool's markers): it and what follows
 * it stay. Blank lines are kept too, except the ones right at the end of the file.
 */
export function removeFromToml(text: string): string {
  const out: string[] = [];
  let ours = false;
  for (const line of text.split('\n')) {
    if (/^\s*\[/.test(line)) ours = OUR_HEADER.test(line);
    else if (/^\s*#/.test(line)) ours = false; // what follows someone else's comment is theirs
    if (!ours) out.push(line);
  }
  while (out.length && !out[out.length - 1].trim()) out.pop();
  return out.length ? out.join('\n') + '\n' : '';
}

export function upsertToml(text: string, entry: ServerEntry): string {
  const rest = removeFromToml(text);
  const block = [
    `[mcp_servers.${SERVER_NAME}]`,
    `command = ${tomlString(entry.command)}`,
    `args = [${entry.args.map(tomlString).join(', ')}]`,
    '',
    `[mcp_servers.${SERVER_NAME}.env]`,
    ...Object.entries(entry.env).map(([k, v]) => `${tomlKey(k)} = ${tomlString(v)}`),
  ].join('\n');
  return (rest.trim() ? rest.replace(/\s+$/, '') + '\n\n' : '') + block + '\n';
}

export const tomlHasUs = (text: string) => text.split('\n').some(l => OUR_HEADER.test(l));

// ---- mcp.json style (Cursor, Gemini CLI) ----

export function upsertJson(text: string, entry: ServerEntry | null): string {
  const conf = text.trim() ? JSON.parse(text) : {};
  if (typeof conf !== 'object' || conf === null || Array.isArray(conf)) throw new Error('settings is not an object');
  const servers = { ...(conf.mcpServers ?? {}) };
  if (entry) servers[SERVER_NAME] = { command: entry.command, args: entry.args, env: entry.env };
  else delete servers[SERVER_NAME];
  return JSON.stringify({ ...conf, mcpServers: servers }, null, 2) + '\n';
}

export const jsonHasUs = (text: string) => { try { return !!JSON.parse(text)?.mcpServers?.[SERVER_NAME]; } catch { return false; } };

// ---- files ----

export function isConnected(client: Client, home = connectHome()): boolean {
  const file = client.file(home);
  if (!existsSync(file)) return false;
  const text = readFileSync(file, 'utf8');
  return client.format === 'toml' ? tomlHasUs(text) : jsonHasUs(text);
}

/** Writes (or with entry null, removes) our entry. The file as it was is kept beside it, once, as *.before-coheads. */
export function writeClient(client: Client, entry: ServerEntry | null, home = connectHome()): string {
  const file = client.file(home);
  const before = existsSync(file) ? readFileSync(file, 'utf8') : '';
  const after = client.format === 'toml'
    ? (entry ? upsertToml(before, entry) : removeFromToml(before))
    : upsertJson(before, entry);
  mkdirSync(dirname(file), { recursive: true });
  const backup = file + '.before-coheads';
  if (before && !existsSync(backup)) copyFileSync(file, backup);
  writeFileSync(file, after);
  return file;
}

export function clientById(id: string): Client | undefined {
  return CLIENTS.find(c => c.id === id);
}
