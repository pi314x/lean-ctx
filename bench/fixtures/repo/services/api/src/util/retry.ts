import { logger } from './logger.js';

export interface RetryOptions {
  /** Attempts including the first one. */
  attempts: number;
  /** Delay before the second attempt (ms). */
  baseDelayMs: number;
  /** Upper bound for any single delay (ms). */
  maxDelayMs: number;
  /** Multiplier per attempt. */
  factor: number;
  /** Full jitter: the delay is random in [0, computed]. */
  jitter: boolean;
  /** Return false to stop retrying on this error. */
  retryOn?: (error: unknown, attempt: number) => boolean;
  signal?: AbortSignal;
}

export const DEFAULT_RETRY: RetryOptions = {
  attempts: 5,
  baseDelayMs: 100,
  maxDelayMs: 10_000,
  factor: 2,
  jitter: true
};

export class RetryAbortedError extends Error {
  constructor() {
    super('retry aborted');
    this.name = 'RetryAbortedError';
  }
}

/** Exponential backoff: base * factor^(attempt-1), capped, optionally with full jitter. */
export function backoffDelay(attempt: number, options: Pick<RetryOptions, 'baseDelayMs' | 'maxDelayMs' | 'factor' | 'jitter'>, random: () => number = Math.random): number {
  const raw = Math.min(options.maxDelayMs, options.baseDelayMs * options.factor ** (attempt - 1));
  return options.jitter ? Math.floor(random() * raw) : raw;
}

const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted === true) return reject(new RetryAbortedError());
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        reject(new RetryAbortedError());
      },
      { once: true }
    );
  });

/**
 * Runs `operation` until it succeeds or the attempts run out, sleeping with exponential backoff between attempts.
 * The last error is rethrown unchanged.
 */
export async function withRetry<T>(operation: (attempt: number) => Promise<T>, overrides: Partial<RetryOptions> = {}): Promise<T> {
  const options = { ...DEFAULT_RETRY, ...overrides };
  let lastError: unknown;
  for (let attempt = 1; attempt <= options.attempts; attempt += 1) {
    try {
      return await operation(attempt);
    } catch (error) {
      lastError = error;
      if (attempt === options.attempts || options.retryOn?.(error, attempt) === false) break;
      const delay = backoffDelay(attempt, options);
      logger.debug('retrying', { attempt, delay });
      await sleep(delay, options.signal);
    }
  }
  throw lastError;
}

/** Errors worth retrying over HTTP: timeouts, resets, 429 and 5xx. */
export function isTransient(error: unknown): boolean {
  const e = error as { code?: string; status?: number };
  if (e.code === 'ECONNRESET' || e.code === 'ETIMEDOUT' || e.code === 'EAI_AGAIN') return true;
  return e.status === 429 || (typeof e.status === 'number' && e.status >= 500);
}
