#!/usr/bin/env node
import { join, resolve } from 'node:path';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { loadConfig } from './config.js';
import { Engine } from './engine.js';
import { serveOverHttp } from './http.js';
import { ProjectIndex } from './index-db.js';
import { ledgerFromEnv } from './ledger.js';
import { messageOf, stderrLog } from './log.js';
import { createServer } from './server.js';
import { defaultCounter } from './tokens.js';
import { NAME, VERSION } from './version.js';

const HELP = `${NAME} ${VERSION}: ranked snippets, outlines and distilled command output for coding agents, over MCP (stdio or Streamable HTTP).

Usage:
  lean-context [--root DIR] [--config FILE]   serve over stdio (for hosts that spawn it)
  lean-context --http [--host H] [--port N]   serve over Streamable HTTP at http://HOST:PORT/mcp
  lean-context --index [--root DIR]           build or update the index, print a report, exit

Options:
  --root DIR        project root (default: $LEAN_CONTEXT_ROOT, else the current directory)
  --config FILE     configuration file (default: $LEAN_CONTEXT_CONFIG, else <root>/lean-context.config.json if present)
  --cache-dir DIR   where the index lives (default: <root>/.lean-context, which ignores itself)
  --no-watch        do not watch the tree; re-scan before queries instead
  --http            serve over Streamable HTTP instead of stdio
  --host HOST       HTTP bind address (default: $LEAN_CONTEXT_HOST, else 127.0.0.1)
  --port N          HTTP port (default: $LEAN_CONTEXT_PORT, else 3838)
  --index           index and exit
  --help            this text

HTTP environment:
  LEAN_CONTEXT_TOKEN          require "Authorization: Bearer <token>" on every request (required off loopback)
  LEAN_CONTEXT_ALLOWED_HOSTS  extra host names the endpoint answers to, comma separated (a reverse proxy's name)
`;

const LOOPBACK = new Set(['127.0.0.1', '::1', '[::1]', 'localhost']);
// Each HTTP client keeps its own stored command output; the stdio default (128 MB) would not bound many clients.
const HTTP_STORE_MAX_BYTES = 32_000_000;

interface Args {
  root: string;
  config?: string;
  cacheDir?: string;
  watch: boolean;
  index: boolean;
  help: boolean;
  http: boolean;
  host: string;
  port: number;
}

function parsePort(text: string): number {
  const port = Number(text);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`invalid port: ${text}`);
  return port;
}

