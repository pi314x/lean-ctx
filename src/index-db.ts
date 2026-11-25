import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, watch, writeFileSync, type FSWatcher } from 'node:fs';
import { join } from 'node:path';
import { chunkFile } from './chunker.js';
import { Db } from './db.js';
import { cosine, type Embedder } from './embed.js';
import { langOf } from './lang.js';
import { messageOf, type Logger } from './log.js';
import { PathGuard, toPosix } from './paths.js';
import { detectStructure, fileSummary } from './symbols.js';
import { indexTokens, splitIdentifier } from './tokenize.js';
import type { TokenCounter } from './tokens.js';
import { CACHE_DIR, IgnoreRules, isIndexable, walk, type FileEntry, type WalkOptions } from './walk.js';

const SCHEMA_VERSION = '5';
/** Claude Code's Read tool returns at most 2000 lines by default; baselines for "read the whole file" stop there. */
export const READ_TOOL_LINE_CAP = 2000;
/** Even with a watcher, re-walk the tree this often in case an event was missed. */
const FULL_RESCAN_MS = 60_000;
/** Without a watcher, re-walk before every query (a stat walk: milliseconds on small trees, see docs/benchmark.md). */
const POLL_RESCAN_MS = 0;

export interface FileRow {
  id: number;
  path: string;
  size: number;
  mtime: number;
  hash: string;
  lang: string;
  lines: number;
  tokens: number;
  readTokens: number;
}

export interface CandidateRow {
  id: number;
  fileId: number;
  path: string;
  start: number;
  end: number;
  label: string;
  kind: string;
  names: string;
  text: string;
  bm25: number;
}

export interface SymbolRow {
  path: string;
  name: string;
  kind: string;
  parent: string | null;
  start: number;
  line: number;
  end: number;
  signature: string;
}

export interface RefreshReport {
  files: number;
  added: number;
  updated: number;
  removed: number;
  skipped: number;
  ms: number;
}

export interface StatRow {
  tool: string;
  calls: number;
  baseline: number;
  returned: number;
}

export interface IndexOptions {
  root: string;
  cacheDir?: string;
  counter: TokenCounter;
  walk: WalkOptions;
  embedder?: Embedder;
  log: Logger;
  watch?: boolean;
}

const sha1 = (text: string): string => createHash('sha1').update(text).digest('hex');

const ftsText = (tokens: string[]): string => tokens.join(' ');

export function pathTokens(path: string): string[] {
  const out: string[] = [];
  for (const segment of path.split(/[/\\.]+/)) {
    if (segment === '') continue;
    out.push(...indexTokens(segment));
    out.push(...splitIdentifier(segment));
  }
  return out;
}

/**
 * The project index: files, chunks with a BM25 full-text table, symbols, and the persisted savings statistics.
 * One SQLite file under `<root>/.lean-context/` (or `cacheDir`).
 */
export class ProjectIndex {
  readonly root: string;
  readonly guard: PathGuard;
  readonly cacheDir: string;
  private readonly db: Db;
  private readonly counter: TokenCounter;
  private readonly walkOptions: WalkOptions;
  private readonly embedder: Embedder | undefined;
  private readonly log: Logger;
  private watcher: FSWatcher | undefined;
  private readonly dirty = new Set<string>();
  private lastFullScan = 0;
  private rules: IgnoreRules;

  constructor(options: IndexOptions) {
    this.guard = new PathGuard(options.root);
    this.root = this.guard.root;
    this.cacheDir = options.cacheDir ?? join(this.root, CACHE_DIR);
    this.counter = options.counter;
    this.walkOptions = options.walk;
    this.embedder = options.embedder;
    this.log = options.log;
    this.rules = new IgnoreRules(this.root, this.walkOptions.ignore);
    mkdirSync(this.cacheDir, { recursive: true });
    const selfIgnore = join(this.cacheDir, '.gitignore');
    // The cache ignores itself, so the project's own .gitignore never needs editing.
    if (!existsSync(selfIgnore)) writeFileSync(selfIgnore, '*\n');
    this.db = new Db(join(this.cacheDir, 'index.db'));
    this.migrate();
    if (options.watch === true) this.startWatching();
  }

