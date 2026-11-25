import { realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';

/** Forward slashes, always: the agent sees the same path on every platform. */
export const toPosix = (path: string): string => path.replace(/\\/g, '/');

export class PathError extends Error {}

const caseInsensitive = process.platform === 'win32' || process.platform === 'darwin';

function inside(root: string, target: string): boolean {
  const rel = relative(caseInsensitive ? root.toLowerCase() : root, caseInsensitive ? target.toLowerCase() : target);
  return rel === '' || (!isAbsolute(rel) && rel.split(sep)[0] !== '..');
}

const realOrSelf = (path: string): string => {
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
};

/**
 * Resolves paths the agent gives against the project root and refuses anything outside it,
 * both lexically (`..`, absolute paths, other drives) and after following symlinks.
 */
export class PathGuard {
  readonly root: string;
  private readonly realRoot: string;

  constructor(root: string) {
    this.root = resolve(root);
    this.realRoot = realOrSelf(this.root);
  }

  resolve(userPath: string): { abs: string; rel: string } {
    if (userPath.includes('\0')) throw new PathError('The path contains a NUL byte.');
    const abs = resolve(this.root, toPosix(userPath.trim() === '' ? '.' : userPath.trim()));
    if (!inside(this.root, abs)) {
      throw new PathError(`"${userPath}" is outside the project root. Give a path relative to the project root.`);
    }
    const real = realOrSelf(abs);
    if (!inside(this.realRoot, real) && !inside(this.root, real)) {
      throw new PathError(`"${userPath}" resolves (through a symlink) to a location outside the project root, which is refused.`);
    }
    return { abs, rel: this.relative(abs) };
  }

  relative(abs: string): string {
    return toPosix(relative(this.root, abs)) || '.';
  }

  /** True when an existing path, after following symlinks, stays inside the root. */
  contains(abs: string): boolean {
    const real = realOrSelf(abs);
    return inside(this.realRoot, real) || inside(this.root, real);
  }
}
