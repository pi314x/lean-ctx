/**
 * Tokens saved per model. Runs the benchmark once per tokenizer (bench/run.ts --counter ...) and prints the
 * tables; with --write it also refreshes the block between the token-report markers in README.md.
 *
 *   npm install --no-save gpt-tokenizer      # once; leaves package.json alone
 *   npx tsx bench/models.ts [--write]
 *
 * Models that share a tokenizer, hence a count, share a row. Counting is described in bench/counters.ts. The
 * fixture tasks are the bundled ones, so the numbers describe the fixture, not your codebase: run
 * `npm run bench -- --repo <dir> --counter o200k` for that.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CLAUDE_FACTOR, type CounterName } from './counters.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

interface Report {
  method: { tokenCounter: string; files: number };
  navigation: {
    summary: {
      tasks: number;
      totalBaselineTop3: number;
      totalBaselineFirst: number;
      totalLeanRead: number;
      medianSavingReadVsTop3: number;
      medianSavingReadVsFirstFile: number;
      recallBaselineTop5: number;
      recallLeanRead: number;
    };
  };
  logs: {
    summary: {
      tasks: number;
      totalBaseline: number;
      totalLean: number;
      medianSaving: number;
      recallLean: number;
    };
  };
}

// Lineup as listed by third-party model/pricing pages on 2026-11-24 (OpenAI's own page was not consulted);
// suffixes such as 6.1 or 6.2 differ between those pages, so the family name is used.
const ROWS: { counter: CounterName; models: string; basis: string }[] = [
  { counter: 'claude-estimate', models: 'Claude Fable 5.2, Opus 5.5, Sonnet 5.5, Haiku 5.5', basis: `estimate: o200k_base x ${CLAUDE_FACTOR}` },
  { counter: 'o200k', models: 'GPT-6 Astra, Sol, Terra, Luna', basis: 'o200k_base (assumed for GPT-6)' },
  { counter: 'o200k', models: 'GPT-5.5', basis: 'o200k_base' }
];

function run(counter: CounterName): Report {
  const dir = mkdtempSync(join(tmpdir(), 'lean-context-models-'));
  const json = join(dir, 'report.json');
  try {
    // The exit code reports the acceptance bars, which can differ per counter; the JSON is what matters here.
    const child = spawnSync(process.execPath, ['--import', 'tsx', 'bench/run.ts', '--counter', counter, '--json', json], { cwd: root, encoding: 'utf8' });
    if (!existsSync(json)) throw new Error(`bench/run.ts --counter ${counter} failed:\n${child.stderr || child.stdout}`);
    return JSON.parse(readFileSync(json, 'utf8')) as Report;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const n = (value: number): string => Math.round(value).toLocaleString('en-US');
const pct = (x: number): string => `${(x * 100).toFixed(1)}%`;
const saved = (base: number, lean: number): string => `${n(base - lean)} (${pct((base - lean) / base)})`;

const reports = new Map<CounterName, Report>();
for (const counter of ['heuristic', 'o200k', 'claude-estimate'] as const) reports.set(counter, run(counter));
const get = (counter: CounterName): Report => reports.get(counter) as Report;

const nav = get('o200k').navigation.summary;
const logs = get('o200k').logs.summary;
const out: string[] = [];
out.push(
  `Bundled fixture: ${get('o200k').method.files} files, ${nav.tasks} navigation tasks and ${logs.tasks} command outputs. The benchmark is re-run under each tokenizer, so the engine's budgets are in that tokenizer's units too.`
);
out.push('');
out.push(`**Finding the answer** (${nav.tasks} tasks; tokens summed over all tasks; the median is per task):`);
out.push('');
out.push('| Model | Counted as | Baseline | Baseline tokens | lean-context tokens | Saved (total) | Median per task |');
out.push('|---|---|---|---:|---:|---:|---:|');
for (const row of ROWS) {
  const s = get(row.counter).navigation.summary;
  out.push(`| ${row.models} | ${row.basis} | grep, read top 3 files | ${n(s.totalBaselineTop3)} | ${n(s.totalLeanRead)} | ${saved(s.totalBaselineTop3, s.totalLeanRead)} | ${pct(s.medianSavingReadVsTop3)} |`);
  out.push(`| | | grep, read until the right file (best case) | ${n(s.totalBaselineFirst)} | ${n(s.totalLeanRead)} | ${saved(s.totalBaselineFirst, s.totalLeanRead)} | ${pct(s.medianSavingReadVsFirstFile)} |`);
}
out.push('');
out.push(`**Command output** (${logs.tasks} logs; baseline is the raw output capped at 30,000 characters, as Claude Code's Bash tool does):`);
out.push('');
out.push('| Model | Counted as | Baseline tokens | `ctx_run` tokens | Saved (total) | Median per log |');
out.push('|---|---|---:|---:|---:|---:|');
for (const row of ROWS) {
  const s = get(row.counter).logs.summary;
  out.push(`| ${row.models} | ${row.basis} | ${n(s.totalBaseline)} | ${n(s.totalLean)} | ${saved(s.totalBaseline, s.totalLean)} | ${pct(s.medianSaving)} |`);
}
out.push('');
out.push('**Recall under each counter** (a saving that loses the answer is a failure):');
out.push('');
out.push('| Counter | Navigation: answer found | Baseline (top 5 files) | Logs: error facts kept |');
out.push('|---|---:|---:|---:|');
for (const counter of ['heuristic', 'o200k', 'claude-estimate'] as const) {
  const r = get(counter);
  const s = r.navigation.summary;
  const l = r.logs.summary;
  out.push(`| ${r.method.tokenCounter} | ${Math.round(s.recallLeanRead * s.tasks)} of ${s.tasks} | ${Math.round(s.recallBaselineTop5 * s.tasks)} of ${s.tasks} | ${Math.round(l.recallLean * l.tasks)} of ${l.tasks} |`);
}
const h = get('heuristic');
out.push('');
out.push(
  `The built-in heuristic (\`heuristic-v1\`) counted ${n(h.navigation.summary.totalBaselineTop3)} tokens for the top-3 baseline where o200k_base counted ${n(nav.totalBaselineTop3)} (${pct(h.navigation.summary.totalBaselineTop3 / nav.totalBaselineTop3 - 1)}), and ${n(h.logs.summary.totalBaseline)} where o200k_base counted ${n(logs.totalBaseline)} (${pct(h.logs.summary.totalBaseline / logs.totalBaseline - 1)}) for the log baseline.`
);

const block = out.join('\n');
console.log(block);

if (process.argv.includes('--write')) {
  const file = join(root, 'README.md');
  const readme = readFileSync(file, 'utf8');
  const re = /(<!-- token-report:start -->)[\s\S]*?(<!-- token-report:end -->)/;
  if (!re.test(readme)) throw new Error('README.md has no <!-- token-report:start --> / <!-- token-report:end --> markers.');
  writeFileSync(file, readme.replace(re, (_m, a: string, b: string) => `${a}\n${block}\n${b}`));
  console.error('README.md updated.');
}
