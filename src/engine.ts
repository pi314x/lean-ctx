import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { z } from 'zod';
import { MAX_BUDGET, MIN_BUDGET, enforceBudget, takeLines } from './budget.js';
import type { Config } from './config.js';
import { cleanOutput } from './distill/ansi.js';
import { distill } from './distill/reduce.js';
import { fmt, numbered, snippet } from './format.js';
import { READ_TOOL_LINE_CAP, type ProjectIndex, type SymbolRow } from './index-db.js';
import { langOf } from './lang.js';
import type { LedgerRecorder } from './ledger.js';
import { PathError } from './paths.js';
import { RunRefused, checkCommand, execute, resolveExecutable, scrubEnv, type RunOutcome } from './runner.js';
import { search } from './search.js';
import { OutputStore } from './store.js';
import { detectStructure, type CodeSymbol } from './symbols.js';
import { termTokens } from './tokenize.js';
import type { TokenCounter } from './tokens.js';

/** Claude Code truncates Bash tool output at 30,000 characters by default; a raw-output baseline never counts more. */
export const BASH_OUTPUT_CHAR_CAP = 30_000;
/** A search baseline reads at most this many whole files: the files of the top-ranked hits. */
export const SEARCH_BASELINE_FILES = 3;

const budget = (fallback: number) => z.number().int().min(MIN_BUDGET).max(MAX_BUDGET).default(fallback).describe(`Hard cap on the tokens returned (estimate; default ${fallback}).`);

export const schemas = {
  ctx_search: z
    .object({
      query: z.string().trim().min(1).max(500).describe('What you are looking for: identifiers, or a short natural-language description.'),
      budget_tokens: budget(1500),
      path_glob: z.string().max(300).optional().describe('Only files matching this glob, e.g. "src/**/*.ts" or "*.py".'),
      max_results: z.number().int().min(1).max(50).default(6).describe('Most results to show (default 6).')
    })
    .strict(),
  ctx_outline: z
    .object({
      path: z.string().min(1).describe('File path relative to the project root.'),
      budget_tokens: budget(2000)
    })
    .strict(),
  ctx_symbol: z
    .object({
      name: z.string().trim().min(1).max(200).describe('Symbol name: "verifyToken", or qualified as "AuthService.login" / "Parser::parse".'),
      path: z.string().optional().describe('Restrict to this file or directory.'),
      budget_tokens: budget(4000),
      force: z.boolean().default(false).describe('Return the body even if it was already returned unchanged in this session.')
    })
    .strict(),
  ctx_read: z
    .object({
      path: z.string().min(1).describe('File path relative to the project root.'),
      start: z.number().int().min(1).optional().describe('First line (1-based).'),
      end: z.number().int().min(1).optional().describe('Last line (inclusive).'),
      budget_tokens: budget(3000),
      force: z.boolean().default(false).describe('Return the lines even if they were already returned unchanged in this session.')
    })
    .strict(),
  ctx_run: z
    .object({
      command: z.string().min(1).describe('Program name only, e.g. "npm", "git", "pytest". No shell syntax.'),
      args: z.array(z.string()).max(200).default([]).describe('Arguments, one per element, e.g. ["test", "--", "auth"].'),
      budget_tokens: budget(800),
      cwd: z.string().optional().describe('Working directory relative to the project root (default: the root).'),
      timeout_ms: z.number().int().min(1000).max(3_600_000).optional().describe('Kill the command after this long.')
    })
    .strict(),
  ctx_expand: z
    .object({
      handle: z.string().min(1).describe('The handle ctx_run printed, e.g. "r3".'),
      grep: z.string().max(500).optional().describe('Regular expression (case-insensitive); returns matching lines with line numbers.'),
      context: z.number().int().min(0).max(10).default(0).describe('Lines of context around each grep match.'),
      start: z.number().int().min(1).optional().describe('First line of a range (1-based).'),
      end: z.number().int().min(1).optional().describe('Last line of a range (inclusive).'),
      tail: z.number().int().min(1).max(5000).optional().describe('The last N lines.'),
      budget_tokens: budget(2000)
    })
    .strict(),
  ctx_stats: z.object({}).strict()
} as const;

