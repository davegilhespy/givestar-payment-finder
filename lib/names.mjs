const FILLER = new Set('the a an of for and in to uk gb limited ltd cio scio charity charitable trust foundation fund incorporated organisation registered company plc'.split(' '));

export function tokens(s, keepFiller = false) {
  const t = String(s || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/&/g, ' and ').replace(/['’`]/g, '').replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter(Boolean);
  const kept = t.filter((x) => !FILLER.has(x));
  return keepFiller || !kept.length ? t : kept;
}

function near(a, b) {               // same word, allowing one typo in longer words
  if (a === b) return true;
  if (Math.min(a.length, b.length) < 6 || Math.abs(a.length - b.length) > 1) return false;
  let i = 0; while (i < a.length && a[i] === b[i]) i++;
  let j = 0; while (j < Math.min(a.length, b.length) - i && a.at(-1 - j) === b.at(-1 - j)) j++;
  return Math.max(a.length, b.length) - i - j <= 1;
}

// 0 to 1. Filler words such as "trust" and "limited" are ignored.
export function similarity(a, b) {
  const x = tokens(a), y = tokens(b);
  if (!x.length || !y.length) return 0;
  if (x.join('') === y.join('')) return 1;
  const left = [...y]; let hit = 0;
  for (const w of x) { const i = left.findIndex((v) => near(w, v)); if (i >= 0) { left.splice(i, 1); hit++; } }
  const dice = (2 * hit) / (x.length + y.length);
  const contained = hit >= 2 ? 0.9 * (hit / Math.min(x.length, y.length)) : 0;
  return Math.max(dice, contained);
}
export const bestSimilarity = (name, options) => Math.max(0, ...options.filter(Boolean).map((o) => similarity(name, o)));
export const NAME_MATCH = 0.6;

// One strict key per name, for finding the same charity on a list, a statement and the register.
// Only case, punctuation and words that carry no meaning are ignored. "CIC" is kept: it is a different body.
const NO_MEANING = new Set(['the', 'limited', 'ltd', 'cio', 'scio']);
export function nameKey(s) {
  const t = tokens(s, true);
  return (t.filter((x) => !NO_MEANING.has(x)).join('') || t.join('')) || null;
}