  private migrate(): void {
    this.db.raw.exec(`
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS stats (tool TEXT PRIMARY KEY, calls INTEGER NOT NULL, baseline INTEGER NOT NULL, returned INTEGER NOT NULL);
    `);
    const version = this.db.get<{ value: string }>("SELECT value FROM meta WHERE key = 'schema'")?.value;
    const method = this.db.get<{ value: string }>("SELECT value FROM meta WHERE key = 'counter'")?.value;
    if (version !== SCHEMA_VERSION || method !== this.counter.method) {
      this.db.raw.exec(`
        DROP TABLE IF EXISTS chunks_fts; DROP TABLE IF EXISTS vectors; DROP TABLE IF EXISTS symbols;
        DROP TABLE IF EXISTS chunks; DROP TABLE IF EXISTS files;
      `);
    }
    this.db.raw.exec(`
      CREATE TABLE IF NOT EXISTS files (
        id INTEGER PRIMARY KEY, path TEXT NOT NULL UNIQUE, size INTEGER NOT NULL, mtime REAL NOT NULL, hash TEXT NOT NULL,
        lang TEXT NOT NULL, lines INTEGER NOT NULL, tokens INTEGER NOT NULL, read_tokens INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS chunks (
        id INTEGER PRIMARY KEY, file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
        start INTEGER NOT NULL, "end" INTEGER NOT NULL, label TEXT NOT NULL, kind TEXT NOT NULL, names TEXT NOT NULL, text TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS chunks_file ON chunks(file_id);
      CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(name, path, body, content='', contentless_delete=1, tokenize='unicode61 remove_diacritics 2');
      CREATE TABLE IF NOT EXISTS symbols (
        file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE, name TEXT NOT NULL, lname TEXT NOT NULL, kind TEXT NOT NULL,
        parent TEXT, start INTEGER NOT NULL, line INTEGER NOT NULL, "end" INTEGER NOT NULL, signature TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS symbols_lname ON symbols(lname);
      CREATE TABLE IF NOT EXISTS vectors (chunk_id INTEGER PRIMARY KEY REFERENCES chunks(id) ON DELETE CASCADE, vec BLOB NOT NULL);
    `);
    this.db.run("INSERT OR REPLACE INTO meta (key, value) VALUES ('schema', ?)", SCHEMA_VERSION);
    this.db.run("INSERT OR REPLACE INTO meta (key, value) VALUES ('counter', ?)", this.counter.method);
  }

  private startWatching(): void {
    try {
      this.watcher = watch(this.root, { recursive: true }, (_event, filename) => {
        if (filename === null) return;
        const rel = toPosix(filename.toString());
        if (rel.startsWith(`${CACHE_DIR}/`) || rel.startsWith('.git/') || rel.includes('node_modules/')) return;
        this.dirty.add(rel);
      });
      this.watcher.on('error', (error) => {
        this.log(`file watcher stopped (${messageOf(error)}); falling back to re-scanning before queries`);
        this.watcher?.close();
        this.watcher = undefined;
      });
      this.watcher.unref();
    } catch (error) {
      this.log(`no recursive file watcher on this platform (${messageOf(error)}); re-scanning before queries instead`);
      this.watcher = undefined;
    }
  }

  get watching(): boolean {
    return this.watcher !== undefined;
  }

  close(): void {
    this.watcher?.close();
    this.db.close();
  }

  /** Makes the index match the disk before a query. Cheap when nothing changed. */
  ensureFresh(): void {
    const now = Date.now();
    const interval = this.watcher !== undefined ? FULL_RESCAN_MS : POLL_RESCAN_MS;
    if (now - this.lastFullScan >= interval) {
      this.dirty.clear();
      this.refresh();
      return;
    }
    if (this.dirty.size === 0) return;
    const paths = [...this.dirty];
    this.dirty.clear();
    if (paths.some((p) => p.endsWith('.gitignore'))) {
      this.rules = new IgnoreRules(this.root, this.walkOptions.ignore);
      this.refresh();
      return;
    }
    this.db.transaction(() => {
      for (const rel of paths) this.syncPath(rel);
    });
  }

