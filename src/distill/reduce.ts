import type { TokenCounter } from '../tokens.js';
import { enforceBudget } from '../budget.js';
import { cleanOutput } from './ansi.js';
import { summarize } from './formats.js';

export interface Distilled {
  text: string;
  format: string;
  rawLines: number;
  keptLines: number;
}

const ERROR = /\b(?:error|errors|err!|failed|failure|failures|failing|fail|fatal|panic|panicked|exception|traceback|assertionerror|assertion|segmentation fault|unhandled|uncaught|cannot find|undefined reference|no such file|permission denied|refused|timed out|aborted)\b|✗|✖|×|❌|\bFAIL\b|\bERR!/i;
const NOT_ERROR = /^\s*(?:✓|√|✔|PASS\b|ok\b|passed\b)|\b0 (?:errors?|failed|failures?)\b|\bno errors?\b|\berrors?: 0\b|\bfailed: 0\b/i;
const WARN = /\bwarn(?:ing)?s?\b|⚠|\bdeprecated\b/i;
const FRAME = /^\s+at\s|^\s*File ".*", line \d+|^\s*\d+\s*\|\s|^\s*>\s*\d+\s*\||^\s*\|\s|^\s*\^+~*\s*$|^\s*(?:Expected|Received|expected|received|actual|Actual|Difference|- Expected|\+ Received)\b|^\s*[-+] |^\s*❯ |^\s+\S+\.(?:ts|js|tsx|jsx|py|go|rs|java|cs|sol):\d+|^\s*-->\s|^\s*= note:|^\s*thread '.*' panicked|^\s*E\s{2,}|^\s*at\s*<|^\s*Caused by:/;
const LIB_FRAME = /node_modules[\\/]|\(node:internal|at node:|<anonymous>|site-packages[\\/]|\/rustc\/|runtime\/(?:panic|proc)\.go/;

const P_SUMMARY_CAP = 0.45;
const P_ERROR = 100;
const P_CONTEXT = 85;
const P_WARN = 55;
const P_TAIL = 50;
const P_HEAD = 45;
const P_LIB = 25;
const P_OTHER = 10;
const HEAD = 6;
const TAIL = 12;
const CONTEXT_AFTER = 14;
const CONTEXT_BEFORE = 2;

/** The comparison key for "the same line again": numbers, times, hashes, ids and paths do not count as differences. */
export function lineTemplate(line: string): string {
  return line
    .replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?/g, 'T')
    .replace(/\b\d{1,2}:\d{2}(?::\d{2})?(?:[.,]\d+)?\b/g, 'T')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, 'U')
    .replace(/\b(?=[0-9a-f]*\d)[0-9a-f]{7,64}\b/gi, 'H')
    .replace(/(?:[A-Za-z]:)?(?:[\w.@~-]*[/\\])+[\w.@~-]+/g, 'P')
    .replace(/\d+(?:\.\d+)?/g, 'N')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Exact-but-for-timestamps key, used for important lines so distinct errors are never folded together. */
const exactKey = (line: string): string =>
  line
    .replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?/g, 'T')
    .replace(/\b\d{1,2}:\d{2}:\d{2}(?:[.,]\d+)?\b/g, 'T')
    .replace(/\(\d+(?:\.\d+)?\s*m?s\)|\b\d+(?:\.\d+)?\s*ms\b/g, 'D')
    .trim();

interface Entry {
  index: number;
  line: string;
  priority: number;
  count: number;
}

const gapMarker = (from: number, to: number): string => `… ${to - from + 1} line${to === from ? '' : 's'} elided (${from}-${to}) …`;

/**
 * Distils command output to fit `budget` tokens. Lines are ranked (errors and their stack frames or code frames,
 * then warnings, the tail, the head, the rest), repeats are folded into `line (xN)`, the best-ranked lines are kept
 * in their original order, and every gap says which raw lines it stands for, so `ctx_expand` can fetch them.
 */
