import { indexTokens } from './tokenize.js';

export const numbered = (lines: string[], first: number): string[] => lines.map((line, i) => `${first + i}: ${line}`);

export const fmt = (n: number): string => Math.round(n).toLocaleString('en-US');

const COMMENT_OR_DECORATOR = /^\s*(?:\/\/|\/\*|\*|#(?!\[)|@\w|--|"""|''')/;

/**
 * The lines of a chunk worth showing for a query: the declaration line, the lines that mention query terms
 * (most first), and the lines right after the declaration as filler, at most `maxLines`, in file order.
 * Gaps become `… N lines …`; common indentation is removed.
 */
export function snippet(lines: string[], first: number, queryTokens: ReadonlySet<string>, maxLines: number): string[] {
  const nonBlank = lines.map((line, i) => ({ line, i })).filter(({ line }) => line.trim() !== '');
  if (nonBlank.length === 0) return [];
  const signature = nonBlank.find(({ line }) => !COMMENT_OR_DECORATOR.test(line)) ?? (nonBlank[0] as { i: number });
  const chosen = new Set<number>([signature.i]);
  const scored = nonBlank
    .filter(({ i }) => i !== signature.i)
    .map(({ line, i }) => {
      const tokens = new Set(indexTokens(line));
      let score = 0;
      for (const token of queryTokens) if (tokens.has(token)) score += 1;
      return { i, score };
    })
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score || a.i - b.i);
  for (const s of scored) {
    if (chosen.size >= maxLines) break;
    chosen.add(s.i);
  }
  for (const { i } of nonBlank) {
    if (chosen.size >= maxLines) break;
    if (i > signature.i && i <= signature.i + maxLines) chosen.add(i);
  }
  const picked = [...chosen].sort((a, b) => a - b);
  const indent = Math.min(...picked.map((i) => (/^[ \t]*/.exec(lines[i] as string)?.[0].length ?? 0)));
  const out: string[] = [];
  let previous = -1;
  for (const i of picked) {
    if (previous >= 0 && i > previous + 1) {
      const skipped = i - previous - 1;
      out.push(`  … ${skipped} line${skipped === 1 ? '' : 's'} …`);
    }
    let text = (lines[i] as string).slice(indent).trimEnd();
    if (text.length > 160) text = `${text.slice(0, 157)}...`;
    out.push(`${first + i}: ${text}`);
    previous = i;
  }
  const lastShown = previous;
  const lastNonBlank = (nonBlank[nonBlank.length - 1] as { i: number }).i;
  if (lastShown < lastNonBlank) {
    const skipped = lastNonBlank - lastShown;
    out.push(`  … ${skipped} more line${skipped === 1 ? '' : 's'} to ${first + lastNonBlank} …`);
  }
  return out;
}