export type ToolName = keyof typeof schemas;

export interface ToolResult {
  text: string;
  isError?: boolean;
}

interface Accounted {
  text: string;
  isError?: boolean;
  /** What a plausible agent without lean-context would have paid for the same information (see docs/accounting.md). */
  baseline: number;
}

const hash = (text: string): string => createHash('sha1').update(text).digest('hex');

const symbolCall = (label: string, path: string): string | undefined => {
  const first = label.split(/, | \+more/)[0] ?? '';
  const space = first.indexOf(' ');
  if (space < 0) return undefined;
  const kind = first.slice(0, space);
  if (['module', 'imports', 'section', 'key', 'test'].includes(kind)) return undefined;
  return `ctx_symbol {"name":${JSON.stringify(first.slice(space + 1))},"path":${JSON.stringify(path)}}`;
};

/** All tool behaviour, independent of MCP: each call returns text and is accounted against its naive baseline. */
export class Engine {
  readonly store: OutputStore;
  private readonly session = new Map<string, { calls: number; baseline: number; returned: number }>();
  private readonly seen = new Map<string, string>();

  constructor(
    readonly index: ProjectIndex,
    readonly config: Config,
    readonly counter: TokenCounter,
    private readonly ledger?: LedgerRecorder
  ) {
    this.store = new OutputStore(config.store.maxEntries, config.store.maxBytes);
  }

  async call(name: string, args: unknown, signal?: AbortSignal): Promise<ToolResult> {
    if (!(name in schemas)) return { text: `Unknown tool "${name}". Tools: ${Object.keys(schemas).join(', ')}.`, isError: true };
    const tool = name as ToolName;
    const parsed = schemas[tool].safeParse(args ?? {});
    if (!parsed.success) {
      const issues = parsed.error.issues.map((issue) => `${issue.path.join('.') || 'arguments'}: ${issue.message}`).join('; ');
      return { text: `Invalid arguments for ${tool}: ${issues}.`, isError: true };
    }
    let result: Accounted;
    try {
      result = await this.dispatch(tool, parsed.data as never, signal);
    } catch (error) {
      if (error instanceof PathError || error instanceof RunRefused) return { text: error.message, isError: true };
      throw error;
    }
    if (tool !== 'ctx_stats') {
      const returned = this.counter.count(result.text);
      this.index.recordStat(tool, result.baseline, returned);
      const s = this.session.get(tool) ?? { calls: 0, baseline: 0, returned: 0 };
      s.calls += 1;
      s.baseline += result.baseline;
      s.returned += returned;
      this.session.set(tool, s);
      // A zero baseline is kept: ctx_expand fetches more of an output that ctx_run already counted in full, so it is added cost, and dropping it would put the ledger's saving above ctx_stats.
      this.ledger?.record({ kind: tool, sent: returned, baseline: result.baseline });
    }
    return result.isError === true ? { text: result.text, isError: true } : { text: result.text };
  }

  private async dispatch(tool: ToolName, args: never, signal?: AbortSignal): Promise<Accounted> {
    switch (tool) {
      case 'ctx_search':
        return this.search(args);
      case 'ctx_outline':
        return this.outline(args);
      case 'ctx_symbol':
        return this.symbol(args);
      case 'ctx_read':
        return this.read(args);
      case 'ctx_run':
        return this.run(args, signal);
      case 'ctx_expand':
        return this.expand(args);
      case 'ctx_stats':
        return this.stats();
    }
  }

  /** Same as `Accounted` but with the returned count, for the benchmark and tests. */
  async measure(tool: ToolName, args: unknown): Promise<{ text: string; isError: boolean; baseline: number; returned: number }> {
    const parsed = schemas[tool].safeParse(args ?? {});
    if (!parsed.success) throw new Error(parsed.error.message);
    const result = await this.dispatch(tool, parsed.data as never);
    return { text: result.text, isError: result.isError === true, baseline: result.baseline, returned: this.counter.count(result.text) };
  }

  // ---------------------------------------------------------------- ctx_search

