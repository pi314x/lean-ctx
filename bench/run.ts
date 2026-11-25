/**
 * The benchmark: the same information need answered by a baseline agent (grep, then whole files / raw output)
 * and by lean-context, with token counts and recall against ground truth.
 *
 *   npm run bench                        bundled fixture repo + bundled logs
 *   npm run bench -- --repo ../my-app    your codebase (tasks generated from its symbols) + bundled logs
 *   options: --tasks FILE  --json FILE  --markdown  --budget N  --counter heuristic|o200k|claude-estimate
 *   (per-model tables: bench/models.ts)
 *
 * The index for --repo lives in the OS temp directory, never inside the repo.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultConfig } from '../src/config.js';
import { Engine } from '../src/engine.js';
import { ProjectIndex, READ_TOOL_LINE_CAP } from '../src/index-db.js';
import { langOf } from '../src/lang.js';
import { silentLog } from '../src/log.js';
import { PathGuard } from '../src/paths.js';
import { detectStructure } from '../src/symbols.js';
import { compound, parseQuery, splitIdentifier, stem } from '../src/tokenize.js';
import { defaultCounter, type TokenCounter } from '../src/tokens.js';
import { isIndexable, walk } from '../src/walk.js';
import { COUNTERS, makeCounter, type CounterName } from './counters.js';

const here = dirname(fileURLToPath(import.meta.url));
// Replaced in main() when --counter is given; every helper below reads it.
let counter: TokenCounter = defaultCounter;
const BASELINE_READ_FILES = 3;
const BASELINE_MAX_FILES = 5;
const GREP_HEAD_LIMIT = 250;
const BASH_CHAR_CAP = 30_000;
const LEAN_MAX_EXPANSIONS = 3;

interface Expect {
  path: string;
  needle: string;
}
interface NavTask {
  id: string;
  query: string;
  expect: Expect[];
}
interface LogTask {
  id: string;
  file: string;
  command: string;
  exitCode: number;
  facts: string[];
}

interface Args {
  repo?: string;
  tasks?: string;
  json?: string;
  markdown: boolean;
  budget: number;
  counter: CounterName;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { markdown: false, budget: 1500, counter: 'heuristic' };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const v = (): string => {
      const next = argv[++i];
      if (next === undefined) throw new Error(`${a} needs a value`);
      return next;
    };
    if (a === '--repo') args.repo = v();
    else if (a === '--tasks') args.tasks = v();
    else if (a === '--json') args.json = v();
    else if (a === '--markdown') args.markdown = true;
    else if (a === '--budget') args.budget = Number(v());
    else if (a === '--counter') {
      const name = v();
      if (!(COUNTERS as readonly string[]).includes(name)) throw new Error(`--counter must be one of ${COUNTERS.join(', ')}`);
      args.counter = name as CounterName;
    } else throw new Error(`unknown argument ${a}`);
  }
  return args;
}

const median = (values: number[]): number => {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? (sorted[mid] as number) : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
};
const saving = (baseline: number, lean: number): number => (baseline > 0 ? (baseline - lean) / baseline : 0);
const pct = (x: number): string => `${(x * 100).toFixed(1)}%`;

// ------------------------------------------------------------------ baseline agent

interface Corpus {
  files: { rel: string; text: string; lower: string; readTokens: number }[];
}

function loadCorpus(root: string): Corpus {
  const guard = new PathGuard(root);
  const { files } = walk(root, guard, { maxFileBytes: 1_000_000, maxFiles: 100_000, ignore: [] });
  const out: Corpus['files'] = [];
  for (const file of files) {
    let text: string;
    try {
      text = readFileSync(file.abs, 'utf8');
    } catch {
      continue;
    }
    if (!isIndexable(text)) continue;
    const lines = text.split(/\r?\n/);
    const readTokens = counter.count(lines.length > READ_TOOL_LINE_CAP ? lines.slice(0, READ_TOOL_LINE_CAP).join('\n') : text);
    out.push({ rel: file.rel, text, lower: text.toLowerCase(), readTokens });
  }
  return { files: out };
}

/** What a person would grep for: the word, or its stem shortened a little so "verified" finds "verify". */
function grepPattern(word: string): string {
  const w = compound(word);
  if (w.length <= 5) return w;
  const s = stem(w);
  return s.slice(0, Math.max(5, s.length - 2));
}

