import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach } from 'vitest';
import { defaultConfig, parseConfig, type Config } from '../src/config.js';
import type { Embedder } from '../src/embed.js';
import { Engine } from '../src/engine.js';
import { ProjectIndex } from '../src/index-db.js';
import type { LedgerRecorder } from '../src/ledger.js';
import { silentLog } from '../src/log.js';
import { defaultCounter } from '../src/tokens.js';

export const FIXTURE = join(process.cwd(), 'bench', 'fixtures', 'repo');

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    try {
      cleanup();
    } catch {
      // Windows may still hold a handle for a moment; the OS temp dir is cleaned eventually.
    }
  }
});

export function tempDir(prefix = 'lean-context-test-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A throwaway project with the given files. */
export function tempRepo(files: Record<string, string>): string {
  const root = tempDir();
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  return root;
}

export function engineFor(
  root: string,
  options: { config?: unknown; embedder?: Embedder; cacheDir?: string; ledger?: LedgerRecorder } = {}
): { engine: Engine; index: ProjectIndex; config: Config } {
  const config = options.config === undefined ? defaultConfig() : parseConfig(options.config);
  const index = new ProjectIndex({
    root,
    cacheDir: options.cacheDir ?? tempDir('lean-context-cache-'),
    counter: defaultCounter,
    walk: { maxFileBytes: config.index.maxFileBytes, maxFiles: config.index.maxFiles, ignore: config.index.ignore },
    log: silentLog,
    ...(options.embedder !== undefined && { embedder: options.embedder })
  });
  cleanups.push(() => index.close());
  return { engine: new Engine(index, config, defaultCounter, options.ledger), index, config };
}

export const tokens = (text: string): number => defaultCounter.count(text);