  private async search(args: z.infer<typeof schemas.ctx_search>): Promise<Accounted> {
    this.index.ensureFresh();
    const result = await search(this.index, args.query, { maxResults: args.max_results, ...(args.path_glob !== undefined && { pathGlob: args.path_glob }) });
    if (result.hits.length === 0) {
      const text = enforceBudget(
        `No matches for "${args.query}"${result.terms.length > 0 ? ` (searched: ${result.terms.map((t) => t.word).join(', ')})` : ''}${args.path_glob ? ` in ${args.path_glob}` : ''}. Try other words or an identifier${args.path_glob ? ', or drop path_glob' : ''}.`,
        args.budget_tokens,
        this.counter
      );
      return { text, baseline: this.counter.count(text) };
    }
    const queryTokens = new Set(result.terms.flatMap((term) => termTokens(term)));
    const top = result.hits[0] as (typeof result.hits)[number];
    const expandHint = [symbolCall(top.label, top.path), `ctx_read {"path":${JSON.stringify(top.path)},"start":${top.start},"end":${top.end}}`].filter((s) => s !== undefined).join(' or ');
    const footerFor = (omitted: number): string =>
      `${omitted > 0 ? `${omitted} more result${omitted === 1 ? '' : 's'} omitted (budget); raise budget_tokens or narrow with path_glob.\n` : ''}Expand: ${expandHint}`;
    const header = `${result.hits.length} result${result.hits.length === 1 ? '' : 's'} for "${args.query}" (${result.matched} matching chunk${result.matched === 1 ? '' : 's'})`;
    const reserve = this.counter.count(footerFor(result.hits.length)) + 2;
    const blocks: string[] = [];
    let used = this.counter.count(header) + 1;
    let shown = 0;
    for (const [i, hit] of result.hits.entries()) {
      const head = `${hit.path}:${hit.start}-${hit.end}${hit.label !== '' ? ` ${hit.label}` : ''}${hit.alsoIn.length > 0 ? ` (same text in ${hit.alsoIn.join(', ')})` : ''}`;
      const attempts = [i === 0 ? 8 : i < 3 ? 4 : 2, 2, 0];
      let added = false;
      for (const maxLines of attempts) {
        const block = maxLines === 0 ? head : [head, ...snippet(hit.lines, hit.start, queryTokens, maxLines)].join('\n');
        const cost = this.counter.count(block) + 1;
        if (used + cost + reserve <= args.budget_tokens) {
          blocks.push(block);
          used += cost;
          added = true;
          break;
        }
      }
      if (!added) break;
      shown += 1;
    }
    const omitted = result.hits.length - shown;
    const text = enforceBudget([header.replace(/^\d+ results?/, `${shown} result${shown === 1 ? '' : 's'}`), ...blocks, footerFor(omitted)].join('\n'), args.budget_tokens, this.counter);
    // Baseline: grep, then read the whole files of the top-ranked hits (at most SEARCH_BASELINE_FILES, each capped like the Read tool).
    const files = [...new Set(result.hits.slice(0, Math.max(shown, 1)).map((hit) => hit.path))].slice(0, SEARCH_BASELINE_FILES);
    const baseline = files.reduce((sum, path) => sum + (this.index.file(path)?.readTokens ?? 0), 0);
    return { text, baseline: Math.max(baseline, this.counter.count(text)) };
  }

  // ---------------------------------------------------------------- files

  private readText(path: string): { rel: string; abs: string; text: string } {
    const { abs, rel } = this.index.guard.resolve(path);
    let stat;
    try {
      stat = statSync(abs);
    } catch {
      throw new PathError(`"${rel}" does not exist. Find files with ctx_search (path_glob) or check the spelling.`);
    }
    if (stat.isDirectory()) throw new PathError(`"${rel}" is a directory. Give a file, or use ctx_search with path_glob "${rel}/**".`);
    if (stat.size > 50_000_000) throw new PathError(`"${rel}" is ${fmt(stat.size)} bytes, too large to read.`);
    const text = readFileSync(abs, 'utf8');
    if (text.slice(0, 8000).includes('\0')) throw new PathError(`"${rel}" looks binary; ctx_read reads text files only.`);
    return { rel, abs, text };
  }

