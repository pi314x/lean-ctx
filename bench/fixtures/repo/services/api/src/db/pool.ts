import { logger } from '../util/logger.js';

export interface Connection {
  id: number;
  query<T>(sql: string, params: unknown[]): Promise<T[]>;
  close(): Promise<void>;
  healthy(): boolean;
}

export type Connector = () => Promise<Connection>;

export interface PoolOptions {
  min: number;
  max: number;
  /** How long `acquire` waits for a free connection before failing (ms). */
  acquireTimeoutMs: number;
  /** Idle connections above `min` are closed after this long (ms). */
  idleTimeoutMs: number;
}

export class PoolTimeoutError extends Error {
  constructor(waitedMs: number) {
    super(`timed out after ${waitedMs} ms waiting for a database connection`);
    this.name = 'PoolTimeoutError';
  }
}

interface Waiter {
  resolve: (connection: Connection) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

/**
 * A bounded connection pool. Waiters are served first-in first-out; a broken connection is
 * discarded on release and replaced lazily.
 */
export class Pool {
  private readonly idle: { connection: Connection; since: number }[] = [];
  private readonly waiters: Waiter[] = [];
  private total = 0;
  private closed = false;

  constructor(
    private readonly connect: Connector,
    private readonly options: PoolOptions
  ) {}

  async acquire(): Promise<Connection> {
    if (this.closed) throw new Error('pool is closed');
    const free = this.idle.pop();
    if (free !== undefined) return free.connection;
    if (this.total < this.options.max) {
      this.total += 1;
      try {
        return await this.connect();
      } catch (error) {
        this.total -= 1;
        throw error;
      }
    }
    return new Promise<Connection>((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = this.waiters.findIndex((w) => w.timer === timer);
        if (index >= 0) this.waiters.splice(index, 1);
        reject(new PoolTimeoutError(this.options.acquireTimeoutMs));
      }, this.options.acquireTimeoutMs);
      this.waiters.push({ resolve, reject, timer });
    });
  }

  release(connection: Connection): void {
    if (!connection.healthy()) {
      this.total -= 1;
      void connection.close().catch(() => undefined);
      logger.warn('discarded broken connection', { id: connection.id });
      return;
    }
    const waiter = this.waiters.shift();
    if (waiter !== undefined) {
      clearTimeout(waiter.timer);
      waiter.resolve(connection);
      return;
    }
    this.idle.push({ connection, since: Date.now() });
  }

  /** Runs one query on a pooled connection. */
  async query<T>(sql: string, params: unknown[] = []): Promise<T[]> {
    const connection = await this.acquire();
    try {
      return await connection.query<T>(sql, params);
    } finally {
      this.release(connection);
    }
  }

  /** Closes idle connections above `min` that have been idle longer than idleTimeoutMs. */
  reapIdle(now = Date.now()): number {
    let closed = 0;
    for (let i = this.idle.length - 1; i >= 0 && this.total > this.options.min; i -= 1) {
      const entry = this.idle[i] as { connection: Connection; since: number };
      if (now - entry.since < this.options.idleTimeoutMs) continue;
      this.idle.splice(i, 1);
      this.total -= 1;
      closed += 1;
      void entry.connection.close().catch(() => undefined);
    }
    return closed;
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const waiter of this.waiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error('pool is closing'));
    }
    await Promise.all(this.idle.splice(0).map((entry) => entry.connection.close()));
  }

  stats(): { total: number; idle: number; waiting: number } {
    return { total: this.total, idle: this.idle.length, waiting: this.waiters.length };
  }
}
