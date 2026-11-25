/**
 * Token counters for the benchmark.
 *
 * - `heuristic`: the built-in estimate (src/tokens.ts) and the default.
 * - `o200k`: exact for the o200k_base encoding (the GPT-4o, GPT-4.1 and GPT-5 families; assumed, not confirmed,
 *   for GPT-6). Needs the optional `gpt-tokenizer` package: `npm install --no-save gpt-tokenizer`.
 * - `claude-estimate`: the o200k_base count times CLAUDE_FACTOR. An OpenAI tokenizer undercounts Claude tokens
 *   (Anthropic's own guidance: roughly 15-20% on typical text, more on code), so this is an estimate, not a
 *   measurement. Exact Claude counts need Anthropic's count_tokens endpoint, which the benchmark never calls.
 *
 * The engine enforces `budget_tokens` in the units of the counter it is given, so a run under another counter
 * re-runs the whole benchmark rather than rescaling the totals of another run.
 */
import { defaultCounter, type TokenCounter } from '../src/tokens.js';

export const CLAUDE_FACTOR = 1.2;
export const COUNTERS = ['heuristic', 'o200k', 'claude-estimate'] as const;
export type CounterName = (typeof COUNTERS)[number];

async function loadO200k(): Promise<(text: string) => number> {
  try {
    const spec = 'gpt-tokenizer/encoding/o200k_base';
    const mod = (await import(spec)) as { encode?: (text: string) => number[] };
    const encode = mod.encode;
    if (typeof encode === 'function') return (text) => encode(text).length;
  } catch {
    // fall through to the message below
  }
  throw new Error('gpt-tokenizer is not installed. Run: npm install --no-save gpt-tokenizer');
}

export async function makeCounter(name: CounterName): Promise<TokenCounter> {
  if (name === 'heuristic') return defaultCounter;
  const encode = await loadO200k();
  if (name === 'o200k') return { method: 'o200k_base', count: encode };
  return { method: `o200k_base x ${CLAUDE_FACTOR} (estimate)`, count: (text) => Math.round(encode(text) * CLAUDE_FACTOR) };
}
