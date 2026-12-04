const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const startsLatin = (s: string) => /^\p{Script=Latin}/u.test(s);
const endsLatin = (s: string) => /\p{Script=Latin}$/u.test(s);

export interface TextPart {
  text: string;
  match: boolean;
}

/** Single English words also match common inflections: run -> runs/running, make -> making, study -> studied. */
function termPattern(term: string) {
  const pre = startsLatin(term) ? '(?<![\\p{Script=Latin}])' : '';
  const post = endsLatin(term) ? '(?![\\p{Script=Latin}])' : '';
  if (/\s/.test(term) || term.length < 3 || !/^[a-zA-Z]+$/.test(term)) {
    return `${pre}${escapeRe(term).replace(/\s+/g, '\\s+')}${post}`;
  }
  const forms = [escapeRe(term) + '(?:s|es|ed|d|ing|er|est)?'];
  if (term.endsWith('e')) forms.push(escapeRe(term.slice(0, -1)) + '(?:ing|ed|er|est)');
  if (term.endsWith('y')) forms.push(escapeRe(term.slice(0, -1)) + '(?:ies|ied|ier|iest)');
  // Doubled final consonant: run -> running, stop -> stopped.
  if (/[^aeiou][aeiou][bdgklmnprt]$/.test(term)) forms.push(escapeRe(term + term.slice(-1)) + '(?:ing|ed|er|est)');
  return `${pre}(?:${forms.join('|')})${post}`;
}

export function splitByTerms(text: string, terms: (string | null | undefined)[]): TextPart[] {
  const patterns = [...new Set(terms.filter((t): t is string => !!t && t.trim().length > 0).map((t) => t.trim()))]
    .sort((a, b) => b.length - a.length)
    .map(termPattern);
  if (!patterns.length) return [{ text, match: false }];
  const re = new RegExp(`(${patterns.join('|')})`, 'giu');
  return text
    .split(re)
    .map((part, i) => ({ text: part, match: i % 2 === 1 }))
    .filter((part) => part.text.length > 0);
}

/** Returns parts for cloze deletion if terms cleanly match a sub-span (< 85% of sentence), otherwise null. */
export function clozeMatch(text: string, terms: (string | null | undefined)[]): TextPart[] | null {
  const parts = splitByTerms(text, terms);
  const matchedLen = parts.reduce((sum, p) => sum + (p.match ? p.text.length : 0), 0);
  if (matchedLen === 0 || matchedLen / Math.max(text.trim().length, 1) >= 0.85) return null;
  return parts;
}

/** Renders `text` with every occurrence of any `terms` wrapped in a marker highlight. */
export function Highlight({ text, terms }: { text: string; terms: (string | null | undefined)[] }) {
  const parts = splitByTerms(text, terms);
  return (
    <>
      {parts.map((part, i) => (part.match ? <mark key={i} className="hl">{part.text}</mark> : part.text))}
    </>
  );
}
