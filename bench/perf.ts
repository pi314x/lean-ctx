/**
 * Indexing and query timings on any folder, read-only: the index goes to the OS temp directory.
 *
 *   npm run perf -- --root ../some-project [--ignore '!dist/'] [--queries 30]
 */
import { createHash } from 'node:crypto';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { defaultConfig } from '../src/config.js';
import { Engine } from '../src/engine.js';
import { ProjectIndex } from '../src/index-db.js';
import { silentLog } from '../src/log.js';
import { defaultCounter } from '../src/tokens.js';

const argv = process.argv.slice(2);
let root = process.cwd();
const ignore: string[] = [];
let queries = 30;
for (let i = 0; i < argv.length; i += 1) {
  const a = argv[i];
  const v = argv[i + 1] ?? '';
  if (a === '--root') root = v;
  else if (a === '--ignore') ignore.push(v);
  else if (a === '--queries') queries = Number(v);
  else throw new Error(`unknown argument ${a}`);
  i += 1;
}
root = resolve(root);
const cacheDir = join(tmpdir(), `lean-context-perf-${createHash('md5').update(root).digest('hex').slice(0, 10)}`);
rmSync(cacheDir, { recursive: true, force: true });

const index = new ProjectIndex({ root, cacheDir, counter: defaultCounter, walk: { maxFileBytes: 1_000_000, maxFiles: 200_000, ignore }, log: silentLog, watch: true });
const cold = index.refresh();
const warm = index.refresh();
const engine = new Engine(index, defaultConfig(), defaultCounter);

const words = ['config', 'error handling', 'parse options', 'retry', 'cache', 'request timeout', 'validate input', 'read file', 'logger', 'test helper', 'serialize json', 'connection', 'token', 'schema', 'stream', 'path resolve', 'event emitter', 'buffer', 'promise', 'format date'];
const times: number[] = [];
for (let i = 0; i < queries; i += 1) {
  const started = performance.now();
  await engine.measure('ctx_search', { query: words[i % words.length] as string });
  times.push(performance.now() - started);
}
times.sort((a, b) => a - b);
const p = (q: number): number => times[Math.min(times.length - 1, Math.floor(q * times.length))] as number;
const report = {
  root,
  files: cold.files,
  chunks: index.chunkCount(),
  coldIndexMs: cold.ms,
  noChangeRescanMs: warm.ms,
  queryMs: { median: Number(p(0.5).toFixed(1)), p90: Number(p(0.9).toFixed(1)), max: Number((times[times.length - 1] ?? 0).toFixed(1)) },
  note: 'Queries run with the file watcher on (freshness = processing watcher events). Without a watcher every query also pays noChangeRescanMs for a full stat walk.'
};
index.close();
rmSync(cacheDir, { recursive: true, force: true });
process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
