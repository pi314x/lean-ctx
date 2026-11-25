export type Level = 'debug' | 'info' | 'warn' | 'error';

const ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export interface LogRecord {
  level: Level;
  msg: string;
  time: string;
  [field: string]: unknown;
}

const REDACTED_KEYS = new Set(['authorization', 'cookie', 'token', 'secret', 'apikey', 'api_key']);

/** Replaces values of sensitive keys with "[redacted]", recursively. */
export function redact(value: unknown, depth = 0): unknown {
  if (depth > 6 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => redact(item, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, inner] of Object.entries(value)) {
    out[key] = REDACTED_KEYS.has(key.toLowerCase()) ? '[redacted]' : redact(inner, depth + 1);
  }
  return out;
}

/** JSON-lines logger. One line per record on stdout; errors on stderr. */
export class Logger {
  constructor(
    private level: Level = 'info',
    private readonly base: Record<string, unknown> = {}
  ) {}

  child(fields: Record<string, unknown>): Logger {
    return new Logger(this.level, { ...this.base, ...fields });
  }

  setLevel(level: Level): void {
    this.level = level;
  }

  debug(msg: string, fields: Record<string, unknown> = {}): void {
    this.write('debug', msg, fields);
  }

  info(msg: string, fields: Record<string, unknown> = {}): void {
    this.write('info', msg, fields);
  }

  warn(msg: string, fields: Record<string, unknown> = {}): void {
    this.write('warn', msg, fields);
  }

  error(msg: string, fields: Record<string, unknown> = {}): void {
    this.write('error', msg, fields);
  }

  private write(level: Level, msg: string, fields: Record<string, unknown>): void {
    if (ORDER[level] < ORDER[this.level]) return;
    const record: LogRecord = { level, msg, time: new Date().toISOString(), ...(redact({ ...this.base, ...fields }) as Record<string, unknown>) };
    const line = `${JSON.stringify(record)}\n`;
    if (level === 'error') process.stderr.write(line);
    else process.stdout.write(line);
  }
}

export const logger = new Logger((process.env.LOG_LEVEL as Level | undefined) ?? 'info');
