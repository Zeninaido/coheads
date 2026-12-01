// A note for the team, kept from a conversation with the AI ("今日の打ち合わせの内容を残しておいて"). It is written as
// an ordinary document in the project's folder, dated, so every member's AI sees it and it shows in the project's
// history. Rules (11/29, the developer): show it before writing; only what the user said; a decision in it is not a
// decision until it is recorded as a candidate and approved; say when and who kept it.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface NoteInput {
  projectId: string; // the project's folder name
  title: string;
  body: string; // the AI's summary of what the user said, as lines
  by: string; // who kept it (this computer's name)
  date?: string; // YYYY-MM-DD the note is about; defaults to today
  now?: Date;
}

const MAX_BODY = 4000;
const localDay = (d: Date, tz = process.env.SB_DISPLAY_TZ ?? 'Asia/Tokyo') => d.toLocaleDateString('sv-SE', { timeZone: tz });
const localTime = (d: Date, tz = process.env.SB_DISPLAY_TZ ?? 'Asia/Tokyo') => d.toLocaleString('sv-SE', { timeZone: tz }).slice(0, 16);

/**
 * A file name people can read: date, "メモ", and the title without characters folders refuse.
 * A one-line memo's kind (［学び］) becomes "学び-", and "12/1" becomes "12-1" (#66).
 */
export function noteFileName(date: string, title: string): string {
  const safe = title.replace(/^［([^］]{1,10})］/, '$1-').replace(/\//g, '-').replace(/[\\:*?"<>|#\r\n\t]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 40) || 'メモ';
  return `${date}-メモ-${safe}.md`;
}

/** The note as it will be written. Its first lines say who kept it, when, and that it came from a conversation. */
export function noteText(n: NoteInput): string {
  const now = n.now ?? new Date();
  const date = n.date && /^\d{4}-\d{2}-\d{2}$/.test(n.date) ? n.date : localDay(now);
  const title = n.title.replace(/[\r\n]+/g, ' ').trim().slice(0, 80) || 'メモ';
  // The body may not open its own front matter or headings that would hide the record lines.
  const body = n.body.replace(/\r\n/g, '\n').replace(/^---\s*$/gm, '').trim().slice(0, MAX_BODY);
  return [
    '---', `title: ${title}`, `date: ${date}`, '---',
    `# ${title}`, '',
    `- 残した人：${n.by}（AI との会話から、${localTime(now)} に残した）`,
    '- このメモは記録で、チームの決定ではない。決まったことは、承認待ちの候補として記録し、承認されて決定になる。', '',
    body, '',
  ].join('\n');
}

/** Write the note into <folder>/<project>/; never overwrite (a second note the same day gets "-2", "-3", ...). */
export function writeNote(root: string, n: NoteInput): { path: string; relative: string; text: string } {
  const dir = join(root, n.projectId);
  if (!existsSync(dir)) throw new Error(`no project folder ${n.projectId}`);
  const text = noteText(n);
  const date = /^date: (\S+)$/m.exec(text)![1];
  const title = /^title: (.+)$/m.exec(text)![1];
  const base = noteFileName(date, title).replace(/\.md$/, '');
  let name = `${base}.md`;
  for (let i = 2; existsSync(join(dir, name)); i++) name = `${base}-${i}.md`;
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), text, { flag: 'wx' });
  return { path: join(dir, name), relative: `${n.projectId}/${name}`, text };
}