  /** What the Read tool would return for the whole file (capped at its 2000-line default). */
  private wholeFileTokens(text: string): number {
    const lines = text.split(/\r?\n/);
    return this.counter.count(lines.length > READ_TOOL_LINE_CAP ? lines.slice(0, READ_TOOL_LINE_CAP).join('\n') : text);
  }

  private outlineText(rel: string, text: string, budgetTokens: number): string {
    const lines = text.split(/\r?\n/);
    const lang = langOf(rel);
    const structure = detectStructure(text, lang);
    const total = this.wholeFileTokens(text);
    const header = `${rel} · ${fmt(lines.length)} lines · ~${fmt(total)} tokens${structure.imports ? ` · ${structure.imports.count} import${structure.imports.count === 1 ? '' : 's'} (lines ${structure.imports.start}-${structure.imports.end})` : ''}`;
    if (structure.symbols.length === 0) {
      const head = takeLines(numbered(lines.slice(0, 30), 1), Math.floor(budgetTokens * 0.8), this.counter).text;
      return enforceBudget(`${header}\nNo declarations detected (${lang}). First lines:\n${head}\nRead more with ctx_read {"path":${JSON.stringify(rel)},"start":31,"end":120}.`, budgetTokens, this.counter);
    }
    const entries: { depth: number; text: string }[] = [];
    const symbols = structure.symbols;
    for (let i = 0; i < symbols.length; i += 1) {
      const s = symbols[i] as CodeSymbol;
      const pad = '  '.repeat(s.depth);
      if (s.kind === 'property') {
        // Consecutive fields of one type collapse into a single line.
        const group: CodeSymbol[] = [s];
        while (i + 1 < symbols.length && (symbols[i + 1] as CodeSymbol).kind === 'property' && (symbols[i + 1] as CodeSymbol).parent === s.parent) group.push(symbols[++i] as CodeSymbol);
        const last = group[group.length - 1] as CodeSymbol;
        entries.push({ depth: s.depth, text: `${pad}${s.line === last.end ? s.line : `${s.line}-${last.end}`}: field${group.length === 1 ? '' : 's'} ${group.map((g) => g.name).join(', ')}` });
        continue;
      }
      const range = s.end > s.line ? `${s.line}-${s.end}` : `${s.line}`;
      entries.push({ depth: s.depth, text: `${pad}${range}: ${s.signature}${s.doc !== undefined ? `  // ${s.doc}` : ''}` });
    }
    const first = symbols.find((s) => !['section', 'key', 'test', 'property'].includes(s.kind)) ?? symbols[0];
    const footer = `Next: ${first !== undefined && !['section', 'key'].includes(first.kind) ? `ctx_symbol {"name":${JSON.stringify(first.name)},"path":${JSON.stringify(rel)}} or ` : ''}ctx_read {"path":${JSON.stringify(rel)},"start":N,"end":M}`;
    for (const maxDepth of [Infinity, 2, 1, 0]) {
      const body = entries.filter((e) => e.depth <= maxDepth).map((e) => e.text);
      const dropped = entries.length - body.length;
      const text = [header, ...body, ...(dropped > 0 ? [`(${dropped} nested declarations hidden to fit budget_tokens=${budgetTokens})`] : []), footer].join('\n');
      if (this.counter.count(text) <= budgetTokens) return text;
    }
    return enforceBudget([header, ...entries.filter((e) => e.depth === 0).map((e) => e.text), footer].join('\n'), budgetTokens, this.counter);
  }

  private outline(args: z.infer<typeof schemas.ctx_outline>): Accounted {
    const { rel, text } = this.readText(args.path);
    return { text: this.outlineText(rel, text, args.budget_tokens), baseline: this.wholeFileTokens(text) };
  }

  private repeatNote(key: string, content: string, what: string, force: boolean): string | undefined {
    if (!this.config.dedupeReads) return undefined;
    const digest = hash(content);
    const before = this.seen.get(key);
    this.seen.set(key, digest);
    if (force || before !== digest) return undefined;
    return `Unchanged since it was returned earlier in this session: ${what} (~${fmt(this.counter.count(content))} tokens). If it is no longer in your context, call again with "force": true.`;
  }

  private read(args: z.infer<typeof schemas.ctx_read>): Accounted {
    const { rel, text: source } = this.readText(args.path);
    const lines = source.split(/\r?\n/);
    if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
    const whole = this.wholeFileTokens(source);
    if (args.start === undefined && args.end === undefined) {
      const body = numbered(lines, 1).join('\n');
      if (this.counter.count(body) > args.budget_tokens) {
        const outlineBudget = Math.max(MIN_BUDGET, args.budget_tokens - 80);
        const outline = this.outlineText(rel, source, outlineBudget);
        const note = `The whole file is ~${fmt(whole)} tokens, over budget_tokens=${args.budget_tokens}, so here is its outline. Read a range with start/end, or one declaration with ctx_symbol.`;
        return { text: enforceBudget(`${note}\n${outline}`, args.budget_tokens, this.counter), baseline: whole };
      }
      const repeat = this.repeatNote(`read:${rel}:all`, body, `${rel} (whole file)`, args.force);
      if (repeat !== undefined) return { text: repeat, baseline: this.counter.count(body) };
      return { text: body, baseline: whole };
    }
    const start = Math.max(1, args.start ?? 1);
    const end = Math.min(lines.length, args.end ?? Math.min(lines.length, start + 199));
    if (start > lines.length) {
      return { text: `${rel} has ${lines.length} lines; start=${start} is past the end.`, isError: true, baseline: 0 };
    }
    if (end < start) return { text: `end (${end}) is before start (${start}).`, isError: true, baseline: 0 };
    const slice = numbered(lines.slice(start - 1, end), start);
    const full = slice.join('\n');
    const repeat = this.repeatNote(`read:${rel}:${start}-${end}`, full, `${rel}:${start}-${end}`, args.force);
    if (repeat !== undefined) return { text: repeat, baseline: this.counter.count(full) };
    const header = `${rel}:${start}-${end} of ${lines.length}`;
    if (this.counter.count(full) + this.counter.count(header) + 1 <= args.budget_tokens) {
      const text = `${header}\n${full}`;
      return { text, baseline: this.counter.count(text) };
    }
    const hintReserve = 40;
    const { text: body, kept } = takeLines(slice, args.budget_tokens - this.counter.count(header) - hintReserve, this.counter);
    const text = enforceBudget(`${header}\n${body}\nContinue with ctx_read {"path":${JSON.stringify(rel)},"start":${start + kept},"end":${end}}`, args.budget_tokens, this.counter);
    // The range was cut to the budget: nothing was saved, the rest simply was not sent.
    return { text, baseline: this.counter.count(text) };
  }

  // ---------------------------------------------------------------- ctx_symbol

  private symbol(args: z.infer<typeof schemas.ctx_symbol>): Accounted {
    this.index.ensureFresh();
    const parts = args.name.split(/::|\.|#/).filter((p) => p !== '');
    const member = parts[parts.length - 1] ?? args.name;
    const qualifier = parts.length > 1 ? parts[parts.length - 2] : undefined;
    let scope: string | undefined;
    if (args.path !== undefined) scope = this.index.guard.resolve(args.path).rel;
    const inScope = (path: string): boolean => scope === undefined || scope === '.' || path === scope || path.startsWith(`${scope}/`);

    let rows = this.index.symbolsNamed(member).filter((row) => inScope(row.path));
    if (rows.length > 0) {
      this.index.verify(new Set(rows.map((row) => row.path)));
      rows = this.index.symbolsNamed(member).filter((row) => inScope(row.path));
    }
    // A file the index skips (ignored, too large) can still be asked for by path.
    if (rows.length === 0 && scope !== undefined && scope !== '.') {
      try {
        const { rel, text } = this.readText(scope);
        rows = detectStructure(text, langOf(rel))
          .symbols.filter((s) => s.name.toLowerCase() === member.toLowerCase())
          .map((s) => ({ path: rel, name: s.name, kind: s.kind, parent: s.parent ?? null, start: s.start, line: s.line, end: s.end, signature: s.signature }));
      } catch (error) {
        if (!(error instanceof PathError)) throw error;
      }
    }
    if (qualifier !== undefined) {
      const qualified = rows.filter((row) => row.parent !== null && row.parent.toLowerCase().replace(/<.*$/, '') === qualifier.toLowerCase());
      if (qualified.length > 0) rows = qualified;
    }
    const code = rows.filter((row) => !['section', 'key', 'test'].includes(row.kind));
    if (code.length > 0) rows = code;
    if (rows.length > 1) {
      const exact = rows.filter((row) => row.name === member);
      if (exact.length > 0 && exact.length < rows.length) rows = exact;
    }
    if (rows.length > 1) {
      // Overload signatures and their implementation sit next to each other: treat them as one.
      const sorted = [...rows].sort((a, b) => (a.path === b.path ? a.start - b.start : a.path < b.path ? -1 : 1));
      const groups: SymbolRow[] = [];
      for (const row of sorted) {
        const last = groups[groups.length - 1];
        if (last !== undefined && last.path === row.path && last.parent === row.parent && row.start <= last.end + 2) last.end = Math.max(last.end, row.end);
        else groups.push({ ...row });
      }
      rows = groups;
    }
    if (rows.length === 0) {
      let similar = this.index.symbolsLike(member, 8);
      for (let length = member.length - 1; similar.length === 0 && length >= 4; length -= 1) similar = this.index.symbolsLike(member.slice(0, length), 8);
      const text = enforceBudget(
        `No symbol named "${args.name}"${scope !== undefined ? ` in ${scope}` : ''}.${similar.length > 0 ? ` Similar: ${similar.map((s) => `${s.parent !== null ? `${s.parent}.` : ''}${s.name} (${s.path}:${s.line})`).join(', ')}.` : ''} Try ctx_search with a description.`,
        args.budget_tokens,
        this.counter
      );
      return { text, baseline: this.counter.count(text) };
    }
    if (rows.length > 1) {
      const list = rows.slice(0, 20).map((row) => `${row.path}:${row.start}-${row.end} ${row.kind} ${row.parent !== null ? `${row.parent}.` : ''}${row.name}: ${row.signature}`);
      const first = rows[0] as SymbolRow;
      const text = enforceBudget(
        [`${rows.length} symbols named "${args.name}":`, ...list, ...(rows.length > 20 ? [`… and ${rows.length - 20} more`] : []), `Pick one: ctx_symbol {"name":${JSON.stringify(first.parent !== null ? `${first.parent}.${first.name}` : first.name)},"path":${JSON.stringify(first.path)}}`].join('\n'),
        args.budget_tokens,
        this.counter
      );
      return { text, baseline: this.counter.count(text) };
    }
    const row = rows[0] as SymbolRow;
    const { text: fileText } = this.readText(row.path);
    const lines = fileText.split(/\r?\n/);
    const body = numbered(lines.slice(row.start - 1, row.end), row.start);
    const title = `${row.path}:${row.start}-${row.end} ${row.kind} ${row.parent !== null ? `${row.parent}.` : ''}${row.name}`;
    const full = [title, ...body].join('\n');
    const whole = this.wholeFileTokens(fileText);
    const repeat = this.repeatNote(`symbol:${row.path}:${row.start}-${row.end}`, full, title, args.force);
    if (repeat !== undefined) return { text: repeat, baseline: this.counter.count(full) };
    if (this.counter.count(full) <= args.budget_tokens) return { text: full, baseline: Math.max(whole, this.counter.count(full)) };
    // Too long: the head (signature and start of the body) and the tail, with the gap marked.
    const hint = `The middle is elided; read it with ctx_read {"path":${JSON.stringify(row.path)},"start":N,"end":M}.`;
    const room = args.budget_tokens - this.counter.count(title) - this.counter.count(hint) - 20;
    const head = takeLines(body, Math.floor(room * 0.7), this.counter);
    const tailLines: string[] = [];
    let tailCost = 0;
    for (let k = body.length - 1; k >= head.kept; k -= 1) {
      const cost = this.counter.count(body[k] as string) + 1;
      if (tailCost + cost > room * 0.28) break;
      tailCost += cost;
      tailLines.unshift(body[k] as string);
    }
    const headLines = body.slice(0, head.kept);
    const missing = body.length - headLines.length - tailLines.length;
    const text = enforceBudget([title, ...headLines, ...(missing > 0 ? [`… ${missing} lines elided (${row.start + headLines.length}-${row.start + headLines.length + missing - 1}) …`] : []), ...tailLines, hint].join('\n'), args.budget_tokens, this.counter);
    return { text, baseline: Math.max(whole, this.counter.count(text)) };
  }

  // ---------------------------------------------------------------- ctx_run / ctx_expand

  private async run(args: z.infer<typeof schemas.ctx_run>, signal?: AbortSignal): Promise<Accounted> {
    const cwd = this.index.guard.resolve(args.cwd ?? '.');
    try {
      if (!statSync(cwd.abs).isDirectory()) throw new PathError(`cwd "${cwd.rel}" is not a directory.`);
    } catch (error) {
      if (error instanceof PathError) throw error;
      throw new PathError(`cwd "${cwd.rel}" does not exist.`);
    }
    checkCommand(this.config.run.allow, args.command, args.args, cwd.abs, this.index.guard);
    const env = scrubEnv(process.env, this.config.run.env);
    const exe = resolveExecutable(args.command, this.index.root, env, args.args);
    const outcome = await execute(exe, args.args, {
      cwd: cwd.abs,
      env,
      timeoutMs: args.timeout_ms ?? this.config.run.timeoutMs,
      maxOutputBytes: this.config.run.maxOutputBytes,
      ...(signal !== undefined && { signal })
    });
    return this.present([args.command, ...args.args].join(' '), outcome, args.budget_tokens, args.timeout_ms ?? this.config.run.timeoutMs);
  }

  /** Stores the full output under a handle and returns the distilled view, header and expand hint included. */
  private present(commandLine: string, outcome: RunOutcome, budgetTokens: number, timeoutMs: number): Accounted {
    const lines = cleanOutput(outcome.output);
    while (lines.length > 0 && (lines[lines.length - 1] as string).trim() === '') lines.pop();
    const entry = this.store.put(commandLine, outcome.exitCode, lines);
    const plain = lines.join('\n');
    const rawTokens = this.counter.count(plain);
    const status = outcome.timedOut ? `killed after ${fmt(timeoutMs)} ms timeout` : outcome.exitCode === null ? `ended by ${outcome.signal ?? 'signal'}` : `exit ${outcome.exitCode}`;
    const header = `$ ${commandLine} → ${status} · ${(outcome.ms / 1000).toFixed(1)}s · ${fmt(lines.length)} lines, ~${fmt(rawTokens)} tokens raw · handle ${entry.handle}${outcome.truncated ? ` · output capped at ${fmt(this.config.run.maxOutputBytes)} bytes` : ''}`;
    const footer = `More: ctx_expand {"handle":"${entry.handle}","grep":"<regex>"} or {"handle":"${entry.handle}","start":N,"end":M} or {"handle":"${entry.handle}","tail":50}`;
    const room = budgetTokens - this.counter.count(header) - this.counter.count(footer) - 2;
    const distilled = distill(plain, commandLine, Math.max(MIN_BUDGET / 2, room), this.counter);
    const parts = [header, distilled.text];
    if (distilled.format !== 'verbatim') parts.push(footer);
    const text = enforceBudget(parts.join('\n'), budgetTokens, this.counter);
    // Baseline: the raw output as a Bash tool would have shown it (capped like Claude Code's Bash tool).
    return { text, baseline: this.counter.count(plain.length > BASH_OUTPUT_CHAR_CAP ? plain.slice(0, BASH_OUTPUT_CHAR_CAP) : plain) };
  }

  /** Distils an output that was produced elsewhere, exactly as ctx_run would (used by the benchmark). */
  replay(commandLine: string, output: string, exitCode: number, budgetTokens = 800): { text: string; baseline: number; returned: number; handle: string } {
    const result = this.present(commandLine, { exitCode, signal: null, output, bytes: output.length, truncated: false, timedOut: false, ms: 0 }, budgetTokens, this.config.run.timeoutMs);
    return { text: result.text, baseline: result.baseline, returned: this.counter.count(result.text), handle: this.store.handles().at(-1) ?? '' };
  }

  private expand(args: z.infer<typeof schemas.ctx_expand>): Accounted {
    const entry = this.store.get(args.handle);
    if (entry === undefined) {
      const handles = this.store.handles();
      return {
        text: `No stored output under "${args.handle}" (kept: ${handles.length > 0 ? handles.join(', ') : 'none'}; only the last ${this.config.store.maxEntries} runs are kept, in memory). Re-run with ctx_run.`,
        isError: true,
        baseline: 0
      };
    }
    const lines = entry.lines;
    let picked: number[] = [];
    let what = '';
    if (args.grep !== undefined) {
      let pattern: RegExp;
      try {
        pattern = new RegExp(args.grep, 'i');
      } catch {
        pattern = new RegExp(args.grep.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      }
      const set = new Set<number>();
      lines.forEach((line, i) => {
        if (pattern.test(line)) for (let k = Math.max(0, i - args.context); k <= Math.min(lines.length - 1, i + args.context); k += 1) set.add(k);
      });
      picked = [...set].sort((a, b) => a - b);
      what = `${lines.filter((line) => pattern.test(line)).length} lines match /${args.grep}/i`;
    } else if (args.start !== undefined || args.end !== undefined) {
      const start = Math.max(1, args.start ?? 1);
      const end = Math.min(lines.length, args.end ?? start + 99);
      for (let k = start - 1; k < end; k += 1) picked.push(k);
      what = `lines ${start}-${end}`;
    } else {
      const tail = args.tail ?? 50;
      for (let k = Math.max(0, lines.length - tail); k < lines.length; k += 1) picked.push(k);
      what = `last ${picked.length} lines`;
    }
    const rendered: string[] = [];
    picked.forEach((k, j) => {
      if (j > 0 && k > (picked[j - 1] as number) + 1) rendered.push('…');
      rendered.push(`${k + 1}: ${lines[k] as string}`);
    });
    const header = `${entry.handle} ($ ${entry.command}, exit ${entry.exitCode ?? '?'}, ${fmt(lines.length)} lines): ${what}`;
    const { text: body, kept } = takeLines(rendered, args.budget_tokens - this.counter.count(header) - 30, this.counter);
    const more = kept < rendered.length ? '\nNarrow the grep or ask for a smaller range to see the rest.' : '';
    const text = enforceBudget(`${header}\n${body}${more}`, args.budget_tokens, this.counter);
    // The raw output was already accounted for in full at ctx_run time; fetching more of it saves nothing.
    return { text, baseline: 0 };
  }

  // ---------------------------------------------------------------- ctx_stats

  private stats(): Accounted {
    const table = (rows: { tool: string; calls: number; baseline: number; returned: number }[]): string[] => {
      const total = rows.reduce((t, r) => ({ calls: t.calls + r.calls, baseline: t.baseline + r.baseline, returned: t.returned + r.returned }), { calls: 0, baseline: 0, returned: 0 });
      const pct = (b: number, r: number): string => (b > 0 ? `${(((b - r) / b) * 100).toFixed(0)}%` : '-');
      return [
        'tool         calls   baseline   returned   saved',
        ...[...rows, { tool: 'total', ...total }].map(
          (r) => `${r.tool.padEnd(12)} ${String(r.calls).padStart(5)} ${fmt(r.baseline).padStart(10)} ${fmt(r.returned).padStart(10)} ${pct(r.baseline, r.returned).padStart(7)}`
        )
      ];
    };
    const sessionRows = [...this.session.entries()].map(([tool, s]) => ({ tool, ...s })).sort((a, b) => (a.tool < b.tool ? -1 : 1));
    const text = [
      `Token estimates (method: ${this.counter.method}; not the model's tokenizer, not billing). Baseline = what an agent without lean-context would plausibly have read for the same calls; see docs/accounting.md.`,
      'This session:',
      ...(sessionRows.length > 0 ? table(sessionRows) : ['  no calls yet']),
      'All sessions in this project:',
      ...table(this.index.stats()),
      `Index: ${fmt(this.index.fileCount())} files, ${fmt(this.index.chunkCount())} chunks${this.index.watching ? ', watching for changes' : ''}. Stored outputs: ${this.store.size}.`
    ].join('\n');
    return { text, baseline: 0 };
  }
}
