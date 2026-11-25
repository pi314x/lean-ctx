import type { Lang } from './lang.js';

/**
 * Blanks out comments and the contents of string literals (newlines and quote characters stay),
 * so the brace tracker and the declaration rules never see a `{` or a `function` inside a string or comment.
 * Regex-based languages scanning is an approximation; this is what keeps it from being a bad one.
 */
export function maskCode(text: string, lang: Lang): string {
  const out = text.split('');
  const n = text.length;
  const hashComments = lang === 'python' || lang === 'yaml' || lang === 'toml';
  const slashComments = lang !== 'python' && lang !== 'yaml' && lang !== 'toml';
  const jsLike = lang === 'ts' || lang === 'js';
  const tripleQuotes = lang === 'python' || lang === 'java' || lang === 'csharp' || lang === 'kotlin';
  const blank = (from: number, to: number): void => {
    for (let k = from; k < to && k < n; k += 1) if (out[k] !== '\n' && out[k] !== '\r') out[k] = ' ';
  };
  let lastSignificant = '';
  let i = 0;
  while (i < n) {
    const c = text[i] as string;
    const next = text[i + 1] ?? '';
    if (slashComments && c === '/' && next === '/') {
      const end = text.indexOf('\n', i);
      const stop = end < 0 ? n : end;
      blank(i, stop);
      i = stop;
      continue;
    }
    if (slashComments && c === '/' && next === '*') {
      const end = text.indexOf('*/', i + 2);
      const stop = end < 0 ? n : end + 2;
      blank(i, stop);
      i = stop;
      continue;
    }
    if (hashComments && c === '#') {
      const end = text.indexOf('\n', i);
      const stop = end < 0 ? n : end;
      blank(i, stop);
      i = stop;
      continue;
    }
    if (tripleQuotes && (c === '"' || (lang === 'python' && c === "'")) && text.startsWith(c.repeat(3), i)) {
      const end = text.indexOf(c.repeat(3), i + 3);
      const stop = end < 0 ? n : end + 3;
      blank(i + 3, stop - 3);
      i = stop;
      lastSignificant = c;
      continue;
    }
    if (lang === 'csharp' && c === '@' && next === '"') {
      let k = i + 2;
      while (k < n) {
        if (text[k] === '"' && text[k + 1] === '"') k += 2;
        else if (text[k] === '"') break;
        else k += 1;
      }
      blank(i + 2, k);
      i = k + 1;
      lastSignificant = '"';
      continue;
    }
    if (lang === 'rust' && c === 'r' && (next === '"' || next === '#') && !/[A-Za-z0-9_]/.test(text[i - 1] ?? '')) {
      const raw = /^r(#*)"/.exec(text.slice(i, i + 12));
      if (raw) {
        const close = `"${raw[1] ?? ''}`;
        const end = text.indexOf(close, i + raw[0].length);
        const stop = end < 0 ? n : end + close.length;
        blank(i + raw[0].length, stop - close.length);
        i = stop;
        lastSignificant = '"';
        continue;
      }
    }
    if (c === '`' && (jsLike || lang === 'go' || lang === 'kotlin')) {
      let k = i + 1;
      while (k < n && text[k] !== '`') k += text[k] === '\\' && jsLike ? 2 : 1;
      blank(i + 1, k);
      i = k + 1;
      lastSignificant = '`';
      continue;
    }
    if (c === '"' || c === "'") {
      if (c === "'" && lang === 'rust' && !/^'(?:\\.[^']{0,8}|[^\\'])'/.test(text.slice(i, i + 12))) {
        i += 1; // a lifetime such as 'a, not a character literal
        continue;
      }
      let k = i + 1;
      while (k < n && text[k] !== c && text[k] !== '\n') k += text[k] === '\\' ? 2 : 1;
      blank(i + 1, k);
      i = k + 1;
      lastSignificant = c;
      continue;
    }
    if (jsLike && c === '/' && (lastSignificant === '' || '(,=:[!&|?{};+-*%<>~^'.includes(lastSignificant) || /\b(?:return|typeof|case|in|of)\s*$/.test(text.slice(Math.max(0, i - 8), i)))) {
      let k = i + 1;
      let inClass = false;
      while (k < n && text[k] !== '\n') {
        const d = text[k];
        if (d === '\\') k += 2;
        else {
          if (d === '[') inClass = true;
          else if (d === ']') inClass = false;
          else if (d === '/' && !inClass) break;
          k += 1;
        }
      }
      if (k < n && text[k] === '/') {
        blank(i + 1, k);
        i = k + 1;
        lastSignificant = '/';
        continue;
      }
    }
    if (c !== ' ' && c !== '\t' && c !== '\n' && c !== '\r') lastSignificant = c;
    i += 1;
  }
  return out.join('');
}
