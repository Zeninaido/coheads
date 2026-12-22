// A new project from the AI or the approval page (SC-51), so nobody has to make the folder by hand. A project is a
// sub-folder of the documents folder; the next open of the store picks it up.
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { projectNamed } from './ledger';

const MAX = 60;
// What Windows or a sync tool refuses in a folder name, and the prefixes that mean "not a project" (runtime.ts).
const REFUSED = /[\\/:*?"<>|\u0000-\u001f]/;
const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)$/i;

export function createProject(root: string, given: string, existing: string[]): { id: string } | { error: string; exists?: string } {
  const name = given.normalize('NFC').replace(/\s+/g, ' ').trim();
  if (!name) return { error: '案件の名前を入れてください。' };
  if ([...name].length > MAX) return { error: `案件の名前は${MAX}文字までにしてください。` };
  if (REFUSED.test(name)) return { error: '案件の名前に、\\ / : * ? " < > | は使えません（フォルダの名前になるため）。「・」や「-」に替えてください。' };
  if (/^[._]/.test(name) || /\.$/.test(name) || RESERVED.test(name)) return { error: 'その名前は案件に使えません。別の名前にしてください（「.」「_」では始められません）。' };
  const same = projectNamed(existing.map(id => ({ id, name: id, aliases: [] })), name);
  if (same) return { error: `案件「${same.id}」は、もうあります。`, exists: same.id };
  mkdirSync(join(root, name));
  return { id: name };
}
