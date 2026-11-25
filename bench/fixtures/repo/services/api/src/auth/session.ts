import { randomBytes } from 'node:crypto';
import { AuthError } from './errors.js';
import type { Clock } from '../util/clock.js';
import { systemClock } from '../util/clock.js';
import { LruCache } from '../store/lru.js';
import { logger } from '../util/logger.js';

export interface Session {
  id: string;
  userId: string;
  createdAt: number;
  lastSeenAt: number;
  ip?: string;
  userAgent?: string;
  data: Record<string, unknown>;
}

export interface SessionStoreOptions {
  /** Idle timeout: a session not seen for this long expires (ms). */
  idleTimeoutMs: number;
  /** Absolute lifetime regardless of activity (ms). */
  absoluteTimeoutMs: number;
  /** Most sessions kept in memory; the least recently used are evicted first. */
  maxSessions: number;
  /** Most concurrent sessions per user; the oldest is revoked when exceeded. */
  maxPerUser: number;
  clock?: Clock;
}

const DEFAULTS: SessionStoreOptions = {
  idleTimeoutMs: 30 * 60_000,
  absoluteTimeoutMs: 12 * 60 * 60_000,
  maxSessions: 50_000,
  maxPerUser: 5
};

/** In-memory session store with idle and absolute expiry, per-user limits and LRU eviction. */
export class SessionStore {
  private readonly sessions: LruCache<string, Session>;
  private readonly byUser = new Map<string, Set<string>>();
  private readonly options: SessionStoreOptions;
  private readonly clock: Clock;

  constructor(options: Partial<SessionStoreOptions> = {}) {
    this.options = { ...DEFAULTS, ...options };
    this.clock = options.clock ?? systemClock;
    this.sessions = new LruCache<string, Session>(this.options.maxSessions, (id, session) => this.forget(id, session.userId));
  }

  create(userId: string, meta: { ip?: string; userAgent?: string } = {}): Session {
    const now = this.clock.now();
    const session: Session = {
      id: randomBytes(24).toString('base64url'),
      userId,
      createdAt: now,
      lastSeenAt: now,
      ...(meta.ip !== undefined && { ip: meta.ip }),
      ...(meta.userAgent !== undefined && { userAgent: meta.userAgent }),
      data: {}
    };
    this.sessions.set(session.id, session);
    const ids = this.byUser.get(userId) ?? new Set<string>();
    ids.add(session.id);
    this.byUser.set(userId, ids);
    this.enforcePerUserLimit(userId);
    return session;
  }

  /**
   * Returns a live session and slides its idle window, or throws `session_expired`.
   * An expired session is removed on the way out.
   */
  touch(id: string): Session {
    const session = this.sessions.get(id);
    if (session === undefined) throw new AuthError('session_expired', 'unknown session');
    const now = this.clock.now();
    if (this.isExpired(session, now)) {
      this.revoke(id);
      throw new AuthError('session_expired', 'session expired');
    }
    session.lastSeenAt = now;
    return session;
  }

  isExpired(session: Session, now = this.clock.now()): boolean {
    return now - session.lastSeenAt > this.options.idleTimeoutMs || now - session.createdAt > this.options.absoluteTimeoutMs;
  }

  revoke(id: string): boolean {
    const session = this.sessions.get(id);
    if (session === undefined) return false;
    this.sessions.delete(id);
    this.forget(id, session.userId);
    return true;
  }

  /** Signs a user out everywhere, e.g. after a password change. */
  revokeAllForUser(userId: string): number {
    const ids = [...(this.byUser.get(userId) ?? [])];
    for (const id of ids) this.revoke(id);
    logger.info('revoked all sessions', { userId, count: ids.length });
    return ids.length;
  }

  /** Drops expired sessions; run it on a timer. Returns how many were removed. */
  sweep(): number {
    const now = this.clock.now();
    let removed = 0;
    for (const [id, session] of this.sessions.entries()) {
      if (this.isExpired(session, now)) {
        this.revoke(id);
        removed += 1;
      }
    }
    return removed;
  }

  countForUser(userId: string): number {
    return this.byUser.get(userId)?.size ?? 0;
  }

  private enforcePerUserLimit(userId: string): void {
    const ids = this.byUser.get(userId);
    if (ids === undefined || ids.size <= this.options.maxPerUser) return;
    const oldest = [...ids]
      .map((id) => this.sessions.peek(id))
      .filter((s): s is Session => s !== undefined)
      .sort((a, b) => a.createdAt - b.createdAt);
    while (oldest.length > this.options.maxPerUser) {
      const victim = oldest.shift() as Session;
      this.revoke(victim.id);
    }
  }

  private forget(id: string, userId: string): void {
    const ids = this.byUser.get(userId);
    if (ids === undefined) return;
    ids.delete(id);
    if (ids.size === 0) this.byUser.delete(userId);
  }
}