export function distill(raw: string, command: string, budget: number, counter: TokenCounter): Distilled {
  const lines = cleanOutput(raw);
  while (lines.length > 0 && (lines[lines.length - 1] as string).trim() === '') lines.pop();
  const n = lines.length;
  const plain = lines.join('\n');
  if (counter.count(plain) <= budget) return { text: plain, format: 'verbatim', rawLines: n, keptLines: n };
  const formatSummary = summarize(lines, command);

  const priority = new Array<number>(n).fill(P_OTHER);
  for (let i = 0; i < n; i += 1) {
    const line = lines[i] as string;
    if (line.trim() === '') {
      priority[i] = 0;
      continue;
    }
    if (ERROR.test(line) && !NOT_ERROR.test(line)) {
      priority[i] = P_ERROR;
      for (let k = Math.max(0, i - CONTEXT_BEFORE); k < i; k += 1) priority[k] = Math.max(priority[k] as number, lines[k]?.trim() === '' ? 0 : P_CONTEXT - 10);
      let libFrames = 0;
      for (let k = i + 1; k < n && k <= i + CONTEXT_AFTER; k += 1) {
        const next = lines[k] as string;
        if (next.trim() === '') continue;
        if (FRAME.test(next) || /^\s{2,}\S/.test(next)) {
          const lib = LIB_FRAME.test(next);
          if (lib) libFrames += 1;
          priority[k] = Math.max(priority[k] as number, lib ? (libFrames <= 1 ? P_CONTEXT - 20 : P_LIB) : P_CONTEXT);
        } else break;
      }
    } else if (WARN.test(line)) {
      priority[i] = Math.max(priority[i] as number, P_WARN);
    }
  }
  for (let i = 0; i < Math.min(HEAD, n); i += 1) priority[i] = Math.max(priority[i] as number, (lines[i] as string).trim() === '' ? 0 : P_HEAD);
  for (let i = Math.max(0, n - TAIL); i < n; i += 1) priority[i] = Math.max(priority[i] as number, (lines[i] as string).trim() === '' ? 0 : P_TAIL);
  formatSummary?.priorities?.forEach((p, i) => {
    if ((priority[i] as number) < P_ERROR || p > (priority[i] as number)) priority[i] = p;
  });

  // Fold repeats: important lines only when identical (but for times), the rest by template.
  const entries: Entry[] = [];
  const firstByKey = new Map<string, Entry>();
  for (let i = 0; i < n; i += 1) {
    const line = lines[i] as string;
    const p = priority[i] as number;
    if (line.trim() === '') continue;
    const key = p >= P_CONTEXT - 20 ? `x:${exactKey(line)}` : `t:${lineTemplate(line)}`;
    const first = firstByKey.get(key);
    if (first !== undefined && !(p >= P_CONTEXT && FRAME.test(line) && !LIB_FRAME.test(line))) {
      first.count += 1;
      first.priority = Math.max(first.priority, Math.min(p, P_WARN));
      continue;
    }
    const entry: Entry = { index: i, line, priority: p, count: 1 };
    firstByKey.set(key, entry);
    entries.push(entry);
  }

  const render = (entry: Entry): string => {
    const line = entry.line.length > 400 ? `${entry.line.slice(0, 397)}...` : entry.line;
    return entry.count > 1 ? `${line} (x${entry.count})` : line;
  };

  const header: string[] = [];
  if (formatSummary !== undefined && formatSummary.summary.length > 0) {
    header.push(`[${formatSummary.format} summary]`, ...formatSummary.summary, '[output]');
  }
  let headerText = header.join('\n');
  const summaryCap = Math.floor(budget * P_SUMMARY_CAP);
  if (counter.count(headerText) > summaryCap) headerText = enforceBudget(headerText, summaryCap, counter);
  const headerCost = headerText === '' ? 0 : counter.count(headerText) + 1;

  // Choose entries by priority (then position) while the rendered result, gap markers included, fits.
  const order = [...entries].sort((a, b) => b.priority - a.priority || a.index - b.index);
  const chosen: Entry[] = [];
  const markerCost = counter.count(gapMarker(100000, 199999)) + 1;
  let used = headerCost;
  const indexOf = (entry: Entry): number => {
    let low = 0;
    let high = chosen.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if ((chosen[mid] as Entry).index < entry.index) low = mid + 1;
      else high = mid;
    }
    return low;
  };
  const gapBetween = (a: Entry | undefined, b: Entry | undefined): number => {
    const from = a === undefined ? 0 : a.index + 1;
    const to = b === undefined ? n - 1 : b.index - 1;
    for (let k = from; k <= to; k += 1) if ((lines[k] as string).trim() !== '') return 1;
    return 0;
  };
  used += markerCost; // the first gap marker, when anything at all is left out
  for (const entry of order) {
    if (entry.priority <= 0) break;
    const at = indexOf(entry);
    const before = chosen[at - 1];
    const after = chosen[at];
    const gapsDelta = gapBetween(before, entry) + gapBetween(entry, after) - gapBetween(before, after);
    const cost = counter.count(render(entry)) + 1 + Math.max(0, gapsDelta) * markerCost;
    if (used + cost > budget) {
      if (used + 8 > budget) break;
      continue;
    }
    used += cost;
    chosen.splice(at, 0, entry);
  }

  const out: string[] = headerText === '' ? [] : [headerText];
  let cursor = 0;
  chosen.forEach((entry, k) => {
    if (gapBetween(chosen[k - 1], entry) > 0 && entry.index > cursor) out.push(gapMarker(cursor + 1, entry.index));
    out.push(render(entry));
    cursor = entry.index + 1;
  });
  if (cursor < n && gapBetween(chosen[chosen.length - 1], undefined) > 0) out.push(gapMarker(cursor + 1, n));
  const text = enforceBudget(out.join('\n'), budget, counter);
  return { text, format: formatSummary?.format ?? 'generic', rawLines: n, keptLines: chosen.length };
}
