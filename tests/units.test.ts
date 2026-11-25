import { describe, expect, it } from 'vitest';
import { enforceBudget, takeLines } from '../src/budget.js';
import { chunkFile } from '../src/chunker.js';
import { stripAnsi, cleanOutput } from '../src/distill/ansi.js';
import { summarize } from '../src/distill/formats.js';
import { distill, lineTemplate } from '../src/distill/reduce.js';
import { HashingEmbedder, cosine, reciprocalRankFusion } from '../src/embed.js';
import { maskCode } from '../src/mask.js';
import { OutputStore } from '../src/store.js';
import { detectStructure, fileSummary, type CodeSymbol } from '../src/symbols.js';
import { indexTokens, parseQuery, splitIdentifier, stem, termMatches } from '../src/tokenize.js';
import { HeuristicTokenCounter, defaultCounter } from '../src/tokens.js';
import { toPosix } from '../src/paths.js';
import { parseConfig } from '../src/config.js';

const counter = defaultCounter;
const names = (text: string, lang: Parameters<typeof detectStructure>[1]): string[] =>
  detectStructure(text, lang).symbols.map((s: CodeSymbol) => `${s.kind} ${s.parent !== undefined ? `${s.parent}.` : ''}${s.name}`);
const find = (text: string, lang: Parameters<typeof detectStructure>[1], name: string): CodeSymbol | undefined =>
  detectStructure(text, lang).symbols.find((s) => s.name === name);

describe('tokenizer', () => {
  it('splits camelCase, PascalCase, snake_case, kebab-case, acronyms and digits', () => {
    expect(splitIdentifier('getUserById')).toEqual(['get', 'user', 'by', 'id']);
    expect(splitIdentifier('HTTPServerError')).toEqual(['http', 'server', 'error']);
    expect(splitIdentifier('max_retry_count')).toEqual(['max', 'retry', 'count']);
    expect(splitIdentifier('rate-limit')).toEqual(['rate', 'limit']);
    expect(splitIdentifier('parseV2Header')).toEqual(['parse', 'v', '2', 'header']);
  });

  it('indexes the whole identifier, its parts and stems', () => {
    const tokens = indexTokens('verifyTokens(config.retryPolicy)');
    expect(tokens).toEqual(expect.arrayContaining(['verifytokens', 'verify', 'tokens', 'token', 'config', 'retrypolicy', 'retry', 'policy']));
  });

  it('meets in the middle: snake, camel and words give the same compound', () => {
    const query = parseQuery('maxRetries');
    expect(termMatches(query[0]!, new Set(indexTokens('const max_retries = 3')))).toBe(true);
    expect(termMatches(query[0]!, new Set(indexTokens('max-retries: 3')))).toBe(true);
  });

  it('drops stopwords but keeps words that are common identifiers', () => {
    const words = parseQuery('where is the function that gets the user list and sets a new map').map((t) => t.word);
    expect(words).not.toContain('where');
    expect(words).not.toContain('the');
    for (const kept of ['function', 'user', 'list', 'sets', 'new', 'map']) expect(words).toContain(kept);
  });

  it('keeps a query made only of stopwords instead of returning nothing', () => {
    expect(parseQuery('where is it').length).toBeGreaterThan(0);
  });

  it('stems plural and verb forms lightly', () => {
    expect(stem('tokens')).toBe('token');
    expect(stem('policies')).toBe('policy');
    expect(stem('caching')).toBe('cach');
    expect(stem('class')).toBe('class');
  });
});

describe('token counter', () => {
  it('is deterministic and roughly code-sized', () => {
    const c = new HeuristicTokenCounter();
    const code = 'export function verifyToken(token: string, secret: string): Claims {\n  return decode(token);\n}\n';
    const n = c.count(code);
    expect(n).toBe(c.count(code));
    expect(code.length / n).toBeGreaterThan(2.5);
    expect(code.length / n).toBeLessThan(5);
    expect(c.count('')).toBe(0);
  });
});

