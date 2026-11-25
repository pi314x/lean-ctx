import { readdirSync, readFileSync, statSync, type Dirent } from 'node:fs';
import { join } from 'node:path';
import ignore, { type Ignore } from 'ignore';
import type { PathGuard } from './paths.js';

export const CACHE_DIR = '.lean-context';

/** Always skipped, on top of `.gitignore`: dependencies, build output, caches, lockfiles, minified and binary files. */
export const DEFAULT_IGNORES = [
  '.git/', '.hg/', '.svn/', `${CACHE_DIR}/`,
  'node_modules/', 'bower_components/', 'jspm_packages/', 'vendor/',
  'dist/', 'build/', 'out/', 'target/', 'coverage/', '.nyc_output/',
  '.next/', '.nuxt/', '.svelte-kit/', '.turbo/', '.cache/', '.parcel-cache/', '.vite/', '.angular/', '.docusaurus/',
  '__pycache__/', '.venv/', 'venv/', '.tox/', '.mypy_cache/', '.pytest_cache/', '.ruff_cache/', '*.egg-info/',
  '.gradle/', '.idea/', '.vs/', '.vscode/', '**/bin/Debug/', '**/bin/Release/', '**/obj/', '.terraform/', '.dart_tool/',
  'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lockb', '*.lock', 'go.sum',
  '*.log', '*.min.js', '*.min.css', '*.map', '*.snap', '*.bundle.js', '*.chunk.js',
  '*.png', '*.jpg', '*.jpeg', '*.gif', '*.bmp', '*.ico', '*.webp', '*.avif', '*.svgz', '*.psd',
  '*.woff', '*.woff2', '*.ttf', '*.otf', '*.eot',
  '*.zip', '*.gz', '*.tgz', '*.bz2', '*.xz', '*.7z', '*.rar', '*.tar', '*.jar', '*.war',
  '*.pdf', '*.doc', '*.docx', '*.xls', '*.xlsx', '*.ppt', '*.pptx',
  '*.exe', '*.dll', '*.so', '*.dylib', '*.o', '*.a', '*.lib', '*.obj', '*.class', '*.pyc', '*.pyo', '*.wasm', '*.node',
  '*.sqlite', '*.sqlite3', '*.db', '*.mp3', '*.mp4', '*.mov', '*.avi', '*.wav', '*.flac', '*.ogg', '*.webm',
  '*.bin', '*.dat', '*.pkl', '*.npy', '*.npz', '*.parquet', '*.onnx', '*.pt', '*.safetensors'
];

export interface FileEntry {
  rel: string;
  abs: string;
  size: number;
  mtimeMs: number;
}

export interface WalkOptions {
  maxFileBytes: number;
  maxFiles: number;
  ignore: string[];
}

interface Rules {
  base: string;
  matcher: Ignore;
}

function readIgnoreFile(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
}

/**
 * Builds a matcher that answers "is this project-relative path ignored?", honouring the root
 * `.gitignore`, nested `.gitignore` files, the defaults and the configured extra patterns.
 */
export class IgnoreRules {
  private readonly base: Ignore;
  private readonly nested = new Map<string, Ignore | null>();

  constructor(
    private readonly root: string,
    extra: string[]
  ) {
    this.base = ignore().add(DEFAULT_IGNORES).add(extra);
    const rootRules = readIgnoreFile(join(root, '.gitignore'));
    if (rootRules !== undefined) this.base.add(rootRules);
  }

  private rulesFor(dir: string): Ignore | null {
    let rules = this.nested.get(dir);
    if (rules === undefined) {
      const text = dir === '' ? undefined : readIgnoreFile(join(this.root, dir, '.gitignore'));
      rules = text === undefined ? null : ignore().add(text);
      this.nested.set(dir, rules);
    }
    return rules;
  }

  /** `rel` is POSIX and relative to the root; directories end with `/`. */
  ignores(rel: string): boolean {
    if (this.base.ignores(rel)) return true;
    const segments = rel.replace(/\/$/, '').split('/');
    for (let depth = 1; depth < segments.length; depth += 1) {
      const dir = segments.slice(0, depth).join('/');
      const rules = this.rulesFor(dir);
      if (rules !== null && rules.ignores(rel.slice(dir.length + 1))) return true;
    }
    return false;
  }
}

export interface WalkResult {
  files: FileEntry[];
  skippedLarge: number;
  truncated: boolean;
}

/** Lists the indexable files under the root. Symlinked directories are not followed; symlinked files only when they stay inside. */
export function walk(root: string, guard: PathGuard, options: WalkOptions): WalkResult {
  const rules = new IgnoreRules(root, options.ignore);
  const files: FileEntry[] = [];
  let skippedLarge = 0;
  let truncated = false;
  const stack: string[] = [''];
  while (stack.length > 0) {
    const dir = stack.pop() as string;
    let entries: Dirent[];
    try {
      entries = readdirSync(join(root, dir), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const rel = dir === '' ? entry.name : `${dir}/${entry.name}`;
      const abs = join(root, rel);
      if (entry.isDirectory()) {
        if (!rules.ignores(`${rel}/`)) stack.push(rel);
        continue;
      }
      if (!entry.isFile() && !entry.isSymbolicLink()) continue;
      if (rules.ignores(rel)) continue;
      let stat;
      try {
        stat = statSync(abs);
      } catch {
        continue;
      }
      if (!stat.isFile()) continue;
      if (entry.isSymbolicLink() && !guard.contains(abs)) continue;
      if (stat.size > options.maxFileBytes) {
        skippedLarge += 1;
        continue;
      }
      if (files.length >= options.maxFiles) {
        truncated = true;
        break;
      }
      files.push({ rel, abs, size: stat.size, mtimeMs: stat.mtimeMs });
    }
    if (truncated) break;
  }
  files.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  return { files, skippedLarge, truncated };
}

/** Binary (a NUL byte early on) or minified/generated (very long lines) content is not worth indexing. */
export function isIndexable(text: string): boolean {
  const head = text.slice(0, 8000);
  if (head.includes('\0')) return false;
  if (text.length > 4000) {
    let longest = 0;
    let lineCount = 0;
    let last = 0;
    for (let i = text.indexOf('\n'); i !== -1 && lineCount < 200; i = text.indexOf('\n', i + 1)) {
      longest = Math.max(longest, i - last);
      last = i + 1;
      lineCount += 1;
    }
    if (lineCount < 200) longest = Math.max(longest, Math.min(text.length, 20_000) - last);
    if (longest > 3000) return false;
  }
  return true;
}
