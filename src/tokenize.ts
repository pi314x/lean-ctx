/**
 * Identifier-aware tokenization for code search. Both the index and the query go through here,
 * so `getUserById`, `get_user_by_id`, `get-user-by-id` and "get user by id" meet in the middle.
 */

const WORD = /[A-Za-z_$][A-Za-z0-9_$]*(?:-[A-Za-z0-9_$]+)*|[0-9]+/g;
const PART = /[A-Z]+(?![a-z])|[A-Z]?[a-z]+|[0-9]+/g;
const MAX_TOKEN = 40;

/** `getHTTPResponse2` → `get`, `http`, `response`, `2`; `max_retries` → `max`, `retries`. */
export function splitIdentifier(word: string): string[] {
  const parts: string[] = [];
  for (const piece of word.split(/[_$\-.]+/)) {
    PART.lastIndex = 0;
    for (let match = PART.exec(piece); match !== null; match = PART.exec(piece)) parts.push(match[0].toLowerCase());
  }
  return parts;
}

/** A light suffix stripper: plural and the common verb endings. Good enough to make `tokens` meet `token`. */
export function stem(word: string): string {
  if (word.length <= 3 || /\d/.test(word)) return word;
  if (word.endsWith('ies') && word.length > 4) return `${word.slice(0, -3)}y`;
  if (word.endsWith('sses')) return word.slice(0, -2);
  if (/(?:ch|sh|x|z)es$/.test(word)) return word.slice(0, -2);
  if (word.endsWith('s') && !word.endsWith('ss') && !word.endsWith('us') && !word.endsWith('is')) return word.slice(0, -1);
  if (word.endsWith('ing') && word.length > 5) return word.slice(0, -3);
  if (word.endsWith('ure') && word.length > 6) return word.slice(0, -3);
  if (word.endsWith('ed') && word.length > 4) return word.slice(0, -2);
  return word;
}

/** The compound form of an identifier: lowercase letters and digits only (`max_retries` → `maxretries`). */
export const compound = (word: string): string => word.replace(/[^A-Za-z0-9]/g, '').toLowerCase();

/** Tokens for the full-text index: each identifier, its parts, and the stems of both. */
export function indexTokens(text: string): string[] {
  const out: string[] = [];
  WORD.lastIndex = 0;
  for (let match = WORD.exec(text); match !== null; match = WORD.exec(text)) {
    const word = match[0];
    const whole = compound(word);
    if (whole === '' || whole.length > MAX_TOKEN) continue;
    out.push(whole);
    const parts = splitIdentifier(word);
    if (parts.length > 1) {
      for (const part of parts) {
        out.push(part);
        const stemmed = stem(part);
        if (stemmed !== part) out.push(stemmed);
      }
    } else {
      const stemmed = stem(whole);
      if (stemmed !== whole) out.push(stemmed);
    }
  }
  return out;
}

/**
 * Words dropped from natural-language queries. Deliberately small: anything that is also a common
 * identifier (get, set, new, list, map, find, filter, key, value, type, error, test, data, name ...) stays.
 */
const STOPWORDS = new Set([
  'a', 'an', 'the', 'of', 'to', 'and', 'or', 'is', 'are', 'was', 'were', 'be', 'been', 'being', 'am',
  'where', 'what', 'which', 'who', 'whom', 'whose', 'why', 'how', 'when', 'does', 'do', 'did', 'done',
  'that', 'this', 'these', 'those', 'it', 'its', 'in', 'on', 'at', 'by', 'with', 'from', 'as', 'into', 'onto',
  'i', 'we', 'you', 'me', 'my', 'our', 'your', 'us', 'can', 'should', 'would', 'could', 'will', 'shall', 'may', 'might',
  'there', 'here', 'about', 'some', 'any', 'all', 'each', 'so', 'than', 'then', 'them', 'they', 'their',
  'implemented', 'implement', 'implementation', 'defined', 'define', 'definition', 'located', 'happens', 'happen',
  'code', 'logic', 'responsible', 'handles', 'handled', 'gets', 'gotten', 'which', 'whether', 'via', 'also', 'used', 'uses', 'using'
]);

export interface QueryTerm {
  /** The word as typed, for display. */
  word: string;
  /** Alternatives any of which satisfies the term (compound form, stem). */
  forms: string[];
  /** Identifier parts; all of them present also satisfy the term. */
  parts: string[];
}

/** Turns a query (natural language or identifiers) into terms. Stopwords are dropped unless nothing else is left. */
export function parseQuery(query: string): QueryTerm[] {
  const terms: QueryTerm[] = [];
  const seen = new Set<string>();
  const all: QueryTerm[] = [];
  WORD.lastIndex = 0;
  for (let match = WORD.exec(query); match !== null; match = WORD.exec(query)) {
    const word = match[0];
    const whole = compound(word);
    if (whole === '' || whole.length > MAX_TOKEN || seen.has(whole)) continue;
    seen.add(whole);
    const parts = splitIdentifier(word);
    const forms = [...new Set([whole, stem(whole)])];
    const term: QueryTerm = { word, forms, parts: parts.length > 1 ? parts : [] };
    all.push(term);
    const isIdentifier = parts.length > 1 || /[A-Z_]/.test(word.slice(1));
    if (isIdentifier || !STOPWORDS.has(whole)) terms.push(term);
  }
  return terms.length > 0 ? terms : all;
}

/** Every token a term can match in the index, for the OR query. */
export function termTokens(term: QueryTerm): string[] {
  const tokens = new Set(term.forms);
  for (const part of term.parts) {
    tokens.add(part);
    tokens.add(stem(part));
  }
  return [...tokens];
}

/** True when a token set satisfies a term: one of its forms, or all of its identifier parts. */
export function termMatches(term: QueryTerm, tokens: ReadonlySet<string>): boolean {
  if (term.forms.some((form) => tokens.has(form))) return true;
  return term.parts.length > 1 && term.parts.every((part) => tokens.has(part) || tokens.has(stem(part)));
}