  /** Re-checks specific files (the ones about to be shown) against the disk. */
  verify(paths: Iterable<string>): number {
    const stale: string[] = [];
    for (const rel of paths) {
      const row = this.file(rel);
      try {
        const stat = statSync(join(this.root, rel));
        if (row === undefined || stat.size !== row.size || stat.mtimeMs !== row.mtime) stale.push(rel);
      } catch {
        stale.push(rel);
      }
    }
    if (stale.length > 0) this.db.transaction(() => stale.forEach((rel) => this.syncPath(rel)));
    return stale.length;
  }

  private syncPath(rel: string): void {
    const abs = join(this.root, rel);
    let stat;
    try {
      stat = statSync(abs);
    } catch {
      stat = undefined;
    }
    if (stat === undefined || stat.isDirectory()) {
      if (stat === undefined) {
        this.removeFile(rel);
        // A removed directory: drop everything under it.
        for (const row of this.db.all<{ path: string }>('SELECT path FROM files WHERE path LIKE ?', `${rel.replace(/[%_]/g, '')}/%`)) this.removeFile(row.path);
      } else {
        this.lastFullScan = 0;
      }
      return;
    }
    if (!stat.isFile() || this.rules.ignores(rel) || stat.size > this.walkOptions.maxFileBytes || !this.guard.contains(abs)) {
      this.removeFile(rel);
      return;
    }
    this.upsert({ rel, abs, size: stat.size, mtimeMs: stat.mtimeMs });
  }

  /** Full incremental scan: new, changed (mtime + size, then content hash) and deleted files. */
  refresh(): RefreshReport {
    const started = performance.now();
    this.rules = new IgnoreRules(this.root, this.walkOptions.ignore);
    const { files, skippedLarge } = walk(this.root, this.guard, this.walkOptions);
    const known = new Map(this.db.all<{ path: string; size: number; mtime: number }>('SELECT path, size, mtime FROM files').map((r) => [r.path, r]));
    let added = 0;
    let updated = 0;
    let skipped = skippedLarge;
    this.db.transaction(() => {
      for (const entry of files) {
        const row = known.get(entry.rel);
        known.delete(entry.rel);
        if (row !== undefined && row.size === entry.size && row.mtime === entry.mtimeMs) continue;
        const outcome = this.upsert(entry);
        if (outcome === 'added') added += 1;
        else if (outcome === 'updated') updated += 1;
        else if (outcome === 'skipped') skipped += 1;
      }
      for (const path of known.keys()) this.removeFile(path);
    });
    this.lastFullScan = Date.now();
    return { files: files.length, added, updated, removed: known.size, skipped, ms: Math.round(performance.now() - started) };
  }

