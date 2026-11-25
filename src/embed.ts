import { createHash } from 'node:crypto';
import { indexTokens } from './tokenize.js';

/**
 * An optional dense retriever next to BM25. Nothing real is bundled: the interface, the storage and the
 * fusion are here so an embedder can be plugged in, and `HashingEmbedder` exercises them in tests.
 */
export interface Embedder {
  readonly name: string;
  readonly dimensions: number;
  embed(texts: string[]): Promise<Float32Array[]>;
}

/**
 * A deterministic bag-of-tokens "embedder" (feature hashing). It captures token overlap only, nothing
 * semantic, and exists so the hybrid path is testable offline. Do not mistake it for semantic search.
 */
export class HashingEmbedder implements Embedder {
  readonly name = 'hashing-fake';

  constructor(readonly dimensions = 256) {}

  async embed(texts: string[]): Promise<Float32Array[]> {
    return texts.map((text) => {
      const vector = new Float32Array(this.dimensions);
      for (const token of indexTokens(text)) {
        const digest = createHash('md5').update(token).digest();
        const slot = digest.readUInt32LE(0) % this.dimensions;
        vector[slot] = (vector[slot] ?? 0) + ((digest[4] as number) & 1 ? 1 : -1);
      }
      return normalize(vector);
    });
  }
}

export function normalize(vector: Float32Array): Float32Array {
  let norm = 0;
  for (const value of vector) norm += value * value;
  norm = Math.sqrt(norm);
  if (norm > 0) for (let i = 0; i < vector.length; i += 1) vector[i] = (vector[i] as number) / norm;
  return vector;
}

export function cosine(a: Float32Array, b: Float32Array): number {
  let dot = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i += 1) dot += (a[i] as number) * (b[i] as number);
  return dot;
}

/**
 * Reciprocal-rank fusion: score(d) = Σ 1 / (k + rank_i(d)) over the rankings that contain d.
 * k = 60 is the constant from the original paper; it damps the influence of any single top rank.
 */
export function reciprocalRankFusion<T>(rankings: T[][], k = 60): { id: T; score: number }[] {
  const scores = new Map<T, number>();
  for (const ranking of rankings) {
    ranking.forEach((id, rank) => scores.set(id, (scores.get(id) ?? 0) + 1 / (k + rank + 1)));
  }
  return [...scores.entries()].map(([id, score]) => ({ id, score })).sort((a, b) => b.score - a.score);
}
