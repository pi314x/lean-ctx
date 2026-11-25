export interface StoredOutput {
  handle: string;
  command: string;
  exitCode: number | null;
  lines: string[];
  bytes: number;
  createdAt: number;
}

/**
 * The full output of recent `ctx_run` calls, in memory only, bounded by count and by total size.
 * The oldest entries go first. Handles are never reused within a process.
 */
export class OutputStore {
  private readonly entries = new Map<string, StoredOutput>();
  private bytes = 0;
  private next = 1;

  constructor(
    private readonly maxEntries: number,
    private readonly maxBytes: number
  ) {}

  put(command: string, exitCode: number | null, lines: string[]): StoredOutput {
    const bytes = lines.reduce((sum, line) => sum + line.length * 2 + 16, 0);
    const entry: StoredOutput = { handle: `r${this.next}`, command, exitCode, lines, bytes, createdAt: Date.now() };
    this.next += 1;
    this.entries.set(entry.handle, entry);
    this.bytes += bytes;
    for (const [handle, old] of this.entries) {
      if (this.entries.size <= this.maxEntries && this.bytes <= this.maxBytes) break;
      if (handle === entry.handle) break;
      this.entries.delete(handle);
      this.bytes -= old.bytes;
    }
    return entry;
  }

  get(handle: string): StoredOutput | undefined {
    return this.entries.get(handle.trim());
  }

  get size(): number {
    return this.entries.size;
  }

  handles(): string[] {
    return [...this.entries.keys()];
  }
}
