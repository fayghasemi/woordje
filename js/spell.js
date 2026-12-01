// Dutch spelling check. Combines three signals:
//  - LanguageTool (free public API): is this a correctly spelled Dutch word?
//  - Google's own correction ("hint"): Google often translates the *corrected* word without saying so
//  - Wiktionary ("known"): a dictionary entry exists, so LanguageTool's doubt can be ignored
//
// Verdicts: ok | wrong (not a Dutch word) | maybe (could be right, but another word is likelier) | unknown (not checked)

const LT_URL = 'https://api.languagetool.org/v2/check';
const SEP = '\n\n';
const plain = (s) => (s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[.,!?;:"'’()]/g, '').replace(/\s+/g, ' ').trim();

export const isFlagged = (v) => !!v && (v.status === 'wrong' || v.status === 'maybe');

/** A real dictionary entry, ignoring entries that only document a misspelling. */
export function isKnownWord(definitions) {
  return (definitions || []).some((d) => (d.items || []).some((i) => !/\b(misspelling|obsolete spelling|superseded spelling|nonstandard spelling)\b/i.test(i)));
}

/** Edit distance where swapping two neighbouring letters (fiest/fiets) counts as one mistake. */
export function distance(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 0; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
    }
  }
  return d[a.length][b.length];
}

const cache = new Map(); // text -> list of misspellings

/** Returns, per text, its misspellings: [{ start, end, options }]. Uses one request for all texts. */
async function languageTool(texts) {
  const todo = [...new Set(texts)].filter((t) => !cache.has(t));
  if (todo.length) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 7000);
    try {
      const r = await fetch(LT_URL, { method: 'POST', body: new URLSearchParams({ language: 'nl', text: todo.join(SEP) }), signal: ctrl.signal });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const { matches = [] } = await r.json();
      let pos = 0;
      for (const t of todo) {
        const end = pos + t.length;
        cache.set(t, matches
          .filter((m) => m.rule && m.rule.issueType === 'misspelling' && m.offset >= pos && m.offset + m.length <= end)
          .map((m) => ({ start: m.offset - pos, end: m.offset - pos + m.length, options: (m.replacements || []).map((x) => x.value).filter(Boolean) })));
        pos = end + SEP.length;
      }
    } finally {
      clearTimeout(timer);
    }
  }
  return texts.map((t) => cache.get(t));
}

function rank(text, options) {
  const base = text.toLowerCase();
  return options
    .map((o, i) => ({ o, i, d: distance(base, o.toLowerCase()) }))
    .sort((x, y) => x.d - y.d || x.i - y.i)
    .map((x) => x.o);
}

function judge({ text, hint, known }, errors, hintErrors) {
  const hintDiffers = !!hint && plain(hint) !== plain(text);
  const hintValid = hintDiffers && (!hintErrors || !hintErrors.length);
  const withHint = hintValid ? [hint] : [];

  if (!errors) { // LanguageTool unavailable
    if (known) return hintValid ? { status: 'maybe', suggestions: withHint } : { status: 'ok', suggestions: [] };
    return hintValid ? { status: 'wrong', suggestions: withHint } : { status: 'unknown', suggestions: [] };
  }
  if (errors.length && !known) {
    let options;
    if (/\s/.test(text)) { // phrase: fix every misspelled part
      let fixed = text;
      for (const e of [...errors].sort((a, b) => b.start - a.start)) {
        const best = rank(text.slice(e.start, e.end), e.options)[0];
        if (best) fixed = fixed.slice(0, e.start) + best + fixed.slice(e.end);
      }
      options = fixed !== text ? [fixed] : [];
    } else {
      options = rank(text, errors.flatMap((e) => e.options));
    }
    return { status: 'wrong', suggestions: [...new Set([...withHint, ...options])].slice(0, 4) };
  }
  return hintValid ? { status: 'maybe', suggestions: withHint } : { status: 'ok', suggestions: [] };
}

/**
 * Checks several words/phrases with a single request.
 * items: [{ text, hint, known }]  ->  [{ status, suggestions }]
 */
export async function checkMany(items) {
  const texts = items.flatMap((i) => (i.hint && plain(i.hint) !== plain(i.text) ? [i.text, i.hint] : [i.text]));
  let results = null;
  try { results = await languageTool(texts); } catch {}
  const errorsOf = (t) => (results ? results[texts.indexOf(t)] : null);
  return items.map((i) => judge(i, errorsOf(i.text), i.hint ? errorsOf(i.hint) : null));
}

export const checkSpelling = async (item) => (await checkMany([item]))[0];
