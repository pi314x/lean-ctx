/**
 * Writes the command-output fixtures under bench/fixtures/logs/. Deterministic (seeded), so the files are
 * reproducible; they are committed, and this script documents how they were made. Formats follow what the
 * real tools print (vitest 3, jest 29, tsc 5, pytest 8, npm 10, cargo 1.8x, go 1.22, git 2.4x).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, 'fixtures', 'logs');
mkdirSync(out, { recursive: true });

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = rng(42);
const pick = <T>(items: T[]): T => items[Math.floor(rand() * items.length)] as T;
const int = (lo: number, hi: number): number => lo + Math.floor(rand() * (hi - lo + 1));
const hex = (n: number): string => Array.from({ length: n }, () => '0123456789abcdef'[int(0, 15)]).join('');
const GREEN = '\x1b[32m';
const RED = '\x1b[31m';
const DIM = '\x1b[2m';
const RESET = '\x1b[0m';
const AREAS = ['auth', 'orders', 'http', 'store', 'util', 'db', 'billing', 'inventory', 'notify', 'geo', 'dispatch', 'pricing'];
const WORDS = ['creates', 'rejects', 'handles', 'returns', 'parses', 'caches', 'retries', 'validates', 'refunds', 'expires', 'rounds', 'merges', 'sorts', 'locks'];
const OBJECTS = ['an empty list', 'a missing key', 'unicode input', 'a large payload', 'concurrent calls', 'an expired token', 'a negative amount', 'the default config', 'a closed pool', 'duplicate ids'];
const testName = (): string => `${pick(WORDS)} ${pick(OBJECTS)}`;
const write = (name: string, lines: string[]): void => writeFileSync(join(out, name), `${lines.join('\n')}\n`);

// 1. vitest: 180 passing files, one failing assertion with a code frame.
{
  const lines: string[] = ['', ` ${DIM}RUN${RESET}  v3.2.4 /work/shipyard/services/api`, ''];
  for (let i = 0; i < 180; i += 1) {
    const area = pick(AREAS);
    lines.push(` ${GREEN}✓${RESET} tests/${area}/${area}_${i}.test.ts (${int(3, 30)} tests) ${int(4, 400)}ms`);
    if (i === 97) lines.push(` ${RED}❯${RESET} tests/pricing.test.ts (9 tests | 1 failed) 41ms`, `   ${RED}×${RESET} computeTax > spreads the discount over lines before tax 6ms`, `     → expected 343 to be 342 // Object.is equality`);
  }
  lines.push(
    '',
    `${RED}⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯${RESET}`,
    '',
    ` ${RED}FAIL${RESET}  tests/pricing.test.ts > computeTax > spreads the discount over lines before tax`,
    `${RED}AssertionError: expected 343 to be 342 // Object.is equality${RESET}`,
    '',
    `${GREEN}- Expected${RESET}`,
    `${RED}+ Received${RESET}`,
    '',
    `${GREEN}- 342${RESET}`,
    `${RED}+ 343${RESET}`,
    '',
    ` ❯ tests/pricing.test.ts:54:72`,
    '     52|',
    "     53|   it('spreads the discount over lines before tax', () => {",
    "     54|     expect(computeTax([item('a', 1000), item('b', 1000)], 200, 'DE')).toBe(342);",
    '       |                                                                        ^',
    '     55|   });',
    '     56| });',
    '',
    `${RED}⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯${RESET}`,
    '',
    ` Test Files  ${RED}1 failed${RESET} | ${GREEN}180 passed${RESET} (181)`,
    `      Tests  ${RED}1 failed${RESET} | ${GREEN}2140 passed${RESET} (2141)`,
    '   Start at  10:42:17',
    '   Duration  48.21s (transform 2.1s, setup 0ms, collect 9.8s, tests 31.4s, environment 12ms, prepare 18.2s)',
    ''
  );
  write('vitest-fail.log', lines);
}

// 2. vitest verbose reporter: every test on its own line (the case that floods context).
{
  const lines: string[] = ['', ' RUN  v3.2.4 /work/shipyard/services/api', ''];
  for (let f = 0; f < 60; f += 1) {
    const area = pick(AREAS);
    for (let t = 0; t < 25; t += 1) lines.push(`   ✓ tests/${area}/${area}_${f}.test.ts > ${area} > ${testName()} ${int(0, 40)}ms`);
    if (f === 41) {
      lines.push('   × tests/auth/session.test.ts > SessionStore > touch > expires an idle session 3ms');
    }
  }
  lines.push(
    '',
    '⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯',
    '',
    ' FAIL  tests/auth/session.test.ts > SessionStore > touch > expires an idle session',
    "AssertionError: expected [Function] to throw error including 'session expired' but got 'unknown session'",
    '',
    ' ❯ tests/auth/session.test.ts:42:43',
    '     40|     const session = store.create(\'u1\');',
    '     41|     clock.advance(31 * 60_000);',
    "     42|     expect(() => store.touch(session.id)).toThrow('session expired');",
    '       |                                           ^',
    '     43|   });',
    '',
    ' Test Files  1 failed | 59 passed (60)',
    '      Tests  1 failed | 1500 passed (1501)',
    '   Duration  21.07s'
  );
  write('vitest-verbose-fail.log', lines);
}

// 3. jest: console noise from passing suites, one failure.
{
  const lines: string[] = [];
  for (let i = 0; i < 120; i += 1) {
    const area = pick(AREAS);
    lines.push(`PASS src/${area}/${area}${i}.test.js (${(rand() * 3).toFixed(3)} s)`);
    if (i % 3 === 0) {
      lines.push('  ● Console', '', `    console.log`, `      [${area}] connected to test database in ${int(2, 90)}ms`, '', `      at Object.log (src/${area}/setup.js:${int(5, 60)}:${int(3, 20)})`, '');
    }
  }
  lines.push(
    'FAIL src/auth/session.test.js',
    '  ● SessionStore › touch › expires an idle session',
    '',
    '    expect(received).toThrow(expected)',
    '',
    '    Expected substring: "session expired"',
    '    Received message:   "unknown session"',
    '',
    '      40 |     const session = store.create(\'u1\');',
    '      41 |     clock.advance(31 * 60_000);',
    "    > 42 |     expect(() => store.touch(session.id)).toThrow('session expired');",
    '         |                                           ^',
    '      43 |   });',
    '',
    '      at Object.<anonymous> (src/auth/session.test.js:42:43)',
    '',
    'Test Suites: 1 failed, 120 passed, 121 total',
    'Tests:       1 failed, 1404 passed, 1405 total',
    'Snapshots:   0 total',
    'Time:        38.114 s',
    'Ran all test suites.'
  );
  write('jest-fail.log', lines);
}

// 4. A monorepo build: turbo-style prefixed noise, then three tsc errors.
{
  const lines: string[] = ['> shipyard@1.0.0 build', '> turbo run build', '', '• Packages in scope: @shipyard/api, @shipyard/web, @shipyard/shared, @shipyard/ui', '• Running build in 4 packages', ''];
  for (let i = 0; i < 700; i += 1) {
    const pkg = pick(['@shipyard/web', '@shipyard/ui', '@shipyard/shared']);
    lines.push(`${pkg}:build: ${pick(['transforming', 'rendering chunks', 'computing gzip size', 'transpiling'])} (${int(1, 999)}) ${pick(AREAS)}/${pick(['index', 'utils', 'types', 'view'])}.tsx`);
  }
  lines.push(
    '@shipyard/api:build: cache miss, executing 5f2c1a9e4b7d3c10',
    '@shipyard/api:build: > @shipyard/api@1.8.0 build',
    '@shipyard/api:build: > tsc -p .',
    '@shipyard/api:build: ',
    "@shipyard/api:build: src/orders/orderService.ts(118,11): error TS2345: Argument of type 'string | undefined' is not assignable to parameter of type 'string'.",
    "@shipyard/api:build:   Type 'undefined' is not assignable to type 'string'.",
    "@shipyard/api:build: src/auth/session.ts(64,7): error TS2322: Type 'number' is not assignable to type 'string'.",
    "@shipyard/api:build: src/http/router.ts(97,25): error TS7006: Parameter 'key' implicitly has an 'any' type.",
    '@shipyard/api:build: ',
    '@shipyard/api:build: Found 3 errors in 3 files.',
    '@shipyard/api:build: ',
    '@shipyard/api:build: Errors  Files',
    '@shipyard/api:build:      1  src/orders/orderService.ts:118',
    '@shipyard/api:build:      1  src/auth/session.ts:64',
    '@shipyard/api:build:      1  src/http/router.ts:97',
    '@shipyard/api:build: ERROR: command finished with error: command (/work/shipyard/services/api) npm run build exited (2)',
    '',
    ' Tasks:    3 successful, 4 total',
    'Cached:    2 cached, 4 total',
    '  Time:    41.204s',
    'Failed:    @shipyard/api#build',
    '',
    ' ERROR  run failed: command  exited (2)'
  );
  write('tsc-build-fail.log', lines);
}

// 5. pytest: progress dots, a pile of warnings, one failure.
{
  const lines: string[] = [
    '============================= test session starts ==============================',
    'platform linux -- Python 3.12.4, pytest-8.3.2, pluggy-1.5.0',
    'rootdir: /work/shipyard/workers/billing',
    'configfile: pyproject.toml',
    'plugins: cov-5.0.0, xdist-3.6.1',
    'collected 412 items',
    ''
  ];
  const modules = ['test_currency', 'test_invoice', 'test_scheduler', 'test_ledger', 'test_dunning', 'test_fx', 'test_exports'];
  for (let i = 0; i < 40; i += 1) {
    const mod = modules[i % modules.length] as string;
    const dots = '.'.repeat(int(6, 14));
    lines.push(`tests/${mod}_${i}.py ${mod === 'test_ledger' && i === 3 ? `${dots.slice(0, 3)}F${dots.slice(3)}` : dots}${' '.repeat(int(1, 20))}[${String(Math.min(100, Math.round((i + 1) * 2.5))).padStart(3)}%]`);
  }
  lines.push('', '=================================== FAILURES ===================================', '________________________ test_reverse_restores_balances ________________________', '');
  lines.push(
    'ledger = <billing.ledger.Ledger object at 0x7f3a2c1d5e10>',
    '',
    '    def test_reverse_restores_balances(ledger: Ledger) -> None:',
    '        ledger.transfer("e6", "1000", "4000", Money(Decimal("7.50"), "EUR"), "sale")',
    '        ledger.reverse("e6", "customer cancelled")',
    '>       assert ledger.balance("1000") == Decimal("0")',
    "E       AssertionError: assert Decimal('15.00') == Decimal('0')",
    "E        +  where Decimal('15.00') = <bound method Ledger.balance of <billing.ledger.Ledger object at 0x7f3a2c1d5e10>>('1000')",
    '',
    'tests/test_ledger.py:47: AssertionError',
    '=============================== warnings summary ==============================='
  );
  for (let i = 0; i < 200; i += 1) {
    lines.push(`tests/${pick(modules)}_${int(0, 39)}.py::test_${pick(['rounding', 'convert', 'allocate', 'render', 'schedule', 'parse'])}_${int(1, 30)}`);
    lines.push(`  /work/shipyard/.venv/lib/python3.12/site-packages/dateutil/tz/tz.py:37: DeprecationWarning: datetime.datetime.utcfromtimestamp() is deprecated and scheduled for removal in a future version.`);
    lines.push('');
  }
  lines.push(
    '-- Docs: https://docs.pytest.org/en/stable/how-to/capture-warnings.html',
    '=========================== short test summary info ============================',
    "FAILED tests/test_ledger.py::test_reverse_restores_balances - AssertionError: assert Decimal('15.00') == Decimal('0')",
    '================= 1 failed, 411 passed, 200 warnings in 12.84s ================='
  );
  write('pytest-fail.log', lines);
}

// 6. npm install: hundreds of deprecation warnings, then a peer-dependency conflict.
{
  const lines: string[] = [];
  const pkgs = ['glob', 'rimraf', 'inflight', 'request', 'har-validator', 'uuid', 'querystring', 'svgo', 'stable', 'w3c-hr-time', 'domexception', 'abab', 'sourcemap-codec', 'rollup-plugin-terser', 'core-js', 'popper.js', 'left-pad', 'urix', 'resolve-url', 'source-map-resolve'];
  for (let i = 0; i < 320; i += 1) {
    const pkg = pick(pkgs);
    lines.push(`npm warn deprecated ${pkg}@${int(1, 9)}.${int(0, 20)}.${int(0, 9)}: ${pick(['This package is no longer supported.', 'Rimraf versions prior to v4 are no longer supported', 'Please upgrade to a maintained version.', 'This module is not supported, and leaks memory. Do not use it.', 'Use your platform\'s native atob() and btoa() methods instead'])}`);
  }
  lines.push(
    'npm error code ERESOLVE',
    'npm error ERESOLVE unable to resolve dependency tree',
    'npm error',
    'npm error While resolving: @shipyard/web@2.3.0',
    'npm error Found: react@18.3.1',
    'npm error node_modules/react',
    'npm error   react@"^18.3.1" from the root project',
    'npm error',
    'npm error Could not resolve dependency:',
    'npm error peer react@"^17.0.0" from legacy-widget@2.4.1',
    'npm error node_modules/legacy-widget',
    'npm error   legacy-widget@"^2.4.0" from the root project',
    'npm error',
    'npm error Fix the upstream dependency conflict, or retry',
    'npm error this command with --force or --legacy-peer-deps',
    'npm error to accept an incorrect (and potentially broken) dependency resolution.',
    'npm error',
    'npm error',
    'npm error For a full report see:',
    'npm error /home/dev/.npm/_logs/2026-03-02T10_15_22_114Z-eresolve-report.txt',
    'npm error A complete log of this run can be found in: /home/dev/.npm/_logs/2026-03-02T10_15_22_114Z-debug-0.log'
  );
  write('npm-install-fail.log', lines);
}

// 7. cargo test: compile noise, many passing tests, one panic.
{
  const lines: string[] = [];
  const crates = ['serde', 'serde_json', 'syn', 'quote', 'proc-macro2', 'libc', 'cfg-if', 'itoa', 'ryu', 'memchr', 'regex', 'regex-syntax', 'aho-corasick', 'once_cell', 'approx', 'num-traits', 'autocfg', 'smallvec', 'hashbrown', 'indexmap'];
  for (let i = 0; i < 140; i += 1) lines.push(`   Compiling ${pick(crates)} v${int(0, 2)}.${int(0, 40)}.${int(0, 20)}`);
  lines.push('   Compiling geo-routing v0.4.2 (/work/shipyard/crates/geo)', '    Finished `test` profile [unoptimized + debuginfo] target(s) in 38.72s', '     Running unittests src/lib.rs (target/debug/deps/geo_routing-3f9a1c2b7d4e5f60)', '', 'running 212 tests');
  for (let i = 0; i < 211; i += 1) lines.push(`test ${pick(['route', 'haversine', 'parser'])}::tests::${pick(WORDS)}_${pick(['empty', 'single', 'many', 'dms', 'uri', 'pair'])}_${i} ... ok`);
  lines.splice(lines.length - 40, 0, 'test parser::tests::parses_dms ... FAILED');
  lines.push(
    '',
    'failures:',
    '',
    '---- parser::tests::parses_dms stdout ----',
    "thread 'parser::tests::parses_dms' panicked at src/parser.rs:118:9:",
    'assertion failed: (c.lon() - 13.405).abs() < 1e-3',
    'note: run with `RUST_BACKTRACE=1` environment variable to display a backtrace',
    '',
    '',
    'failures:',
    '    parser::tests::parses_dms',
    '',
    'test result: FAILED. 211 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.42s',
    '',
    'error: test failed, to rerun pass `--lib`'
  );
  write('cargo-test-fail.log', lines);
}

// 8. go test -v: many RUN/PASS pairs, one FAIL.
{
  const lines: string[] = [];
  const tests = ['TestQueuePushPop', 'TestQueuePriority', 'TestQueueClose', 'TestBackoffDelay', 'TestBackoffCap', 'TestHealthReady', 'TestHealthNotFound', 'TestWorkerPoolRetries', 'TestWorkerPoolTimeout', 'TestSafeCallPanics'];
  for (let i = 0; i < 260; i += 1) {
    const name = `${pick(tests)}/case_${i}`;
    lines.push(`=== RUN   ${name}`, `--- PASS: ${name} (0.${String(int(0, 99)).padStart(2, '0')}s)`);
    if (i === 180) {
      lines.push(
        '=== RUN   TestWorkerPoolDeadLetters',
        '    worker_test.go:88: expected 1 dead letter, got 0',
        '--- FAIL: TestWorkerPoolDeadLetters (0.21s)'
      );
    }
  }
  lines.push('FAIL', 'FAIL\tgithub.com/shipyard/dispatcher\t3.412s', 'ok  \tgithub.com/shipyard/dispatcher/internal/clock\t0.011s', 'FAIL');
  write('go-test-fail.log', lines);
}

// 9. An application log: thousands of near-identical lines, one stack trace in the middle.
{
  const lines: string[] = [];
  let t = Date.UTC(2026, 2, 2, 10, 0, 0);
  for (let i = 0; i < 6000; i += 1) {
    t += int(5, 900);
    const ts = new Date(t).toISOString();
    if (i === 3170) {
      lines.push(
        `${ts} ERROR unhandled error requestId=${hex(8)}-${hex(4)}-${hex(4)}-${hex(4)}-${hex(12)} TypeError: Cannot read properties of undefined (reading 'amount')`,
        '    at priceOrder (/app/services/api/dist/orders/pricing.js:118:41)',
        '    at OrderService.price (/app/services/api/dist/orders/orderService.js:164:12)',
        '    at async OrderService.place (/app/services/api/dist/orders/orderService.js:86:20)',
        '    at async /app/node_modules/router/lib/layer.js:42:5',
        '    at async Router.handle (/app/node_modules/router/lib/index.js:301:9)'
      );
      continue;
    }
    const roll = rand();
    if (roll < 0.55) lines.push(`${ts} INFO request method=GET path=/healthz status=200 ms=${int(0, 3)} requestId=${hex(8)}-${hex(4)}-${hex(4)}-${hex(4)}-${hex(12)}`);
    else if (roll < 0.9) lines.push(`${ts} INFO request method=${pick(['GET', 'POST'])} path=/orders/${hex(8)} status=${pick([200, 200, 201, 404])} ms=${int(3, 120)} requestId=${hex(8)}-${hex(4)}-${hex(4)}-${hex(4)}-${hex(12)}`);
    else if (roll < 0.985) lines.push(`${ts} DEBUG pool stats total=${int(2, 20)} idle=${int(0, 10)} waiting=0`);
    else lines.push(`${ts} WARN slow query ms=${int(500, 3000)} sql="SELECT body FROM orders WHERE id = $1"`);
  }
  write('app-server.log', lines);
}

// 10. git log (default format), 150 commits.
{
  const lines: string[] = [];
  const authors = ['Ada Builder <ada@example.com>', 'Lin Ops <lin@example.com>', 'Sam Review <sam@example.com>'];
  const subjects = ['fix(orders): re-price on place', 'feat(auth): rotate signing keys', 'chore: bump vitest', 'refactor(http): compose middleware', 'fix(billing): close periods monthly', 'docs: runbook for 429s', 'feat(geo): 2-opt improvement', 'test(dispatch): dead letters'];
  let t = Date.UTC(2026, 2, 2, 9, 0, 0);
  for (let i = 0; i < 150; i += 1) {
    const subject = i === 0 ? 'fix(pricing): spread discount before tax rounding' : `${pick(subjects)} (#${1200 - i})`;
    lines.push(`commit ${hex(40)}`, `Author: ${pick(authors)}`, `Date:   ${new Date(t).toUTCString().replace('GMT', '+0000')}`, '', `    ${subject}`, '', `    ${pick(['Keeps totals stable across retries.', 'Follow-up to review comments.', 'No behaviour change.', 'Covers the edge case from the incident.'])}`, '');
    t -= int(3600_000, 3 * 86_400_000);
  }
  write('git-log.log', lines);
}

process.stdout.write(`wrote logs to ${out}\n`);