  private upsert(entry: FileEntry): 'added' | 'updated' | 'unchanged' | 'skipped' {
    let text: string;
    try {
      text = readFileSync(entry.abs, 'utf8');
    } catch {
      return 'skipped';
    }
    const existing = this.db.get<{ id: number; hash: string }>('SELECT id, hash FROM files WHERE path = ?', entry.rel);
    if (!isIndexable(text)) {
      if (existing !== undefined) this.removeFile(entry.rel);
      return 'skipped';
    }
    const hash = sha1(text);
    if (existing !== undefined && existing.hash === hash) {
      this.db.run('UPDATE files SET mtime = ?, size = ? WHERE id = ?', entry.mtimeMs, entry.size, existing.id);
      return 'unchanged';
    }
    if (existing !== undefined) this.removeFile(entry.rel);
    const lang = langOf(entry.rel);
    const lines = text.split(/\r?\n/);
    const structure = detectStructure(text, lang);
    const chunks = chunkFile(lines, structure);
    const tokens = this.counter.count(text);
    const readTokens = lines.length > READ_TOOL_LINE_CAP ? this.counter.count(lines.slice(0, READ_TOOL_LINE_CAP).join('\n')) : tokens;
    const fileId = this.db.run(
      'INSERT INTO files (path, size, mtime, hash, lang, lines, tokens, read_tokens) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      entry.rel, entry.size, entry.mtimeMs, hash, lang, lines.length, tokens, readTokens
    ).lastInsertRowid;
    const insertChunk = this.db.raw.prepare('INSERT INTO chunks (file_id, start, "end", label, kind, names, text) VALUES (?, ?, ?, ?, ?, ?, ?)');
    const insertFts = this.db.raw.prepare('INSERT INTO chunks_fts (rowid, name, path, body) VALUES (?, ?, ?, ?)');
    const pathText = ftsText([...pathTokens(entry.rel), ...indexTokens(fileSummary(text))]);
    for (const chunk of chunks) {
      const body = lines.slice(chunk.start - 1, chunk.end).join('\n');
      const chunkId = Number(insertChunk.run(fileId, chunk.start, chunk.end, chunk.label, chunk.kind, chunk.names.join(' '), body).lastInsertRowid);
      insertFts.run(chunkId, ftsText(chunk.names.flatMap((name) => indexTokens(name))), pathText, ftsText(indexTokens(body)));
    }
    const insertSymbol = this.db.raw.prepare('INSERT INTO symbols (file_id, name, lname, kind, parent, start, line, "end", signature) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
    for (const symbol of structure.symbols) {
      insertSymbol.run(fileId, symbol.name, symbol.name.toLowerCase(), symbol.kind, symbol.parent ?? null, symbol.start, symbol.line, symbol.end, symbol.signature);
    }
    if (this.embedder !== undefined) this.pendingEmbeddings = true;
    return existing === undefined ? 'added' : 'updated';
  }

  private pendingEmbeddings = false;

  private removeFile(rel: string): void {
    const row = this.db.get<{ id: number }>('SELECT id FROM files WHERE path = ?', rel);
    if (row === undefined) return;
    this.db.run('DELETE FROM chunks_fts WHERE rowid IN (SELECT id FROM chunks WHERE file_id = ?)', row.id);
    this.db.run('DELETE FROM files WHERE id = ?', row.id);
  }

  file(rel: string): FileRow | undefined {
    const row = this.db.get<{ id: number; path: string; size: number; mtime: number; hash: string; lang: string; lines: number; tokens: number; read_tokens: number }>(
      'SELECT * FROM files WHERE path = ?',
      rel
    );
    if (row === undefined) return undefined;
    return { id: row.id, path: row.path, size: row.size, mtime: row.mtime, hash: row.hash, lang: row.lang, lines: row.lines, tokens: row.tokens, readTokens: row.read_tokens };
  }

  fileCount(): number {
    return this.db.get<{ n: number }>('SELECT count(*) AS n FROM files')?.n ?? 0;
  }

  chunkCount(): number {
    return this.db.get<{ n: number }>('SELECT count(*) AS n FROM chunks')?.n ?? 0;
  }

  /** BM25 candidates for an FTS5 expression. Weights: symbol name 6, path 2.5, body 1. */
  candidates(expression: string, limit: number): CandidateRow[] {
    return this.db.all<CandidateRow & Record<string, unknown>>(
      `SELECT c.id AS id, c.file_id AS fileId, f.path AS path, c.start AS start, c."end" AS "end", c.label AS label, c.kind AS kind,
              c.names AS names, c.text AS text, bm25(chunks_fts, 6.0, 2.5, 1.0) AS bm25
         FROM chunks_fts JOIN chunks c ON c.id = chunks_fts.rowid JOIN files f ON f.id = c.file_id
        WHERE chunks_fts MATCH ? ORDER BY bm25 LIMIT ?`,
      expression,
      limit
    );
  }

  chunksByIds(ids: number[]): CandidateRow[] {
    if (ids.length === 0) return [];
    return this.db.all<CandidateRow & Record<string, unknown>>(
      `SELECT c.id AS id, c.file_id AS fileId, f.path AS path, c.start AS start, c."end" AS "end", c.label AS label, c.kind AS kind,
              c.names AS names, c.text AS text, 0 AS bm25
         FROM chunks c JOIN files f ON f.id = c.file_id WHERE c.id IN (${ids.map(() => '?').join(',')})`,
      ...ids
    );
  }

  /** How many chunks contain a token: the document frequency behind a term's weight. */
  documentFrequency(token: string): number {
    return this.db.get<{ n: number }>('SELECT count(*) AS n FROM chunks_fts WHERE chunks_fts MATCH ?', `body:"${token}" OR name:"${token}"`)?.n ?? 0;
  }

  symbolsNamed(name: string): SymbolRow[] {
    return this.db.all<SymbolRow & Record<string, unknown>>(
      `SELECT f.path AS path, s.name AS name, s.kind AS kind, s.parent AS parent, s.start AS start, s.line AS line, s."end" AS "end", s.signature AS signature
         FROM symbols s JOIN files f ON f.id = s.file_id WHERE s.lname = ? ORDER BY f.path, s.line`,
      name.toLowerCase()
    );
  }

  symbolsLike(fragment: string, limit: number): SymbolRow[] {
    return this.db.all<SymbolRow & Record<string, unknown>>(
      `SELECT f.path AS path, s.name AS name, s.kind AS kind, s.parent AS parent, s.start AS start, s.line AS line, s."end" AS "end", s.signature AS signature
         FROM symbols s JOIN files f ON f.id = s.file_id WHERE s.lname LIKE ? ESCAPE '\\' AND s.kind NOT IN ('section', 'key', 'test')
         ORDER BY length(s.name) LIMIT ?`,
      `%${fragment.toLowerCase().replace(/[\\%_]/g, (c) => `\\${c}`)}%`,
      limit
    );
  }

  // ---- embeddings (optional) ----

  async ensureEmbeddings(): Promise<void> {
    if (this.embedder === undefined || !this.pendingEmbeddings) return;
    this.pendingEmbeddings = false;
    const missing = this.db.all<{ id: number; text: string; label: string }>('SELECT c.id AS id, c.text AS text, c.label AS label FROM chunks c LEFT JOIN vectors v ON v.chunk_id = c.id WHERE v.chunk_id IS NULL');
    for (let i = 0; i < missing.length; i += 64) {
      const batch = missing.slice(i, i + 64);
      const vectors = await this.embedder.embed(batch.map((row) => `${row.label}\n${row.text}`));
      this.db.transaction(() => {
        batch.forEach((row, k) => {
          const vector = vectors[k] as Float32Array;
          this.db.run('INSERT OR REPLACE INTO vectors (chunk_id, vec) VALUES (?, ?)', row.id, new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength));
        });
      });
    }
  }