function grepRank(corpus: Corpus, query: string): { rel: string; distinct: number; hits: number }[] {
  const patterns = [...new Set(parseQuery(query).map((term) => grepPattern(term.word)))].filter((p) => p.length >= 2);
  const ranked: { rel: string; distinct: number; hits: number }[] = [];
  for (const file of corpus.files) {
    let distinct = 0;
    let hits = 0;
    for (const pattern of patterns) {
      let count = 0;
      for (let at = file.lower.indexOf(pattern); at !== -1; at = file.lower.indexOf(pattern, at + pattern.length)) count += 1;
      if (count > 0) {
        distinct += 1;
        hits += count;
      }
    }
    if (distinct > 0) ranked.push({ rel: file.rel, distinct, hits });
  }
  return ranked.sort((a, b) => b.distinct - a.distinct || b.hits - a.hits || (a.rel < b.rel ? -1 : 1));
}

function grepContent(corpus: Corpus, query: string, order: string[]): string {
  const patterns = [...new Set(parseQuery(query).map((term) => grepPattern(term.word)))].filter((p) => p.length >= 2);
  const lines: string[] = [];
  for (const rel of order) {
    const file = corpus.files.find((f) => f.rel === rel);
    if (file === undefined) continue;
    file.text.split(/\r?\n/).forEach((line, i) => {
      const lower = line.toLowerCase();
      if (patterns.some((p) => lower.includes(p))) lines.push(`${rel}:${i + 1}:${line}`);
    });
    if (lines.length >= GREP_HEAD_LIMIT) break;
  }
  return lines.slice(0, GREP_HEAD_LIMIT).join('\n');
}

// ------------------------------------------------------------------ tasks

function autoTasks(corpus: Corpus, limit: number): NavTask[] {
  const candidates: NavTask[] = [];
  for (const file of corpus.files) {
    const lang = langOf(file.rel);
    if (['markdown', 'json', 'yaml', 'toml', 'text'].includes(lang)) continue;
    const lines = file.text.split(/\r?\n/);
    if (lines.length < 80) continue;
    const symbols = detectStructure(file.text, lang).symbols.filter((s) => ['function', 'method', 'class'].includes(s.kind) && s.end - s.line >= 4 && s.name.length >= 4);
    if (symbols.length === 0) continue;
    const pickIndex = parseInt(createHash('md5').update(file.rel).digest('hex').slice(0, 8), 16) % symbols.length;
    const s = symbols[pickIndex] as (typeof symbols)[number];
    const declaration = (lines[s.line - 1] ?? '').trim();
    const words = splitIdentifier(s.name).join(' ');
    const query = s.doc !== undefined && s.doc.split(' ').length >= 4 && candidates.length % 2 === 0 ? s.doc : words;
    candidates.push({ id: `${file.rel}#${s.name}`, query, expect: [{ path: file.rel, needle: declaration.slice(0, 60) }] });
  }
  candidates.sort((a, b) => createHash('md5').update(a.id).digest('hex').localeCompare(createHash('md5').update(b.id).digest('hex')));
  return candidates.slice(0, limit);
}

// ------------------------------------------------------------------ run

interface NavResult {
  id: string;
  query: string;
  baselineTotal: number;
  baselineFirst: number;
  baselineRecall: boolean;
  grepContentFirst: number;
  grepContentRecall: boolean;
  leanSearch: number;
  leanSearchRecall: boolean;
  leanRead: number;
  leanReadRecall: boolean;
  /** 1-based rank of the hit that held the answer in ctx_search (0: not among the expanded hits). */
  answerRank: number;
}

interface LogResult {
  id: string;
  rawTokens: number;
  baselineTokens: number;
  baselineRecall: boolean;
  leanTokens: number;
  leanRecall: boolean;
  missing: string[];
}

const contains = (text: string, expect: Expect[]): boolean => expect.some((e) => text.includes(e.needle));

