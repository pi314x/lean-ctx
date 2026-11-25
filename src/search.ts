import picomatch from 'picomatch';
import { reciprocalRankFusion } from './embed.js';
import type { CandidateRow, ProjectIndex } from './index-db.js';
import { compound, indexTokens, parseQuery, termMatches, termTokens, type QueryTerm } from './tokenize.js';

export interface SearchHit {
  path: string;
  start: number;
  end: number;
  label: string;
  kind: string;
  lines: string[];
  score: number;
  /** Other places with the same text (copies), shown as "also in". */
  alsoIn: string[];
}

export interface SearchResult {
  terms: QueryTerm[];
  hits: SearchHit[];
  /** Chunks that matched at all, before merging and before the budget. */
  matched: number;
}

const TEST_PATH = /(?:^|\/)(?:tests?|__tests__|spec|specs|testdata|fixtures?)\/|[._-](?:test|spec)\.[a-z]+$|_test\.go$|(?:^|\/)test_[^/]+\.py$/i;
const DOC_PATH = /\.(?:md|mdx|markdown|txt|rst)$/i;
const CANDIDATES = 400;
const MERGE_GAP = 2;
const MERGE_MAX_LINES = 120;
const RELEVANCE_FLOOR = 0.2;
const KIND_PRIOR: Record<string, number> = {
  imports: 0.3,
  module: 0.8,
  const: 0.85,
  property: 0.85,
  key: 0.9,
  struct: 0.95,
  enum: 0.9,
  type: 0.95,
  interface: 0.95,
  function: 1.1,
  method: 1.1,
  constructor: 1.05,
  modifier: 1.1
};

export interface SearchOptions {
  pathGlob?: string;
  maxResults: number;
}

/**
 * Ranked retrieval: BM25 over identifier-split tokens (name, path and body fields), then a re-rank that rewards
 * covering more of the query's terms (weighted by rarity), a minimum-match rule, mild down-weighting of imports,
 * tests and docs unless the query asks for them, optional fusion with a dense retriever, then merging of
 * overlapping or adjacent chunks and de-duplication of identical text.
 */
export async function search(index: ProjectIndex, query: string, options: SearchOptions, retried = false): Promise<SearchResult> {
  const terms = parseQuery(query);
  if (terms.length === 0) return { terms, hits: [], matched: 0 };
  const tokenSets = terms.map((term) => termTokens(term));
  const expression = [...new Set(tokenSets.flat())].map((token) => `"${token}"`).join(' OR ');
  const isGlob = options.pathGlob !== undefined && options.pathGlob.trim() !== '';
  const matchesGlob = isGlob ? picomatch(options.pathGlob as string, { dot: true, nocase: process.platform === 'win32' }) : undefined;
  let rows = index.candidates(expression, isGlob ? CANDIDATES * 5 : CANDIDATES);
  if (matchesGlob !== undefined) rows = rows.filter((row) => matchesGlob(row.path) || matchesGlob(row.path.split('/').pop() ?? ''));
  const matched = rows.length;

  // A term's weight is its inverse document frequency over chunks, so "token" counts less than "jwt".
  const total = Math.max(1, index.chunkCount());
  const weights = tokenSets.map((tokens) => {
    const df = Math.max(...tokens.map((token) => index.documentFrequency(token)), 0);
    return Math.log(1 + (total - df + 0.5) / (df + 0.5));
  });
  const weightSum = weights.reduce((a, b) => a + b, 0) || 1;
  const wantsTests = terms.some((term) => /^(?:tests?|spec|specs|testing)$/.test(compound(term.word)));
  const wantsDocs = terms.some((term) => /^(?:docs?|readme|documentation|guide|markdown)$/.test(compound(term.word)));
  const queryCompound = compound(query.replace(/\s+/g, ''));

  const scored = rows.map((row) => {
    const tokens = new Set([...indexTokens(row.text), ...indexTokens(row.names), ...indexTokens(row.path.replace(/[/.]/g, ' '))]);
    const nameTokens = new Set(indexTokens(row.names));
    let covered = 0;
    let count = 0;
    let nameHits = 0;
    terms.forEach((term, i) => {
      if (termMatches(term, tokens)) {
        covered += weights[i] as number;
        count += 1;
      }
      if (termMatches(term, nameTokens)) nameHits += 1;
    });
    const coverage = covered / weightSum;
    let score = -row.bm25 * (0.2 + 0.8 * coverage * coverage);
    if (nameHits > 0) score *= 1 + 0.25 * nameHits;
    if (row.names.split(' ').some((name) => compound(name) === queryCompound)) score *= 2;
    // A mild prior: questions about code are usually answered by something that does work.
    score *= KIND_PRIOR[row.kind] ?? 1;
    if (!wantsTests && TEST_PATH.test(row.path)) score *= 0.6;
    if (!wantsDocs && DOC_PATH.test(row.path)) score *= 0.75;
    return { row, score, count };
  });

  // Minimum-match: with three or more terms, chunks covering fewer than half of them rank lower (not dropped,
  // so a question phrased in words the code does not use still returns something).
  const required = terms.length >= 3 ? Math.ceil(terms.length / 2) : 1;
  for (const s of scored) if (s.count < required) s.score *= 0.5;
  const kept = scored.sort((a, b) => b.score - a.score);
  // Relevance floor: far weaker matches are noise next to the best one.
  const best = kept[0]?.score ?? 0;
  const relevant = kept.filter((s) => s.score >= best * RELEVANCE_FLOOR);

  let ordered: CandidateRow[] = relevant.map((s) => s.row);
  const scoreOf = new Map(kept.map((s) => [s.row.id, s.score]));
  if (index.hasEmbedder) {
    const dense = await index.nearest(query, CANDIDATES);
    const byId = new Map(ordered.map((row) => [row.id, row]));
    const missing = dense.filter((id) => !byId.has(id));
    for (const row of index.chunksByIds(missing)) if (matchesGlob === undefined || matchesGlob(row.path)) byId.set(row.id, row);
    const fused = reciprocalRankFusion([ordered.map((row) => row.id), dense.filter((id) => byId.has(id))]);
    ordered = fused.map((f) => byId.get(f.id) as CandidateRow);
    fused.forEach((f) => scoreOf.set(f.id, f.score));
  }

  const top = ordered.slice(0, Math.max(options.maxResults * 4, 24));
  // A file that changed since the last scan is re-indexed and the query runs again, so no hit shows stale text.
  if (index.verify(new Set(top.map((row) => row.path))) > 0 && !retried) return search(index, query, options, true);
  return { terms, hits: mergeHits(top, scoreOf).slice(0, options.maxResults), matched };
}