  /** Brute-force nearest chunks to a query vector. Fine up to tens of thousands of chunks. */
  async nearest(query: string, limit: number): Promise<number[]> {
    if (this.embedder === undefined) return [];
    await this.ensureEmbeddings();
    const [q] = await this.embedder.embed([query]);
    if (q === undefined) return [];
    const scored: { id: number; score: number }[] = [];
    for (const row of this.db.all<{ chunk_id: number; vec: Uint8Array }>('SELECT chunk_id, vec FROM vectors')) {
      const vec = new Float32Array(row.vec.buffer, row.vec.byteOffset, row.vec.byteLength / 4);
      scored.push({ id: row.chunk_id, score: cosine(q, vec) });
    }
    return scored.sort((a, b) => b.score - a.score).slice(0, limit).map((s) => s.id);
  }

  get hasEmbedder(): boolean {
    return this.embedder !== undefined;
  }

  // ---- statistics ----

  recordStat(tool: string, baseline: number, returned: number): void {
    this.db.run(
      'INSERT INTO stats (tool, calls, baseline, returned) VALUES (?, 1, ?, ?) ON CONFLICT(tool) DO UPDATE SET calls = calls + 1, baseline = baseline + excluded.baseline, returned = returned + excluded.returned',
      tool,
      baseline,
      returned
    );
  }

  stats(): StatRow[] {
    return this.db.all<StatRow & Record<string, unknown>>('SELECT tool, calls, baseline, returned FROM stats ORDER BY tool');
  }
}