async function runNavigation(engine: Engine, corpus: Corpus, tasks: NavTask[], budget: number): Promise<NavResult[]> {
  const results: NavResult[] = [];
  for (const task of tasks) {
    const truthPaths = new Set(task.expect.map((e) => e.path));
    // Baseline 1: grep -l (files_with_matches), then read whole files in rank order.
    const ranked = grepRank(corpus, task.query);
    const grepList = ranked.slice(0, GREP_HEAD_LIMIT).map((r) => r.rel).join('\n');
    const grepTokens = counter.count(grepList);
    const fileTokens = (rel: string): number => corpus.files.find((f) => f.rel === rel)?.readTokens ?? 0;
    const baselineTotal = grepTokens + ranked.slice(0, BASELINE_READ_FILES).reduce((sum, r) => sum + fileTokens(r.rel), 0);
    let baselineFirst = grepTokens;
    let baselineRecall = false;
    for (const r of ranked.slice(0, BASELINE_MAX_FILES)) {
      baselineFirst += fileTokens(r.rel);
      if (truthPaths.has(r.rel)) {
        baselineRecall = true;
        break;
      }
    }
    // Baseline 2: grep -n (content, head_limit 250); stop if the definition line is already visible, else read files.
    const content = grepContent(corpus, task.query, ranked.map((r) => r.rel));
    let grepContentFirst = counter.count(content);
    let grepContentRecall = contains(content, task.expect);
    if (!grepContentRecall) {
      for (const r of ranked.slice(0, BASELINE_MAX_FILES)) {
        grepContentFirst += fileTokens(r.rel);
        if (truthPaths.has(r.rel)) {
          grepContentRecall = true;
          break;
        }
      }
    }

    // lean-context: ctx_search; then expand hits in rank order (ctx_symbol, else ctx_read) until the answer is in hand.
    const searched = await engine.measure('ctx_search', { query: task.query, budget_tokens: budget });
    const leanSearch = searched.returned;
    const leanSearchRecall = contains(searched.text, task.expect);
    let leanRead = leanSearch;
    let leanReadRecall = false;
    let answerRank = 0;
    const headers = [...searched.text.matchAll(/^(\S+):(\d+)-(\d+)(?: (.*))?$/gm)].map((m) => ({ path: m[1] as string, start: Number(m[2]), end: Number(m[3]), label: m[4] ?? '' }));
    for (const [rank, hit] of headers.slice(0, LEAN_MAX_EXPANSIONS).entries()) {
      const first = hit.label.replace(/ \(same text in .*$/, '').split(/, | \+more/)[0] ?? '';
      const space = first.indexOf(' ');
      const kind = space > 0 ? first.slice(0, space) : '';
      const name = space > 0 ? first.slice(space + 1) : '';
      const useSymbol = name !== '' && !['module', 'imports', 'section', 'key', 'test'].includes(kind);
      const expanded = useSymbol
        ? await engine.measure('ctx_symbol', { name, path: hit.path, force: true })
        : await engine.measure('ctx_read', { path: hit.path, start: hit.start, end: hit.end, force: true });
      leanRead += expanded.returned;
      if (truthPaths.has(hit.path) && contains(expanded.text, task.expect)) {
        leanReadRecall = true;
        answerRank = rank + 1;
        break;
      }
    }
    results.push({ id: task.id, query: task.query, baselineTotal, baselineFirst, baselineRecall, grepContentFirst, grepContentRecall, leanSearch, leanSearchRecall, leanRead, leanReadRecall, answerRank });
  }
  return results;
}

function runLogs(engine: Engine, tasks: LogTask[]): LogResult[] {
  return tasks.map((task) => {
    const raw = readFileSync(join(here, 'fixtures', 'logs', task.file), 'utf8');
    // eslint-free ANSI strip for the baseline: the Bash tool shows text, so colour codes are not counted against it.
    const plain = raw.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/\n+$/, '');
    const capped = plain.length > BASH_CHAR_CAP ? plain.slice(0, BASH_CHAR_CAP) : plain;
    const lean = engine.replay(task.command, raw, task.exitCode);
    const missing = task.facts.filter((fact) => !lean.text.includes(fact));
    return {
      id: task.id,
      rawTokens: counter.count(plain),
      baselineTokens: counter.count(capped),
      baselineRecall: task.facts.every((fact) => capped.includes(fact)),
      leanTokens: lean.returned,
      leanRecall: missing.length === 0,
      missing
    };
  });
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  counter = await makeCounter(args.counter);
  const fixture = join(here, 'fixtures', 'repo');
  const root = resolve(args.repo ?? fixture);
  const taskFile = JSON.parse(readFileSync(join(here, 'tasks.json'), 'utf8')) as { navigation: NavTask[]; logs: LogTask[] };
  const corpus = loadCorpus(root);
  let navTasks: NavTask[];
  if (args.tasks !== undefined) navTasks = (JSON.parse(readFileSync(args.tasks, 'utf8')) as { navigation: NavTask[] }).navigation;
  else if (args.repo === undefined) navTasks = taskFile.navigation;
  else navTasks = autoTasks(corpus, 30);

  const cacheDir = join(tmpdir(), `lean-context-bench-${createHash('md5').update(root).digest('hex').slice(0, 10)}`);
  // A fresh index every run, so results never depend on a cache built by an older version.
  rmSync(cacheDir, { recursive: true, force: true });
  const index = new ProjectIndex({ root, cacheDir, counter, walk: { maxFileBytes: 1_000_000, maxFiles: 100_000, ignore: [] }, log: silentLog });
  const indexed = index.refresh();
  const engine = new Engine(index, defaultConfig(), counter);
  const nav = await runNavigation(engine, corpus, navTasks, args.budget);
  const logs = runLogs(engine, taskFile.logs);
  index.close();
  rmSync(cacheDir, { recursive: true, force: true });

  const navSummary = {
    tasks: nav.length,
    medianSavingSearchVsFirstFile: median(nav.map((r) => saving(r.baselineFirst, r.leanSearch))),
    medianSavingReadVsFirstFile: median(nav.map((r) => saving(r.baselineFirst, r.leanRead))),
    medianSavingReadVsGrepContent: median(nav.map((r) => saving(r.grepContentFirst, r.leanRead))),
    medianSavingReadVsTop3: median(nav.map((r) => saving(r.baselineTotal, r.leanRead))),
    totalBaselineFirst: nav.reduce((s, r) => s + r.baselineFirst, 0),
    totalBaselineTop3: nav.reduce((s, r) => s + r.baselineTotal, 0),
    totalGrepContentFirst: nav.reduce((s, r) => s + r.grepContentFirst, 0),
    totalLeanSearch: nav.reduce((s, r) => s + r.leanSearch, 0),
    totalLeanRead: nav.reduce((s, r) => s + r.leanRead, 0),
    recallBaselineTop5: nav.filter((r) => r.baselineRecall).length / Math.max(1, nav.length),
    recallGrepContent: nav.filter((r) => r.grepContentRecall).length / Math.max(1, nav.length),
    recallLeanSearch: nav.filter((r) => r.leanSearchRecall).length / Math.max(1, nav.length),
    recallLeanRead: nav.filter((r) => r.leanReadRecall).length / Math.max(1, nav.length)
  };
  const logSummary = {
    tasks: logs.length,
    medianSaving: median(logs.map((r) => saving(r.baselineTokens, r.leanTokens))),
    totalRaw: logs.reduce((s, r) => s + r.rawTokens, 0),
    totalBaseline: logs.reduce((s, r) => s + r.baselineTokens, 0),
    totalLean: logs.reduce((s, r) => s + r.leanTokens, 0),
    recallLean: logs.filter((r) => r.leanRecall).length / Math.max(1, logs.length),
    recallBaselineCapped: logs.filter((r) => r.baselineRecall).length / Math.max(1, logs.length)
  };
  const acceptance = {
    // The stated baseline policy is grep, then read the top-3 files. The oracle-stopping "until found" number is
    // reported next to it and is lower; see docs/benchmark.md.
    navigation: navSummary.medianSavingReadVsTop3 >= 0.7 && navSummary.recallLeanRead >= 0.9,
    logs: logSummary.medianSaving >= 0.8 && logSummary.recallLean === 1
  };
  const report = {
    method: {
      tokenCounter: counter.method,
      repo: args.repo === undefined ? 'bench/fixtures/repo (bundled)' : root,
      files: corpus.files.length,
      indexed,
      tasks: args.tasks ?? (args.repo === undefined ? 'bench/tasks.json' : 'generated from symbols (one per file, seeded by path hash)'),
      searchBudget: args.budget
    },
    navigation: { summary: navSummary, results: nav },
    logs: { summary: logSummary, results: logs },
    acceptance
  };

  const out = args.json ?? join(here, 'results', 'latest.json');
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);

  const yes = (b: boolean): string => (b ? 'yes' : 'NO');
  const rows: string[] = [];
  rows.push(`Navigation (${nav.length} tasks, ${corpus.files.length} files, token counter ${counter.method})`);
  rows.push('| task | grep+read top-3 | grep+read until found | grep -n then read | ctx_search | search+expand | baseline found | search found | expand found |');
  rows.push('|---|---:|---:|---:|---:|---:|:-:|:-:|:-:|');
  for (const r of nav) rows.push(`| ${r.id} | ${r.baselineTotal} | ${r.baselineFirst} | ${r.grepContentFirst} | ${r.leanSearch} | ${r.leanRead} | ${yes(r.baselineRecall)} | ${yes(r.leanSearchRecall)} | ${yes(r.leanReadRecall)} |`);
  rows.push(`| **total** | ${navSummary.totalBaselineTop3} | ${navSummary.totalBaselineFirst} | ${navSummary.totalGrepContentFirst} | ${navSummary.totalLeanSearch} | ${navSummary.totalLeanRead} | ${pct(navSummary.recallBaselineTop5)} | ${pct(navSummary.recallLeanSearch)} | ${pct(navSummary.recallLeanRead)} |`);
  rows.push('');
  rows.push(`Median saving, search+expand vs grep+read-until-found: ${pct(navSummary.medianSavingReadVsFirstFile)}; vs grep+read top-3: ${pct(navSummary.medianSavingReadVsTop3)}; vs grep -n then read: ${pct(navSummary.medianSavingReadVsGrepContent)}; ctx_search alone vs grep+read-until-found: ${pct(navSummary.medianSavingSearchVsFirstFile)}`);
  rows.push('');
  rows.push(`Command output (${logs.length} logs)`);
  rows.push('| log | raw tokens | baseline (Bash cap 30k chars) | ctx_run | saved | facts kept (lean) | facts in capped raw |');
  rows.push('|---|---:|---:|---:|---:|:-:|:-:|');
  for (const r of logs) rows.push(`| ${r.id} | ${r.rawTokens} | ${r.baselineTokens} | ${r.leanTokens} | ${pct(saving(r.baselineTokens, r.leanTokens))} | ${yes(r.leanRecall)}${r.missing.length > 0 ? ` (missing: ${r.missing.join('; ')})` : ''} | ${yes(r.baselineRecall)} |`);
  rows.push(`| **total** | ${logSummary.totalRaw} | ${logSummary.totalBaseline} | ${logSummary.totalLean} | ${pct(saving(logSummary.totalBaseline, logSummary.totalLean))} | ${pct(logSummary.recallLean)} | ${pct(logSummary.recallBaselineCapped)} |`);
  rows.push('');
  rows.push(`Median saving on logs: ${pct(logSummary.medianSaving)}`);
  rows.push(`Acceptance: navigation ${acceptance.navigation ? 'PASS' : 'FAIL'} (search+expand vs grep+read top-3: median >= 70% with recall >= 90%), logs ${acceptance.logs ? 'PASS' : 'FAIL'} (median >= 80% with 100% recall)`);
  rows.push(`JSON: ${out}`);
  process.stdout.write(`${rows.join('\n')}\n`);
  if (!acceptance.navigation || !acceptance.logs) process.exitCode = args.repo === undefined ? 1 : 0;
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
  process.exit(1);
});