describe('budget enforcement', () => {
  const long = Array.from({ length: 400 }, (_, i) => `line ${i}: const value${i} = compute(${i}, "some text here");`).join('\n');
  it.each([64, 100, 300, 1000, 5000])('never exceeds %i tokens', (budget) => {
    const out = enforceBudget(long, budget, counter);
    expect(counter.count(out)).toBeLessThanOrEqual(budget);
    if (counter.count(long) > budget) expect(out).toMatch(/cut to fit budget_tokens/);
  });

  it('takeLines marks what it elided and stays inside the budget', () => {
    const lines = long.split('\n');
    const { text, kept } = takeLines(lines, 200, counter);
    expect(counter.count(text)).toBeLessThanOrEqual(200);
    expect(kept).toBeLessThan(lines.length);
    expect(text).toContain(`… ${lines.length - kept} lines elided …`);
  });

  it('returns short text unchanged', () => {
    expect(enforceBudget('hello', 64, counter)).toBe('hello');
  });
});

describe('masking', () => {
  it('blanks strings and comments but keeps positions', () => {
    const code = 'const a = "{ not a brace }"; // function fake() {\nconst re = /[{]/g; const t = `x ${y} {`;';
    const masked = maskCode(code, 'ts');
    expect(masked.length).toBe(code.length);
    expect(masked).not.toContain('{ not');
    expect(masked).not.toContain('function fake');
    expect((masked.match(/\{/g) ?? []).length).toBe(0);
  });

  it('treats Rust lifetimes as code, character literals as strings', () => {
    const masked = maskCode("fn f<'a>(x: &'a str) -> char { '{' }", 'rust');
    expect((masked.match(/\{/g) ?? []).length).toBe(1);
  });
});

describe('symbol detection per language', () => {
  it('TypeScript: classes, methods, functions, arrow consts, interfaces, types, overload-safe signatures', () => {
    const ts = [
      "import { a } from './a.js';",
      "import {",
      '  b,',
      "} from './b.js';",
      '',
      '/** Adds things. */',
      'export function add(a: number, b: number = 1): number {',
      "  const s = '}';",
      '  return a + b;',
      '}',
      '',
      'export const handler = async (req: Request) => {',
      '  return req;',
      '};',
      '',
      'export interface Options {',
      '  retries: number;',
      '}',
      '',
      "export type Mode = 'a' | 'b';",
      '',
      '@Injectable()',
      'export class Service extends Base {',
      '  private cache = new Map<string, number>();',
      '  constructor(private readonly dep: Dep) {',
      '    super();',
      '  }',
      '  async load(id: string): Promise<void> {',
      '    if (id) {',
      '      await this.dep.get(id);',
      '    }',
      '  }',
      '  static create = () => new Service(dep);',
      '}'
    ].join('\n');
    expect(names(ts, 'ts')).toEqual([
      'function add',
      'function handler',
      'interface Options',
      'property Options.retries',
      'type Mode',
      'class Service',
      'property Service.cache',
      'constructor Service.constructor',
      'method Service.load',
      'method Service.create'
    ]);
    const add = find(ts, 'ts', 'add')!;
    expect([add.start, add.line, add.end]).toEqual([6, 7, 10]);
    expect(add.doc).toBe('Adds things.');
    expect(add.signature).toBe('export function add(a: number, b: number = 1): number');
    expect(find(ts, 'ts', 'Service')!.start).toBe(22);
    expect(detectStructure(ts, 'ts').imports).toEqual({ count: 2, start: 1, end: 4 });
  });

  it('JavaScript test files: describe and it blocks', () => {
    const js = "describe('auth', () => {\n  it('logs in', () => {\n    expect(1).toBe(1);\n  });\n});\n";
    expect(names(js, 'js')).toEqual(['test auth', 'test logs in']);
  });

  it('Python: classes, methods, decorators, docstrings, nested functions excluded', () => {
    const py = [
      'import os',
      'from x import y',
      '',
      'LIMIT = 10',
      '',
      '@dataclass',
      'class Account:',
      '    """A ledger account."""',
      '',
      '    def balance(self,',
      '                as_of=None) -> int:',
      '        def inner():',
      '            return 1',
      '        return inner()',
      '',
      'async def fetch(url: str) -> bytes:',
      "    '''Downloads.'''",
      '    return b""',
      ''
    ].join('\n');
    expect(names(py, 'python')).toEqual(['const LIMIT', 'class Account', 'method Account.balance', 'function fetch']);
    const account = find(py, 'python', 'Account')!;
    expect([account.start, account.line, account.end]).toEqual([6, 7, 14]);
    expect(account.doc).toBe('A ledger account.');
    expect(find(py, 'python', 'fetch')!.doc).toBe('Downloads.');
    expect(find(py, 'python', 'balance')!.signature).toBe('def balance(self, as_of=None) -> int:');
  });

  it('Go: functions, methods with receivers, structs, interfaces', () => {
    const go = 'package x\n\nimport (\n\t"fmt"\n)\n\n// Queue holds jobs.\ntype Queue struct {\n\titems []int\n}\n\ntype Runner interface {\n\tRun() error\n}\n\nfunc (q *Queue) Push(v int) {\n\tq.items = append(q.items, v)\n}\n\nfunc New() *Queue {\n\treturn &Queue{}\n}\n';
    expect(names(go, 'go')).toEqual(['struct Queue', 'interface Runner', 'method Queue.Push', 'function New']);
    expect(find(go, 'go', 'Queue')!.doc).toBe('Queue holds jobs.');
    expect(find(go, 'go', 'Push')!.end).toBe(18);
  });

  it('Rust: fns, impl members, traits, structs, macro_rules', () => {
    const rs = "use std::fmt;\n\npub struct P { x: f64 }\n\nimpl fmt::Display for P {\n    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {\n        write!(f, \"{}\", self.x)\n    }\n}\n\npub trait Shape {\n    fn area(&self) -> f64;\n}\n\npub(crate) async fn run() {}\n\nmacro_rules! square { ($x:expr) => { $x * $x }; }\n";
    expect(names(rs, 'rust')).toEqual(['struct P', 'impl fmt::Display for P', 'method P.fmt', 'trait Shape', 'method Shape.area', 'function run', 'macro square']);
  });

  it('Java: class, constructor, methods with annotations and generics', () => {
    const java = 'package a;\n\nimport java.util.List;\n\npublic class Repo<T> {\n    private final List<T> items;\n\n    public Repo(List<T> items) {\n        this.items = items;\n    }\n\n    @Override\n    public <R> List<R> map(Function<T, R> f) {\n        return null;\n    }\n}\n';
    expect(names(java, 'java')).toEqual(['class Repo', 'constructor Repo.Repo', 'method Repo.map']);
    expect(find(java, 'java', 'map')!.start).toBe(12);
  });

  it('C#: namespace, Allman braces, properties, records, attributes', () => {
    const cs = 'using System;\n\nnamespace Shop.Core\n{\n    /// <summary>Sends mail.</summary>\n    public class Mailer\n    {\n        public int Sent { get; private set; }\n\n        [Obsolete]\n        public async Task SendAsync(string to)\n        {\n            await Task.Delay(1);\n        }\n    }\n\n    public record Mail(string To);\n}\n';
    expect(names(cs, 'csharp')).toEqual(['namespace Shop.Core', 'class Mailer', 'property Mailer.Sent', 'method Mailer.SendAsync', 'class Mail']);
    const send = find(cs, 'csharp', 'SendAsync')!;
    expect([send.start, send.line, send.end]).toEqual([10, 11, 14]);
    expect(find(cs, 'csharp', 'Mailer')!.doc).toBe('Sends mail.');
  });

  it('Solidity: contract members, modifiers, events, constructor', () => {
    const sol = 'pragma solidity ^0.8.0;\n\ncontract Vault {\n    event Deposited(address who);\n    modifier onlyOwner() {\n        _;\n    }\n    constructor() {}\n    function deposit() external payable onlyOwner {\n        emit Deposited(msg.sender);\n    }\n}\n';
    expect(names(sol, 'solidity')).toEqual(['contract Vault', 'event Vault.Deposited', 'modifier Vault.onlyOwner', 'constructor Vault.constructor', 'method Vault.deposit']);
  });

  it('Markdown by heading, ignoring code fences', () => {
    const md = '# Title\n\nIntro\n\n## Setup\n\n```bash\n# not a heading\n```\n\n## Usage\n\nText\n';
    const s = detectStructure(md, 'markdown').symbols;
    expect(s.map((x) => `${x.name}:${x.start}-${x.end}`)).toEqual(['Title:1-14', 'Setup:5-10', 'Usage:11-14']);
  });

  it('JSON, YAML and TOML by top-level key', () => {
    expect(detectStructure('{\n  "a": 1,\n  "b": {\n    "c": 2\n  }\n}\n', 'json').symbols.map((s) => s.name)).toEqual(['a', 'b']);
    expect(detectStructure('api:\n  port: 1\ndb:\n  url: x\n', 'yaml').symbols.map((s) => `${s.name}:${s.start}-${s.end}`)).toEqual(['api:1-2', 'db:3-4']);
    expect(detectStructure('[package]\nname = "x"\n\n[dependencies]\nserde = "1"\n', 'toml').symbols.map((s) => s.name)).toEqual(['package', 'dependencies']);
  });

  it('reads the leading module comment as file context', () => {
    expect(fileSummary('//! Great-circle distances.\n\nuse x;\n')).toBe('Great-circle distances.');
    expect(fileSummary('"""Billing ledger.\n\nMore text.\n"""\nimport os\n')).toBe('Billing ledger. More text.');
  });
});

describe('chunker', () => {
  const lines = (n: number, prefix = '  x();'): string[] => Array.from({ length: n }, () => prefix);

  it('keeps a small function as one chunk and splits a long class into members', () => {
    const text = ['export function small() {', ...lines(5), '}', '', 'export class Big {', ...[1, 2, 3].flatMap((i) => [`  m${i}() {`, ...lines(10, '    y();'), '  }']), '}'].join('\n');
    const chunks = chunkFile(text.split('\n'), detectStructure(text, 'ts'));
    expect(chunks.map((c) => c.label)).toEqual(['function small', 'class Big', 'method Big.m1', 'method Big.m2', 'method Big.m3', 'class Big']);
    expect(chunks.every((c) => c.end - c.start + 1 <= 60)).toBe(true);
  });

  it('falls back to overlapping windows for text without declarations', () => {
    const text = Array.from({ length: 100 }, (_, i) => `plain line ${i}`).join('\n');
    const chunks = chunkFile(text.split('\n'), detectStructure(text, 'text'));
    expect(chunks.length).toBeGreaterThan(2);
    expect((chunks[1] as { start: number }).start).toBeLessThan((chunks[0] as { end: number }).end);
  });
});

describe('command output distillation', () => {
  it('strips ANSI escapes and keeps the final state of carriage-return redraws', () => {
    expect(stripAnsi('\x1b[31mred\x1b[0m \x1b]8;;http://x\x07link\x1b]8;;\x07')).toBe('red link');
    expect(cleanOutput('progress 10%\rprogress 100%\ndone')).toEqual(['progress 100%', 'done']);
  });

  it('treats lines that differ only in numbers, times, hashes and paths as the same', () => {
    expect(lineTemplate('2026-01-02T10:00:00Z GET /a/b 200 12ms id=3f9a1c2b7d')).toBe(lineTemplate('2026-01-03T11:12:13Z GET /c/d 200 9ms id=0a1b2c3d4e'));
  });

  it('folds repeats into (xN), keeps errors with their stack frames, head and tail, and fits the budget', () => {
    const raw = [
      'starting build',
      ...Array.from({ length: 3000 }, (_, i) => `2026-01-01T00:00:${String(i % 60).padStart(2, '0')}Z INFO tick ${i} ok`),
      'Error: connection refused at db.connect',
      '    at connect (/app/src/db.ts:12:5)',
      '    at main (/app/src/index.ts:3:1)',
      ...Array.from({ length: 3000 }, (_, i) => `2026-01-01T01:00:${String(i % 60).padStart(2, '0')}Z INFO tock ${i} ok`),
      'finished with 1 error'
    ].join('\n');
    for (const budget of [150, 400, 800]) {
      const out = distill(raw, 'node app', budget, counter);
      expect(counter.count(out.text)).toBeLessThanOrEqual(budget);
      expect(out.text).toContain('Error: connection refused at db.connect');
      expect(out.text).toContain('/app/src/db.ts:12:5');
      expect(out.text).toContain('finished with 1 error');
    }
    const out = distill(raw, 'node app', 800, counter);
    expect(out.text).toMatch(/INFO tick 0 ok \(x299\d\)/);
    expect(out.text).toContain('starting build');
    expect(out.text).toMatch(/lines elided \(\d+-\d+\)/);
  });

  it('never folds distinct error lines together', () => {
    const raw = [...Array.from({ length: 400 }, (_, i) => `compiling module ${i}`), "a.ts(1,2): error TS2322: Type 'string' is not assignable", "b.ts(9,4): error TS2322: Type 'number' is not assignable"].join('\n');
    const out = distill(raw, 'tsc', 300, counter);
    expect(out.text).toContain('a.ts(1,2)');
    expect(out.text).toContain('b.ts(9,4)');
    expect(out.format).toBe('tsc');
  });

  it('returns small output verbatim', () => {
    expect(distill('ok\nall good', 'git status', 500, counter)).toMatchObject({ text: 'ok\nall good', format: 'verbatim' });
  });

  it('summarizes known formats', () => {
    expect(summarize([' Test Files  1 failed | 3 passed (4)', '      Tests  2 failed | 10 passed (12)', ' FAIL  a.test.ts > x > y'], 'vitest')?.format).toBe('vitest');
    expect(summarize(['Tests:       1 failed, 3 passed, 4 total'], 'jest')?.format).toBe('jest');
    expect(summarize(['FAILED t.py::test_a - assert 1', '==== 1 failed, 2 passed in 0.10s ===='], 'pytest')?.summary[0]).toBe('1 failed, 2 passed in 0.10s');
    expect(summarize(['test result: FAILED. 1 passed; 1 failed;'], 'cargo test')?.format).toBe('cargo test');
    expect(summarize(['--- FAIL: TestX (0.00s)', 'FAIL\tpkg\t0.1s'], 'go test')?.format).toBe('go test');
    expect(summarize(['npm warn deprecated a@1: old', 'added 3 packages in 1s'], 'npm install')?.format).toBe('npm');
    expect(summarize(['commit 0123456789abcdef0123456789abcdef01234567', 'Author: A <a@x>', 'Date:   Mon Mar 2 2026', '', '    subject line'], 'git log')?.summary[1]).toContain('subject line');
    expect(summarize(['diff --git a/x b/x', '@@ -1 +1 @@', '-a', '+b'], 'git diff')?.summary[0]).toBe('git diff: 1 file, +1 -1');
    expect(summarize([' M src/a.ts', '?? tmp/b'], 'git status --short')?.summary[0]).toBe('git status: M 1, untracked 1');
  });
});

describe('output store', () => {
  it('hands out handles, evicts the oldest by count and by size', () => {
    const store = new OutputStore(2, 10_000_000);
    const a = store.put('a', 0, ['1']);
    const b = store.put('b', 0, ['2']);
    const c = store.put('c', 0, ['3']);
    expect([a.handle, b.handle, c.handle]).toEqual(['r1', 'r2', 'r3']);
    expect(store.get('r1')).toBeUndefined();
    expect(store.get('r3')?.lines).toEqual(['3']);
    const small = new OutputStore(10, 1_000_000);
    small.put('big1', 0, ['x'.repeat(300_000)]);
    small.put('big2', 0, ['y'.repeat(300_000)]);
    expect(small.get('r1')).toBeUndefined();
    expect(small.get('r2')).toBeDefined();
  });
});

describe('hybrid retrieval pieces', () => {
  it('reciprocal-rank fusion rewards documents ranked well by both', () => {
    const fused = reciprocalRankFusion([
      ['a', 'b', 'c'],
      ['b', 'd', 'a']
    ]);
    expect(fused[0]?.id).toBe('b');
    expect(fused.map((f) => f.id)).toEqual(expect.arrayContaining(['a', 'b', 'c', 'd']));
  });

  it('the hashing embedder is deterministic and similarity tracks token overlap', async () => {
    const e = new HashingEmbedder(128);
    const [a, b, c] = await e.embed(['verify jwt token signature', 'verify the token signature', 'render invoice pdf']);
    expect(cosine(a!, a!)).toBeCloseTo(1, 5);
    expect(cosine(a!, b!)).toBeGreaterThan(cosine(a!, c!));
    const [again] = await e.embed(['verify jwt token signature']);
    expect(Array.from(again!)).toEqual(Array.from(a!));
  });
});

describe('paths and config', () => {
  it('reports forward slashes', () => {
    expect(toPosix('src\\auth\\jwt.ts')).toBe('src/auth/jwt.ts');
  });

  it('rejects unknown configuration keys with a message that names them', () => {
    expect(() => parseConfig({ run: { allow: [{ command: '/bin/sh' }] } })).toThrow(/run\.allow\.0\.command/);
    expect(() => parseConfig({ nope: 1 })).toThrow(/invalid configuration/);
  });
});
