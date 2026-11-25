import { mkdirSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { HashingEmbedder } from '../src/embed.js';
import { search } from '../src/search.js';
import { FIXTURE, engineFor, tempDir, tempRepo, tokens } from './helpers.js';

const call = async (engine: ReturnType<typeof engineFor>['engine'], tool: string, args: unknown): Promise<{ text: string; isError?: boolean }> => engine.call(tool, args);

describe('ctx_search', () => {
  it('ranks the defining chunk first for identifier and natural-language queries', async () => {
    const { engine } = engineFor(FIXTURE);
    const byName = await call(engine, 'ctx_search', { query: 'verifyToken' });
    expect(byName.text.split('\n')[1]).toMatch(/^services\/api\/src\/auth\/jwt\.ts:\d+-\d+ function verifyToken/);
    const byWords = await call(engine, 'ctx_search', { query: 'parse a cron field with steps and ranges' });
    expect(byWords.text.split('\n')[1]).toMatch(/^workers\/billing\/billing\/scheduler\.py:\d+-\d+ function parse_field/);
    expect(byWords.text).toMatch(/Expand: ctx_symbol \{"name":"parse_field"/);
  });

  it.each([100, 300, 700, 1500, 4000])('never exceeds budget_tokens=%i', async (budget) => {
    const { engine } = engineFor(FIXTURE);
    const result = await call(engine, 'ctx_search', { query: 'retry backoff jitter delay', budget_tokens: budget });
    expect(tokens(result.text)).toBeLessThanOrEqual(budget);
  });

  it('says how many results the budget left out', async () => {
    const { engine } = engineFor(FIXTURE);
    const result = await call(engine, 'ctx_search', { query: 'order', budget_tokens: 120, max_results: 10 });
    expect(result.text).toMatch(/\d+ more results? omitted \(budget\)/);
  });

  it('filters by path_glob and reports forward-slash paths', async () => {
    const { engine } = engineFor(FIXTURE);
    const result = await call(engine, 'ctx_search', { query: 'retry', path_glob: '**/*.go' });
    const paths = [...result.text.matchAll(/^(\S+):\d+-\d+/gm)].map((m) => m[1]);
    expect(paths.length).toBeGreaterThan(0);
    expect(paths.every((p) => p?.endsWith('.go') && !p.includes('\\'))).toBe(true);
  });

  it('merges overlapping windows of one long function and folds identical copies', async () => {
    const body = Array.from({ length: 150 }, (_, i) => `  total += computeShippingFee(item${i});`).join('\n');
    const copy = 'export function shippingFeeTable() {\n  return SHIPPING_FEE_TABLE;\n}\n';
    const root = tempRepo({ 'a/long.ts': `export function sumShippingFees() {\n${body}\n}\n`, 'a/one.ts': copy, 'b/two.ts': copy });
    const { index } = engineFor(root);
    index.refresh();
    const result = await search(index, 'shipping fee', { maxResults: 10 });
    const long = result.hits.filter((hit) => hit.path === 'a/long.ts');
    // Five overlapping 40-line windows come back as at most two disjoint hits (a merged hit is capped at 120 lines).
    expect(long.length).toBeLessThanOrEqual(2);
    expect(long[0]!.end - long[0]!.start).toBeGreaterThan(60);
    const sorted = [...long].sort((a, b) => a.start - b.start);
    for (let i = 1; i < sorted.length; i += 1) expect(sorted[i]!.start).toBeGreaterThan(sorted[i - 1]!.end);
    const copies = result.hits.filter((hit) => hit.path === 'a/one.ts' || hit.path === 'b/two.ts');
    expect(copies.length).toBe(1);
    expect(copies[0]!.alsoIn.length).toBe(1);
  });

  it('sees edits immediately (no stale results)', async () => {
    const root = tempRepo({ 'src/a.ts': 'export function alpha() {\n  return 1;\n}\n' });
    const { engine } = engineFor(root);
    expect((await call(engine, 'ctx_search', { query: 'alpha' })).text).toContain('function alpha');
    const file = join(root, 'src', 'a.ts');
    writeFileSync(file, 'export function zebraCrossing() {\n  return 2;\n}\n');
    utimesSync(file, new Date(), new Date(Date.now() + 5000));
    const after = await call(engine, 'ctx_search', { query: 'zebraCrossing' });
    expect(after.text).toContain('function zebraCrossing');
    expect((await call(engine, 'ctx_search', { query: 'alpha' })).text).not.toContain('function alpha');
  });

  it('fuses a dense ranking with BM25 when an embedder is plugged in (hashing fake)', async () => {
    const root = tempRepo({
      'a.ts': 'export function settleLedgerBalance() {\n  return reconcile();\n}\n',
      'b.ts': 'export function renderInvoiceHtml() {\n  return html;\n}\n'
    });
    const { index } = engineFor(root, { embedder: new HashingEmbedder(64) });
    index.refresh();
    const result = await search(index, 'ledger balance', { maxResults: 5 });
    expect(result.hits[0]?.path).toBe('a.ts');
  });
});

describe('ctx_outline, ctx_symbol, ctx_read', () => {
  it('outline is several times smaller than the file and lists declarations with lines', async () => {
    const { engine } = engineFor(FIXTURE);
    const result = await engine.measure('ctx_outline', { path: 'services/api/src/orders/orderService.ts' });
    expect(result.text).toMatch(/\d+-\d+: async pay\(orderId: string\): Promise<Order>/);
    expect(result.text).toMatch(/7 imports \(lines 1-7\)/);
    expect(result.baseline / result.returned).toBeGreaterThan(2.5);
  });

  it('symbol returns the whole body with line numbers; qualified names disambiguate', async () => {
    const { engine } = engineFor(FIXTURE);
    const body = await call(engine, 'ctx_symbol', { name: 'withRetry' });
    expect(body.text).toMatch(/^services\/api\/src\/util\/retry\.ts:\d+-\d+ function withRetry/);
    expect(body.text).toMatch(/\n72: {3}throw lastError;\n73: \}$/);
    const ambiguous = await call(engine, 'ctx_symbol', { name: 'verify' });
    expect(ambiguous.text).toMatch(/symbols named "verify"|KeyRing\.verify/);
    const qualified = await call(engine, 'ctx_symbol', { name: 'KeyRing.verify' });
    expect(qualified.text).toMatch(/method KeyRing\.verify/);
    const missing = await call(engine, 'ctx_symbol', { name: 'verifyTokn' });
    expect(missing.text).toMatch(/No symbol named "verifyTokn".*Similar: .*verify/);
  });

  it('lists candidates compactly when a name is defined in several files', async () => {
    const root = tempRepo({ 'a.ts': 'export function parse() {\n  return 1;\n}\n', 'b.py': 'def parse():\n    return 2\n' });
    const { engine } = engineFor(root);
    const result = await call(engine, 'ctx_symbol', { name: 'parse' });
    expect(result.text).toMatch(/^2 symbols named "parse":/);
    expect(result.text).toContain('a.ts:1-3 function parse');
    expect(result.text).toContain('b.py:1-2 function parse');
    expect((await call(engine, 'ctx_symbol', { name: 'parse', path: 'b.py' })).text).toContain('2:     return 2');
  });

  it('read returns numbered ranges, an outline for a large whole file, and elision markers at the budget', async () => {
    const { engine } = engineFor(FIXTURE);
    const range = await call(engine, 'ctx_read', { path: 'services/api/src/auth/jwt.ts', start: 80, end: 82 });
    expect(range.text).toMatch(/^services\/api\/src\/auth\/jwt\.ts:80-82 of \d+\n80: export function verifyToken/);
    const whole = await call(engine, 'ctx_read', { path: 'services/api/src/auth/jwt.ts', budget_tokens: 800 });
    expect(whole.text).toMatch(/over budget_tokens=800, so here is its outline/);
    expect(tokens(whole.text)).toBeLessThanOrEqual(800);
    const cut = await call(engine, 'ctx_read', { path: 'services/api/src/auth/jwt.ts', start: 1, end: 190, budget_tokens: 300 });
    expect(tokens(cut.text)).toBeLessThanOrEqual(300);
    expect(cut.text).toMatch(/lines elided/);
    expect(cut.text).toMatch(/Continue with ctx_read/);
  });

  it('answers an identical repeat read with a short note, unless forced', async () => {
    const { engine } = engineFor(FIXTURE);
    const args = { path: 'services/api/src/util/clock.ts', start: 1, end: 10 };
    const first = await call(engine, 'ctx_read', args);
    const second = await call(engine, 'ctx_read', args);
    expect(second.text).toMatch(/^Unchanged since it was returned earlier/);
    expect(tokens(second.text)).toBeLessThan(tokens(first.text));
    expect((await call(engine, 'ctx_read', { ...args, force: true })).text).toBe(first.text);
  });

  it('refuses paths outside the root: traversal, absolute, other drives', async () => {
    const root = tempRepo({ 'a.txt': 'hi\n' });
    const { engine } = engineFor(root);
    for (const path of ['../outside.txt', '..\\..\\windows\\win.ini', '/etc/passwd', 'C:\\Windows\\win.ini', 'sub/../../x', 'a.txt\0.png']) {
      const result = await call(engine, 'ctx_read', { path });
      expect(result.isError, path).toBe(true);
    }
    expect((await call(engine, 'ctx_outline', { path: '../x.ts' })).isError).toBe(true);
    expect((await call(engine, 'ctx_symbol', { name: 'x', path: '../../' })).isError).toBe(true);
  });

  it('refuses a symlink (or junction) that escapes the root', async () => {
    const outside = tempDir('lean-context-outside-');
    writeFileSync(join(outside, 'secret.txt'), 'top secret\n');
    const root = tempRepo({ 'ok.txt': 'fine\n' });
    try {
      symlinkSync(outside, join(root, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
    } catch {
      return; // the platform does not allow creating links here
    }
    const { engine, index } = engineFor(root);
    const result = await call(engine, 'ctx_read', { path: 'link/secret.txt' });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/outside the project root/);
    index.refresh();
    expect(index.file('link/secret.txt')).toBeUndefined();
  });
});

describe('ctx_run and ctx_expand', () => {
  const node = { command: 'node', subcommands: ['print.mjs*'] };
  const printer = "const n = Number(process.argv[2] ?? 2000);\nfor (let i = 0; i < n; i++) console.log(`2026-01-01T00:00:00Z INFO step ${i} done`);\nconsole.error('Error: disk full while writing out.bin');\nconsole.error('    at write (/app/src/io.ts:42:7)');\nconsole.log('env:' + (process.env.LEAN_SECRET_TOKEN ?? 'absent'));\nprocess.exit(3);\n";

  it('distils output, keeps the error, stores the full output and expands it by grep, range and tail', async () => {
    const root = tempRepo({ 'print.mjs': printer });
    const { engine } = engineFor(root, { config: { run: { allow: [node] } } });
    const run = await call(engine, 'ctx_run', { command: 'node', args: ['print.mjs', '3000'], budget_tokens: 400 });
    expect(run.isError).toBeUndefined();
    expect(tokens(run.text)).toBeLessThanOrEqual(400);
    expect(run.text).toMatch(/→ exit 3/);
    expect(run.text).toContain('Error: disk full while writing out.bin');
    expect(run.text).toContain('/app/src/io.ts:42:7');
    expect(run.text).toMatch(/\(x\d{3,}\)/);
    const handle = /handle (r\d+)/.exec(run.text)?.[1] as string;
    const grep = await call(engine, 'ctx_expand', { handle, grep: 'step 1234 ' });
    expect(grep.text).toMatch(/\n\d+: 2026-01-01T00:00:00Z INFO step 1234 done/);
    const range = await call(engine, 'ctx_expand', { handle, start: 10, end: 12 });
    expect(range.text).toMatch(/10: .*step 9 done\n11: .*step 10 done\n12: .*step 11 done/);
    const tail = await call(engine, 'ctx_expand', { handle, tail: 3, budget_tokens: 100 });
    expect(tail.text).toContain('env:');
    expect(tokens(tail.text)).toBeLessThanOrEqual(100);
    expect((await call(engine, 'ctx_expand', { handle: 'r999' })).isError).toBe(true);
  });

  it('scrubs the environment of secrets', async () => {
    const root = tempRepo({ 'print.mjs': printer });
    const { engine } = engineFor(root, { config: { run: { allow: [node] } } });
    process.env.LEAN_SECRET_TOKEN = 'sk-should-not-leak';
    try {
      const run = await call(engine, 'ctx_run', { command: 'node', args: ['print.mjs', '1'] });
      expect(run.text).toContain('env:absent');
      expect(run.text).not.toContain('sk-should-not-leak');
    } finally {
      delete process.env.LEAN_SECRET_TOKEN;
    }
  });

  it('is deny by default and refuses shell syntax, paths, other subcommands, denied flags and argument injection', async () => {
    const root = tempRepo({ 'print.mjs': printer });
    const none = engineFor(root).engine;
    expect((await call(none, 'ctx_run', { command: 'git', args: ['status'] })).text).toMatch(/not on the ctx_run allowlist.*allowlist is empty/);
    const git = { command: 'git', subcommands: ['status', 'log', 'diff'], denyArgs: ['-c', '--output*', '--ext-diff', '--no-index', '-C'] };
    const { engine } = engineFor(root, { config: { run: { allow: [git, node] } } });
    const refused: [string, string[]][] = [
      ['git status && rm -rf /', []],
      ['git;rm', []],
      ['/usr/bin/git', ['status']],
      ['..\\git', ['status']],
      ['rm', ['-rf', '.']],
      ['git', ['push']],
      ['git', ['-c', 'core.pager=sh', 'log']],
      ['git', ['log', '-c', 'x']],
      ['git', ['diff', '--output=/tmp/x']],
      ['git', ['diff', '--ext-diff']],
      ['git', ['diff', '--no-index', '/etc/passwd', 'a']],
      ['git', ['log', '--', '../../outside']],
      ['git', ['log', '~/.ssh/id_rsa']],
      ['git', ['status', 'a\nb']],
      ['node', ['-e', 'process.exit(0)']],
      ['node', ['other.mjs']]
    ];
    for (const [command, args] of refused) {
      const result = await call(engine, 'ctx_run', { command, args });
      expect(result.isError, `${command} ${args.join(' ')}`).toBe(true);
    }
    expect((await call(engine, 'ctx_run', { command: 'git', args: ['status'], cwd: '../' })).isError).toBe(true);
  });

  it('passes shell metacharacters through as plain arguments (no shell)', async () => {
    const root = tempRepo({ 'print.mjs': 'console.log(JSON.stringify(process.argv.slice(2)));\n' });
    const { engine } = engineFor(root, { config: { run: { allow: [node] } } });
    const result = await call(engine, 'ctx_run', { command: 'node', args: ['print.mjs', '$(whoami)', '`id`', ';', '|'] });
    expect(result.text).toContain('["$(whoami)","`id`",";","|"]');
  });

  it('kills a command at the timeout', async () => {
    const root = tempRepo({ 'print.mjs': 'setInterval(() => console.log("tick"), 100);\n' });
    const { engine } = engineFor(root, { config: { run: { allow: [node] } } });
    const result = await call(engine, 'ctx_run', { command: 'node', args: ['print.mjs'], timeout_ms: 1000 });
    expect(result.text).toMatch(/killed after 1,000 ms timeout/);
  });
});

describe('ctx_stats', () => {
  it('accounts every call and persists across engines on the same index', async () => {
    const root = tempRepo({ 'a.ts': `export function alpha() {\n${'  work();\n'.repeat(300)}}\n` });
    const cacheDir = tempDir('lean-context-cache-');
    {
      const { engine, index } = engineFor(root, { cacheDir });
      await call(engine, 'ctx_outline', { path: 'a.ts' });
      await call(engine, 'ctx_search', { query: 'alpha' });
      const stats = await call(engine, 'ctx_stats', {});
      expect(stats.text).toMatch(/method: heuristic-v1/);
      expect(stats.text).toMatch(/ctx_outline\s+1/);
      index.close();
    }
    const { engine } = engineFor(root, { cacheDir });
    const stats = await call(engine, 'ctx_stats', {});
    expect(stats.text).toMatch(/This session:\n {2}no calls yet/);
    expect(stats.text).toMatch(/All sessions in this project:[\s\S]*ctx_outline\s+1[\s\S]*ctx_search\s+1/);
  });

  it('reports invalid arguments with a usable message', async () => {
    const { engine } = engineFor(tempRepo({ 'a.ts': '' }));
    const result = await call(engine, 'ctx_search', { query: '', budget_tokens: 10 });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/Invalid arguments for ctx_search: query: .*budget_tokens/);
  });
});

describe('indexing', () => {
  it('honours .gitignore, nested .gitignore and the default ignores; skips minified and binary files', () => {
    const root = tempRepo({
      '.gitignore': 'secret/\n*.gen.ts\n',
      'src/a.ts': 'export const a = 1;\n',
      'src/b.gen.ts': 'export const b = 1;\n',
      'secret/c.ts': 'export const c = 1;\n',
      'pkg/.gitignore': 'local.ts\n',
      'pkg/local.ts': 'export const d = 1;\n',
      'pkg/kept.ts': 'export const e = 1;\n',
      'node_modules/x/index.js': 'module.exports = 1;\n',
      'dist/out.js': 'x\n',
      'package-lock.json': '{}\n',
      'app.min.js': `${'var a=1;'.repeat(2000)}\n`,
      'blob.dat': 'x',
      'bin.txt': `abc\0def${'x'.repeat(100)}`
    });
    mkdirSync(join(root, 'empty'));
    const { index } = engineFor(root);
    const report = index.refresh();
    expect(report.files).toBeGreaterThan(0);
    const indexed = ['src/a.ts', 'pkg/kept.ts'].map((p) => index.file(p) !== undefined);
    expect(indexed).toEqual([true, true]);
    for (const p of ['src/b.gen.ts', 'secret/c.ts', 'pkg/local.ts', 'node_modules/x/index.js', 'dist/out.js', 'package-lock.json', 'app.min.js', 'blob.dat', 'bin.txt']) {
      expect(index.file(p), p).toBeUndefined();
    }
  });

  it('is incremental: unchanged files are not re-indexed, deleted ones are dropped', () => {
    const root = tempRepo({ 'a.ts': 'export const a = 1;\n', 'b.ts': 'export const b = 2;\n' });
    const { index } = engineFor(root);
    expect(index.refresh()).toMatchObject({ added: 2, updated: 0 });
    expect(index.refresh()).toMatchObject({ added: 0, updated: 0, removed: 0 });
    writeFileSync(join(root, 'a.ts'), 'export const a = 3;\n');
    utimesSync(join(root, 'a.ts'), new Date(), new Date(Date.now() + 5000));
    writeFileSync(join(root, 'b.ts'), 'export const b = 2;\n');
    utimesSync(join(root, 'b.ts'), new Date(), new Date(Date.now() + 5000));
    expect(index.refresh()).toMatchObject({ added: 0, updated: 1 });
  });

  it('creates a cache directory that ignores itself', () => {
    const root = tempRepo({ 'a.ts': 'export const a = 1;\n' });
    const { index } = engineFor(root, { cacheDir: join(root, '.lean-context') });
    index.refresh();
    expect(index.file('.lean-context/index.db')).toBeUndefined();
  });
});
