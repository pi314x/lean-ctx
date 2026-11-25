import type { CodeSymbol, FileStructure } from './symbols.js';

export interface Chunk {
  /** 1-based, inclusive. */
  start: number;
  end: number;
  /** What the agent sees as the enclosing symbol, e.g. `method AuthService.login`. */
  label: string;
  kind: string;
  /** Symbol names inside the chunk, for the name field of the index. */
  names: string[];
}

export const MAX_CHUNK_LINES = 60;
/** A class, impl, namespace or contract longer than this is split into its members. */
export const MAX_CONTAINER_LINES = 20;
const CONTAINER_KINDS = new Set(['class', 'struct', 'impl', 'trait', 'namespace', 'contract', 'test', 'enum', 'interface', 'section']);
/** Only declarations that are not callable are merged with their tiny neighbours; functions keep their own chunk. */
const MERGEABLE = new Set(['const', 'property', 'module', 'key', 'type', 'event', '']);
const WINDOW = 40;
const OVERLAP = 8;
const TINY = 8;
const MERGED_MAX = 30;

const labelOf = (symbol: CodeSymbol): string => `${symbol.kind} ${symbol.parent !== undefined ? `${symbol.parent}.` : ''}${symbol.name}`;

function windows(start: number, end: number, label: string, kind: string, names: string[], lines: string[]): Chunk[] {
  const out: Chunk[] = [];
  let s = start;
  while (s <= end) {
    while (s <= end && (lines[s - 1] ?? '').trim() === '') s += 1;
    if (s > end) break;
    let e = Math.min(end, s + WINDOW - 1);
    while (e > s && (lines[e - 1] ?? '').trim() === '') e -= 1;
    out.push({ start: s, end: e, label, kind, names });
    if (e >= end) break;
    s = Math.max(s + 1, e - OVERLAP + 1);
  }
  return out;
}

function childrenOf(symbols: CodeSymbol[], parent: CodeSymbol, index: number): { child: CodeSymbol; index: number }[] {
  const out: { child: CodeSymbol; index: number }[] = [];
  for (let k = index + 1; k < symbols.length; k += 1) {
    const s = symbols[k] as CodeSymbol;
    if (s.line > parent.end) break;
    if (s.depth === parent.depth + 1) out.push({ child: s, index: k });
  }
  return out;
}

function emit(symbols: CodeSymbol[], index: number, lines: string[], out: Chunk[]): void {
  const symbol = symbols[index] as CodeSymbol;
  const label = labelOf(symbol);
  const names = symbol.parent !== undefined ? [symbol.name, symbol.parent] : [symbol.name];
  const size = symbol.end - symbol.start + 1;
  const children = childrenOf(symbols, symbol, index);
  const splittable = CONTAINER_KINDS.has(symbol.kind) && children.some((c) => !MERGEABLE.has(c.child.kind));
  if (size <= (splittable ? MAX_CONTAINER_LINES : MAX_CHUNK_LINES)) {
    out.push({ start: symbol.start, end: symbol.end, label, kind: symbol.kind, names });
    return;
  }
  if (children.length === 0) {
    out.push(...windows(symbol.start, symbol.end, label, symbol.kind, names, lines));
    return;
  }
  let cursor = symbol.start;
  for (const { child, index: childIndex } of children) {
    if (child.start > cursor) out.push(...windows(cursor, child.start - 1, label, symbol.kind, names, lines));
    emit(symbols, childIndex, lines, out);
    cursor = Math.max(cursor, child.end + 1);
  }
  if (cursor <= symbol.end) out.push(...windows(cursor, symbol.end, label, symbol.kind, names, lines));
}

/**
 * Declaration-boundary chunks: one chunk per top-level symbol when it is small enough, its members
 * when it is not, overlapping windows inside long bodies and between declarations. Tiny neighbours are merged.
 */
export function chunkFile(lines: string[], structure: FileStructure): Chunk[] {
  const { symbols, imports } = structure;
  const raw: Chunk[] = [];
  const total = lines.length;
  let cursor = 1;
  const gap = (from: number, to: number): void => {
    if (to < from) return;
    if (imports !== undefined && imports.start <= to && imports.end >= from) {
      if (imports.start > from) raw.push(...windows(from, imports.start - 1, '', 'module', [], lines));
      raw.push({ start: Math.max(from, imports.start), end: Math.min(to, imports.end), label: 'imports', kind: 'imports', names: [] });
      if (imports.end < to) raw.push(...windows(imports.end + 1, to, '', 'module', [], lines));
      return;
    }
    raw.push(...windows(from, to, '', 'module', [], lines));
  };
  const topDepth = symbols.length > 0 ? Math.min(...symbols.map((s) => s.depth)) : 0;
  symbols.forEach((symbol, index) => {
    if (symbol.depth !== topDepth || symbol.start < cursor) return;
    gap(cursor, symbol.start - 1);
    emit(symbols, index, lines, raw);
    cursor = symbol.end + 1;
  });
  gap(cursor, total);

  const merged: Chunk[] = [];
  for (const chunk of raw) {
    const last = merged[merged.length - 1];
    const size = chunk.end - chunk.start + 1;
    if (
      last !== undefined &&
      MERGEABLE.has(chunk.kind) &&
      MERGEABLE.has(last.kind) &&
      chunk.start <= last.end + 2 &&
      chunk.start > last.start &&
      size < TINY &&
      last.end - last.start + 1 < MERGED_MAX &&
      chunk.end - last.start + 1 <= MERGED_MAX
    ) {
      last.end = Math.max(last.end, chunk.end);
      last.names = [...new Set([...last.names, ...chunk.names])];
      if (last.label === '') last.label = chunk.label;
      else if (chunk.label !== '' && !last.label.includes(' +')) last.label = `${last.label} +more`;
      continue;
    }
    merged.push({ ...chunk, names: [...chunk.names] });
  }
  return merged.filter((chunk) => lines.slice(chunk.start - 1, chunk.end).some((line) => line.trim() !== ''));
}
