import { readFile } from 'node:fs/promises';
import { z } from 'zod';

const runRule = z
  .object({
    command: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9._+-]*$/, 'a bare program name: letters, digits, dot, dash, plus, underscore; no paths'),
    /**
     * Allowed leading arguments, each a space-separated sequence of patterns (`*` matches within one argument).
     * `["status", "log", "run test*"]`. Omitted: any arguments (still subject to denyArgs and the global checks).
     */
    subcommands: z.array(z.string().min(1)).optional(),
    /** Patterns refused anywhere in the arguments (`--output*`, `-c`). For `--flag=value`, the part before `=` is checked too. */
    denyArgs: z.array(z.string().min(1)).default([])
  })
  .strict();

export type RunRule = z.infer<typeof runRule>;

export const configSchema = z
  .object({
    index: z
      .object({
        /** Files larger than this are not indexed. */
        maxFileBytes: z.number().int().min(1024).max(50_000_000).default(1_000_000),
        maxFiles: z.number().int().min(1).max(1_000_000).default(100_000),
        /** Extra gitignore-style patterns. */
        ignore: z.array(z.string()).default([]),
        /** Watch the tree for changes (recommended); without it the tree is re-scanned before queries. */
        watch: z.boolean().default(true)
      })
      .strict()
      .default({ maxFileBytes: 1_000_000, maxFiles: 100_000, ignore: [], watch: true }),
    run: z
      .object({
        /** Deny by default: only commands matching a rule run. */
        allow: z.array(runRule).default([]),
        timeoutMs: z.number().int().min(1000).max(3_600_000).default(300_000),
        maxOutputBytes: z.number().int().min(10_000).max(200_000_000).default(16_000_000),
        /** Extra environment variable names passed through to commands (on top of the safe built-in list). */
        env: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/)).default([])
      })
      .strict()
      .default({ allow: [], timeoutMs: 300_000, maxOutputBytes: 16_000_000, env: [] }),
    store: z
      .object({
        maxEntries: z.number().int().min(1).max(500).default(30),
        maxBytes: z.number().int().min(1_000_000).max(2_000_000_000).default(128_000_000)
      })
      .strict()
      .default({ maxEntries: 30, maxBytes: 128_000_000 }),
    /** Remember what was returned in this session and answer an identical repeat read with a short note. */
    dedupeReads: z.boolean().default(true)
  })
  .strict();

export type Config = z.infer<typeof configSchema>;

export const defaultConfig = (): Config => configSchema.parse({});

export function parseConfig(value: unknown): Config {
  const parsed = configSchema.safeParse(value);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`).join('; ');
    throw new Error(`invalid configuration: ${issues}`);
  }
  return parsed.data;
}

/** Reads a configuration file. A missing optional file is the default configuration (and `ctx_run` refuses everything). */
export async function loadConfig(path: string, required: boolean): Promise<Config> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if (!required && (error as NodeJS.ErrnoException).code === 'ENOENT') return defaultConfig();
    throw new Error(`cannot read the configuration file ${path}: ${(error as Error).message}`);
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    throw new Error(`the configuration file ${path} is not valid JSON: ${(error as Error).message}`);
  }
  return parseConfig(json);
}