function parseArgs(argv: string[], env: NodeJS.ProcessEnv): Args {
  const args: Args = {
    root: env.LEAN_CONTEXT_ROOT ?? process.cwd(),
    watch: true,
    index: false,
    help: false,
    http: false,
    host: env.LEAN_CONTEXT_HOST !== undefined && env.LEAN_CONTEXT_HOST !== '' ? env.LEAN_CONTEXT_HOST : '127.0.0.1',
    port: env.LEAN_CONTEXT_PORT !== undefined && env.LEAN_CONTEXT_PORT !== '' ? parsePort(env.LEAN_CONTEXT_PORT) : 3838
  };
  if (env.LEAN_CONTEXT_CONFIG !== undefined && env.LEAN_CONTEXT_CONFIG !== '') args.config = env.LEAN_CONTEXT_CONFIG;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = (): string => {
      const next = argv[(i += 1)];
      if (next === undefined) throw new Error(`${arg} needs a value`);
      return next;
    };
    switch (arg) {
      case '--root':
        args.root = value();
        break;
      case '--config':
        args.config = value();
        break;
      case '--cache-dir':
        args.cacheDir = value();
        break;
      case '--no-watch':
        args.watch = false;
        break;
      case '--index':
        args.index = true;
        break;
      case '--http':
        args.http = true;
        break;
      case '--host':
        args.host = value();
        break;
      case '--port':
        args.port = parsePort(value());
        break;
      case '--help':
      case '-h':
        args.help = true;
        break;
      default:
        throw new Error(`unknown argument: ${arg ?? ''}`);
    }
  }
  return args;
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2), process.env);
  if (args.help) {
    process.stdout.write(HELP);
    return 0;
  }
  const root = resolve(args.root);
  const config = await loadConfig(args.config ?? join(root, 'lean-context.config.json'), args.config !== undefined);
  const index = new ProjectIndex({
    root,
    ...(args.cacheDir !== undefined && { cacheDir: resolve(args.cacheDir) }),
    counter: defaultCounter,
    walk: { maxFileBytes: config.index.maxFileBytes, maxFiles: config.index.maxFiles, ignore: config.index.ignore },
    log: stderrLog,
    watch: !args.index && args.watch && config.index.watch
  });

  if (args.index) {
    const report = index.refresh();
    process.stdout.write(
      `${root}: ${report.files} files (${report.added} added, ${report.updated} updated, ${report.removed} removed, ${report.skipped} skipped) in ${report.ms} ms; ${index.chunkCount()} chunks\n`
    );
    index.close();
    return 0;
  }

  const ledger = ledgerFromEnv('context', defaultCounter.method);
  let handle: { close(): Promise<void> };
  if (args.http) {
    const token = process.env.LEAN_CONTEXT_TOKEN !== undefined && process.env.LEAN_CONTEXT_TOKEN !== '' ? process.env.LEAN_CONTEXT_TOKEN : undefined;
    if (token === undefined && !LOOPBACK.has(args.host)) {
      throw new Error(
        `refusing to listen on ${args.host} without LEAN_CONTEXT_TOKEN: the endpoint can run allowed commands and read the project. Set the token, or bind to 127.0.0.1.`
      );
    }
    const allowedHosts = (process.env.LEAN_CONTEXT_ALLOWED_HOSTS ?? '')
      .split(',')
      .map((name) => name.trim())
      .filter((name) => name !== '');
    // One engine per client over the one index; clients that cannot be told apart share one that never says "unchanged".
    const newEngine = (shared: boolean): Engine =>
      new Engine(
        index,
        { ...config, store: { ...config.store, maxBytes: Math.min(config.store.maxBytes, HTTP_STORE_MAX_BYTES) }, ...(shared && { dedupeReads: false }) },
        defaultCounter,
        ledger
      );
    const http = await serveOverHttp(newEngine, { host: args.host, port: args.port, ...(token !== undefined && { token }), allowedHosts });
    handle = http;
    stderrLog(`ready on ${http.url}, root ${root}, ${config.run.allow.length} ctx_run rule(s)`);
    if (token === undefined) {
      stderrLog('warning: no LEAN_CONTEXT_TOKEN set, so any process on this machine that can reach this port can read the project and run allowed commands');
    }
  } else {
    const engine = new Engine(index, config, defaultCounter, ledger);
    handle = serveStdio(() => createServer(engine), { onerror: (error) => stderrLog(`stdio: ${messageOf(error)}`) });
    stderrLog(`ready on stdio, root ${root}, ${config.run.allow.length} ctx_run rule(s)`);
  }
  // Warm the index shortly after start so the first query does not pay for a full scan.
  setTimeout(() => {
    try {
      const report = index.refresh();
      stderrLog(`indexed ${report.files} files in ${report.ms} ms`);
    } catch (error) {
      stderrLog(`indexing failed: ${messageOf(error)}`);
    }
  }, 250).unref();
  const shutdown = async (): Promise<void> => {
    await handle.close();
    index.close();
    process.exit(0);
  };
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => void shutdown());
  return -1;
}

main().then(
  (code) => {
    // -1: serving, the open handles keep the process alive.
    if (code >= 0) process.exit(code);
  },
  (error: unknown) => {
    stderrLog(`error: ${messageOf(error)}`);
    process.exit(1);
  }
);
