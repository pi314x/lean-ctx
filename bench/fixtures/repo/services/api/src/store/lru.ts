/**
 * A least-recently-used cache on top of Map insertion order: `get` moves an entry to the end,
 * eviction takes from the front. O(1) for get, set and delete.
 */
export class LruCache<K, V> {
  private readonly map = new Map<K, V>();
  private hits = 0;
  private misses = 0;

  constructor(
    private readonly capacity: number,
    private readonly onEvict?: (key: K, value: V) => void
  ) {
    if (!Number.isInteger(capacity) || capacity < 1) throw new RangeError('capacity must be a positive integer');
  }

  get size(): number {
    return this.map.size;
  }

  /** Returns the value and marks it most recently used. */
  get(key: K): V | undefined {
    const value = this.map.get(key);
    if (value === undefined) {
      this.misses += 1;
      return undefined;
    }
    this.map.delete(key);
    this.map.set(key, value);
    this.hits += 1;
    return value;
  }

  /** Returns the value without touching recency. */
  peek(key: K): V | undefined {
    return this.map.get(key);
  }

  has(key: K): boolean {
    return this.map.has(key);
  }

  set(key: K, value: V): this {
    if (this.map.has(key)) this.map.delete(key);
    this.map.set(key, value);
    this.evictOverflow();
    return this;
  }

  delete(key: K): boolean {
    return this.map.delete(key);
  }

  clear(): void {
    this.map.clear();
  }

  *entries(): IterableIterator<[K, V]> {
    yield* [...this.map.entries()];
  }

  /** Hit ratio since construction, for metrics. */
  stats(): { hits: number; misses: number; ratio: number } {
    const total = this.hits + this.misses;
    return { hits: this.hits, misses: this.misses, ratio: total === 0 ? 0 : this.hits / total };
  }

  private evictOverflow(): void {
    while (this.map.size > this.capacity) {
      const oldest = this.map.keys().next();
      if (oldest.done === true) return;
      const key = oldest.value;
      const value = this.map.get(key) as V;
      this.map.delete(key);
      this.onEvict?.(key, value);
    }
  }
}

export interface TtlEntry<V> {
  value: V;
  expiresAt: number;
}

/** LRU with a time-to-live per entry. Expired entries are dropped lazily on read. */
export class TtlCache<K, V> {
  private readonly lru: LruCache<K, TtlEntry<V>>;
  private readonly inflight = new Map<K, Promise<V>>();

  constructor(
    capacity: number,
    private readonly ttlMs: number,
    private readonly now: () => number = Date.now
  ) {
    this.lru = new LruCache(capacity);
  }

  get(key: K): V | undefined {
    const entry = this.lru.get(key);
    if (entry === undefined) return undefined;
    if (entry.expiresAt <= this.now()) {
      this.lru.delete(key);
      return undefined;
    }
    return entry.value;
  }

  set(key: K, value: V, ttlMs = this.ttlMs): void {
    this.lru.set(key, { value, expiresAt: this.now() + ttlMs });
  }

  /** Read-through: returns the cached value or computes, stores and returns it. Concurrent callers share one load. */
  async getOrLoad(key: K, load: () => Promise<V>): Promise<V> {
    const cached = this.get(key);
    if (cached !== undefined) return cached;
    const pending = this.inflight.get(key);
    if (pending !== undefined) return pending;
    const promise = load().then(
      (value) => {
        this.set(key, value);
        this.inflight.delete(key);
        return value;
      },
      (error: unknown) => {
        this.inflight.delete(key);
        throw error;
      }
    );
    this.inflight.set(key, promise);
    return promise;
  }
}
