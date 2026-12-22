// One decision per candidate (#82). A candidate is approved or rejected as a whole, so a candidate that bundles
// several decisions forces the approver to take all or none. When a candidate clearly holds several, it is not recorded
// and the AI is asked to propose them one by one. Clear cases only: a list, clauses joined by ／, three or more
// sentences, or two "X は … とし、Y は …" clauses in one sentence. Anything else is left to the AI and the approver.
// The reason (why it was decided) is separate and is not checked here.

// Asides in parentheses are dropped; a quotation stays as one word, so 「名前は「X」」 is still a sentence.
const outsideParens = (s: string) => s.replace(/（[^）]*）|\([^)]*\)/g, '').replace(/「[^」]*」/g, '〇');
// 「価格は12万円とし、納期は3月末とする」: two topics, each with its own decision, joined in one sentence.
const TWO_TOPICS = /[^、。]{1,}は[^、。]+?(?:とし|にし|とする|にする)[、,]\s*[^、。]{1,}は[^。]+?(?:とする|にする|する|しない)/;

// 「PO/QA」「iOS/Android」「12/1」 are one notation, not two decisions side by side: a slash between letters or digits is
// taken out before looking for the slash that separates decisions (SC-51).
const joinNotation = (s: string) => s.replace(/([A-Za-z0-9Ａ-Ｚａ-ｚ０-９.)_-])\s?[／/]\s?(?=[A-Za-z0-9Ａ-Ｚａ-ｚ０-９._-])/g, '$1');

/** Why the candidate looks like several decisions, or undefined when it looks like one. */
export function severalDecisions(label: string, text = ''): string | undefined {
  const items = text.split('\n').filter(l => /^\s*(?:[-*・•●]|\d+[.)．、）])\s*\S/.test(l));
  if (items.length >= 2) return `箇条書きで${items.length}つの決め事が並んでいる`;
  const body = joinNotation(outsideParens(text));
  const slashed = body.split(/[／/]/).map(s => s.trim()).filter(s => s.length >= 8 && /[はをにが]/.test(s));
  if (slashed.length >= 2) return '「／」で別々の決め事が並んでいる';
  if (/[／/]/.test(joinNotation(outsideParens(label)))) return '題に「／」で別々の論点が並んでいる';
  const sentences = body.split(/[。！？!?]/).map(s => s.trim()).filter(s => s.length >= 4);
  if (sentences.length >= 3) return `${sentences.length}つの文で、いくつもの決め事が並んでいる`;
  if (sentences.some(x => TWO_TOPICS.test(x))) return '1つの文に「〜は〜とし、〜は〜とする」と別々の決め事が並んでいる';
  return undefined;
}