/** Merges overlapping or adjacent chunks of one file into one hit and folds identical text from other files into it. */
export function mergeHits(rows: CandidateRow[], scoreOf: Map<number, number>): SearchHit[] {
  const hits: SearchHit[] = [];
  for (const row of rows) {
    const score = scoreOf.get(row.id) ?? 0;
    const lines = row.text.split('\n');
    // Overlapping chunks merge; adjacent ones only when they belong to the same symbol (windows of one long body)
    // or carry no symbol, so two neighbouring functions stay two hits with their own expand hints.
    const near = hits.find(
      (hit) =>
        hit.path === row.path &&
        row.start <= hit.end + MERGE_GAP &&
        row.end >= hit.start - MERGE_GAP &&
        (row.start <= hit.end && row.end >= hit.start ? true : hit.label === row.label || hit.label === '' || row.label === '') &&
        Math.max(hit.end, row.end) - Math.min(hit.start, row.start) + 1 <= MERGE_MAX_LINES
    );
    if (near !== undefined) {
      const start = Math.min(near.start, row.start);
      const end = Math.max(near.end, row.end);
      const merged: string[] = new Array<string>(end - start + 1).fill('');
      near.lines.forEach((line, k) => (merged[near.start - start + k] = line));
      lines.forEach((line, k) => (merged[row.start - start + k] = line));
      near.start = start;
      near.end = end;
      near.lines = merged;
      if (!near.label.includes(row.label) && row.label !== '' && row.label !== 'imports') near.label = near.label === '' ? row.label : `${near.label}, ${row.label}`;
      continue;
    }
    if (hits.some((hit) => hit.path === row.path && row.start >= hit.start && row.end <= hit.end)) continue;
    // Overlaps a hit it could not merge with (size cap): keep only the lines that hit does not show.
    let start = row.start;
    let end = row.end;
    for (const hit of hits) {
      if (hit.path !== row.path) continue;
      if (start <= hit.end && end > hit.end && start >= hit.start) start = hit.end + 1;
      if (end >= hit.start && start < hit.start && end <= hit.end) end = hit.start - 1;
    }
    if (start !== row.start || end !== row.end) {
      if (end < start) continue;
      hits.push({ path: row.path, start, end, label: row.label, kind: row.kind, lines: lines.slice(start - row.start, end - row.start + 1), score, alsoIn: [] });
      continue;
    }
    const same = hits.find((hit) => hit.path !== row.path && hit.lines.join('\n') === row.text);
    if (same !== undefined) {
      if (!same.alsoIn.some((place) => place.startsWith(`${row.path}:`))) same.alsoIn.push(`${row.path}:${row.start}-${row.end}`);
      continue;
    }
    hits.push({ path: row.path, start: row.start, end: row.end, label: row.label, kind: row.kind, lines, score, alsoIn: [] });
  }
  return hits;
}
