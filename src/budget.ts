import type { TokenCounter } from './tokens.js';

export const MIN_BUDGET = 64;
export const MAX_BUDGET = 50_000;

export const elided = (count: number): string => `… ${count} line${count === 1 ? '' : 's'} elided …`;

/**
 * The last line of defence: whatever a tool built, the text that leaves the server fits `budget`.
 * Cuts whole lines from the end and says so.
 */
export function enforceBudget(text: string, budget: number, counter: TokenCounter): string {
  if (counter.count(text) <= budget) return text;
  const lines = text.split('\n');
  const note = (dropped: number): string => `… ${dropped} more line${dropped === 1 ? '' : 's'} cut to fit budget_tokens=${budget} …`;
  let low = 0;
  let high = lines.length;
  // Binary search for the most lines that fit together with the note.
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    const candidate = [...lines.slice(0, mid), note(lines.length - mid)].join('\n');
    if (counter.count(candidate) <= budget) low = mid;
    else high = mid - 1;
  }
  if (low > 0) return [...lines.slice(0, low), note(lines.length - low)].join('\n');
  const short = `… cut to fit budget_tokens=${budget} …`;
  if (counter.count(short) <= budget) {
    // Not even one line fits next to the note: keep a prefix of the first line.
    const first = lines[0] ?? '';
    let keep = first.length;
    while (keep > 0 && counter.count(`${first.slice(0, keep)}\n${short}`) > budget) keep = Math.floor(keep * 0.8);
    return keep > 0 ? `${first.slice(0, keep)}\n${short}` : short;
  }
  return '';
}

/** Keep the first lines that fit `budget`, then a marker for the rest. Never exceeds `budget`. */
export function takeLines(lines: string[], budget: number, counter: TokenCounter): { text: string; kept: number } {
  let used = 0;
  let kept = 0;
  const reserve = counter.count(elided(lines.length)) + 1;
  for (const line of lines) {
    const cost = counter.count(line) + 1;
    if (used + cost + (kept + 1 < lines.length ? reserve : 0) > budget) break;
    used += cost;
    kept += 1;
  }
  const head = lines.slice(0, kept);
  if (kept < lines.length) head.push(elided(lines.length - kept));
  return { text: enforceBudget(head.join('\n'), budget, counter), kept };
}
