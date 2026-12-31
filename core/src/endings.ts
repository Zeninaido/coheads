// Approved decisions that may already be over (SC-55): a day written in them has passed, or the AI found, with a
// source, that what they waited for has happened. Nothing ends here: a person presses the button on the approval page.
import type { Decision, EndSuggestion, ISODate } from './types';

export interface MaybeEnded {
  decision: Decision;
  /** What the AI (or a member) found. Absent when only the written day says so. */
  suggested?: EndSuggestion;
  /** The day written in the decision, already past. */
  due?: { date: ISODate; words: string };
}

const pad = (n: number) => String(n).padStart(2, '0');
const realDay = (y: number, m: number, d: number): ISODate | undefined => {
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCMonth() === m - 1 && t.getUTCDate() === d ? `${y}-${pad(m)}-${pad(d)}` : undefined;
};

// A day something is to be done on or by: 「12/8 に」「12月8日までに」「2026-12-08 まで」. A start (から) or one end of a
// range in passing (12/1〜12/7 の記録) is not one.
const DAY = /(?<![\d/.-])(?:(\d{4})[-/年])?(\d{1,2})[-/月](\d{1,2})日?(?![\d/])\s*(までに|まで|に)/g;
// Already done when it was written (「11/28に公開した」), or a start (「12/8に開始し、以後…」): not a task that ends that day.
const DONE_OR_START = /(?:した|された|だった|済み|開始|始め|始ま|以降|以後)/;

/** The last day the decision was to be done by, counted from the day it was made (a day without a year is the next one). */
export function writtenDue(text: string, madeOn: ISODate): { date: ISODate; words: string } | undefined {
  let found: { date: ISODate; words: string } | undefined;
  for (const sentence of text.split(/[。\n]/)) {
    if (DONE_OR_START.test(sentence)) continue;
    for (const m of sentence.matchAll(DAY)) {
      const [month, day] = [Number(m[2]), Number(m[3])];
      const year = Number(madeOn.slice(0, 4));
      let date = realDay(m[1] ? Number(m[1]) : year, month, day);
      if (date && !m[1] && date < madeOn) date = realDay(year + 1, month, day);
      if (date && date >= madeOn && (!found || date > found.date)) found = { date, words: m[0].trim() };
    }
  }
  return found;
}

// It holds until something happens, or only for now. Whether that has happened cannot be told from the words alone.
// 「30字まで」「要約の生成までとする」 is an extent, and 「判断保留」 a subject, not a wait.
const CONDITIONAL = /(?:する|した|なる|済む|終わる|決まる|される|れる|完了|承認|月|日)まで(?![もの）)])|当面|暫定|保留(?:する|し、|中|とする|。|$)|の間は|一時的/;

const textOf = (d: Decision) => (d.value.type === 'text' ? d.value.text : '');

/** Current decisions written with a condition or for the time being, for the AI to notice. */
export const conditional = (d: Decision) => CONDITIONAL.test(`${d.label} ${textOf(d)}`);

/** Among approved decisions, the ones to ask a person about today. One a person said still holds is not asked again for its day. */
export function maybeEnded(decisions: Decision[], today: ISODate, dayOf: (iso: string) => ISODate): MaybeEnded[] {
  return decisions.filter(d => d.status === 'approved').flatMap(decision => {
    const made = decision.decidedOn ?? dayOf(decision.recordedAt);
    const due = decision.endKept ? undefined : writtenDue(textOf(decision), made);
    const past = due && due.date < today ? due : undefined;
    return decision.endSuggested || past ? [{ decision, suggested: decision.endSuggested, due: past }] : [];
  });
}

/** The first day it can stop applying: what was found, else today; always after the day it started. */
export function defaultEnd(m: MaybeEnded, today: ISODate): ISODate {
  const from = m.decision.validFrom;
  const found = m.suggested?.endedOn;
  if (found && (!from || found > from)) return found;
  return from && today <= from ? nextDay(from) : today;
}

export function nextDay(d: ISODate): ISODate {
  const t = new Date(`${d}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() + 1);
  return t.toISOString().slice(0, 10);
}
