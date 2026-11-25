import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { afterEach, describe, expect, it } from 'vitest';
import { Engine } from '../src/engine.js';
import { serveOverHttp, type HttpHandle } from '../src/http.js';
import { silentLog } from '../src/log.js';
import { defaultCounter } from '../src/tokens.js';
import { FIXTURE, engineFor, tempDir, tempRepo } from './helpers.js';

const SERVER = join(process.cwd(), 'dist', 'index.js');

const async_cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of async_cleanups.splice(0).reverse()) await cleanup().catch(() => undefined);
});

const textOf = (result: unknown): string => {
  const content = (result as { content?: { type: string; text?: string }[] }).content ?? [];
  return content.map((part) => part.text ?? '').join('\n');
};

const FILES = {
  'src/a.ts': 'export function alpha(): number {\n  return 1;\n}\n',
  'src/b.ts': 'export function beta(): number {\n  return 2;\n}\n'
};
const CONFIG = { run: { allow: [{ command: 'node', subcommands: ['--version'] }] } };

async function httpServer(options: { token?: string; maxSessions?: number } = {}): Promise<HttpHandle> {
  const { index, config } = engineFor(tempRepo(FILES), { config: CONFIG });
  const newEngine = (shared: boolean): Engine => new Engine(index, shared ? { ...config, dedupeReads: false } : config, defaultCounter);
  const handle = await serveOverHttp(newEngine, {
    host: '127.0.0.1',
    port: 0,
    log: silentLog,
    ...(options.token !== undefined && { token: options.token }),
    ...(options.maxSessions !== undefined && { maxSessions: options.maxSessions })
  });
  async_cleanups.push(() => handle.close());
  return handle;
}

async function connect(handle: HttpHandle, options: { era: 'legacy' | 'modern'; headers?: Record<string, string> }): Promise<Client> {
  const client = new Client({ name: 'test', version: '0.0.0' }, { versionNegotiation: { mode: options.era === 'modern' ? 'auto' : 'legacy' } });
  await client.connect(new StreamableHTTPClientTransport(new URL(handle.url), { requestInit: { headers: options.headers ?? {} } }));
  async_cleanups.push(() => client.close());
  return client;
}

/** A raw request, so the Host and Origin headers can be set to values `fetch` would not send. */
function raw(url: string, headers: Record<string, string>, body = '{}'): Promise<{ status: number; text: string }> {
  const target = new URL(url);
  return new Promise((resolve, reject) => {
    const req = request(
      { host: target.hostname, port: target.port, path: target.pathname, method: 'POST', headers: { 'content-type': 'application/json', ...headers } },
      (res) => {
        let text = '';
        res.on('data', (chunk: Buffer) => void (text += chunk.toString('utf8')));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, text }));
      }
    );
    req.on('error', reject);
    req.end(body);
  });
}

const READ = { name: 'ctx_read', arguments: { path: 'src/a.ts', start: 1, end: 3 } };

describe('Streamable HTTP, 2025-era client (sessions)', () => {
  it('serves the seven tools and the instructions, and answers calls', async () => {
    const client = await connect(await httpServer(), { era: 'legacy' });
    expect(client.getProtocolEra()).toBe('legacy');
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual(['ctx_expand', 'ctx_outline', 'ctx_read', 'ctx_run', 'ctx_search', 'ctx_stats', 'ctx_symbol']);
    expect(client.getInstructions()).toMatch(/ctx_search/);

    expect(textOf(await client.callTool({ name: 'ctx_search', arguments: { query: 'alpha' } }))).toMatch(/src\/a\.ts:\d+-\d+/);
    expect(textOf(await client.callTool({ name: 'ctx_outline', arguments: { path: 'src/b.ts' } }))).toMatch(/function beta/);
    expect(textOf(await client.callTool(READ))).toMatch(/^src\/a\.ts:1-3 of 3\n1: export function alpha/);
  });

  it('keeps what each session was told apart: a repeat read is "unchanged" only for the session that already has it', async () => {
    const handle = await httpServer();
    const one = await connect(handle, { era: 'legacy' });
    const two = await connect(handle, { era: 'legacy' });

    expect(textOf(await one.callTool(READ))).toMatch(/^src\/a\.ts:1-3 of 3/);
    expect(textOf(await one.callTool(READ))).toMatch(/^Unchanged since it was returned earlier in this session/);
    // The second session never received those lines, so it must get them, not a note about someone else's context.
    expect(textOf(await two.callTool(READ))).toMatch(/^src\/a\.ts:1-3 of 3\n1: export function alpha/);
  });

  it('keeps stored command output under handles that belong to one session', async () => {
    const handle = await httpServer();
    const one = await connect(handle, { era: 'legacy' });
    const two = await connect(handle, { era: 'legacy' });

    const run = textOf(await one.callTool({ name: 'ctx_run', arguments: { command: 'node', args: ['--version'] } }));
    expect(run).toMatch(/handle r1/);
    expect(textOf(await one.callTool({ name: 'ctx_expand', arguments: { handle: 'r1', grep: 'v\\d+' } }))).toMatch(/v\d+\.\d+\.\d+/);
    expect(textOf(await two.callTool({ name: 'ctx_expand', arguments: { handle: 'r1', grep: 'v\\d+' } }))).toMatch(/No stored output under "r1"/);
  });

  it('still refuses paths outside the project and commands that are not allowed', async () => {
    const client = await connect(await httpServer(), { era: 'legacy' });
    expect((await client.callTool({ name: 'ctx_read', arguments: { path: '../../package.json' } })).isError).toBe(true);
    expect((await client.callTool({ name: 'ctx_run', arguments: { command: 'node', args: ['-e', '1'] } })).isError).toBe(true);
  });

  it('refuses a new session past the limit', async () => {
    const handle = await httpServer({ maxSessions: 1 });
    await connect(handle, { era: 'legacy' });
    await expect(connect(handle, { era: 'legacy' })).rejects.toThrow();
  });
});

describe('Streamable HTTP, 2026-07-28 client (stateless)', () => {
  it('serves the tools and answers calls', async () => {
    const client = await connect(await httpServer(), { era: 'modern' });
    expect(client.getProtocolEra()).toBe('modern');
    expect((await client.listTools()).tools).toHaveLength(7);
    expect(textOf(await client.callTool({ name: 'ctx_search', arguments: { query: 'beta' } }))).toMatch(/src\/b\.ts:\d+-\d+/);
  });

  it('separates clients by the x-lean-context-scope header', async () => {
    const handle = await httpServer();
    const alice = await connect(handle, { era: 'modern', headers: { 'x-lean-context-scope': 'alice' } });
    const bob = await connect(handle, { era: 'modern', headers: { 'x-lean-context-scope': 'bob' } });
    await alice.callTool(READ);
    expect(textOf(await alice.callTool(READ))).toMatch(/^Unchanged since/);
    expect(textOf(await bob.callTool(READ))).toMatch(/^src\/a\.ts:1-3 of 3/);
  });

  it('never answers "unchanged" to clients it cannot tell apart', async () => {
    const handle = await httpServer();
    const one = await connect(handle, { era: 'modern' });
    const two = await connect(handle, { era: 'modern' });
    await one.callTool(READ);
    // Same shared scope: whoever asks next may be a different client, so the lines are always sent.
    expect(textOf(await two.callTool(READ))).toMatch(/^src\/a\.ts:1-3 of 3\n1: export function alpha/);
    expect(textOf(await one.callTool(READ))).toMatch(/^src\/a\.ts:1-3 of 3/);
  });
});

describe('HTTP endpoint', () => {
  it('answers health checks and rejects other paths', async () => {
    const base = (await httpServer()).url.replace(/\/mcp$/, '');
    expect((await fetch(`${base}/healthz`)).status).toBe(200);
    expect((await fetch(`${base}/other`)).status).toBe(404);
  });

  it('requires the bearer token when one is set', async () => {
    const handle = await httpServer({ token: 's3cret-token' });
    const denied = await fetch(handle.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(denied.status).toBe(401);
    expect(denied.headers.get('www-authenticate')).toBe('Bearer');
    expect((await fetch(handle.url, { method: 'POST', headers: { authorization: 'Bearer nope' }, body: '{}' })).status).toBe(401);
    // A token of a different length must not throw inside the constant-time comparison.
    expect((await fetch(handle.url, { method: 'POST', headers: { authorization: 'Bearer s3cret-token-and-more' }, body: '{}' })).status).toBe(401);

    const client = await connect(handle, { era: 'legacy', headers: { authorization: 'Bearer s3cret-token' } });
    expect(await client.listTools()).toHaveProperty('tools');
  });

  it('rejects a foreign Host header and a foreign Origin (DNS rebinding)', async () => {
    const handle = await httpServer();
    expect((await raw(handle.url, { host: 'evil.example' })).status).toBe(403);
    expect((await raw(handle.url, { origin: 'https://evil.example' })).status).toBe(403);
  });

  it('rejects a body that is not JSON and one that is too large', async () => {
    const handle = await httpServer();
    expect((await raw(handle.url, {}, '{nope')).status).toBe(400);
    expect((await raw(handle.url, {}, JSON.stringify({ pad: 'x'.repeat(1_100_000) }))).status).toBe(413);
  });
});

describe('the built CLI over HTTP', () => {
  function start(args: string[], env: Record<string, string> = {}): { child: ChildProcess; url: Promise<string>; exit: Promise<{ code: number | null; stderr: string }> } {
    if (!existsSync(SERVER)) throw new Error('dist/index.js is missing: run `npm run build` first (npm test does).');
    const dir = tempDir('lean-context-http-');
    const config = join(dir, 'config.json');
    writeFileSync(config, JSON.stringify(CONFIG));
    const child = spawn(process.execPath, [SERVER, ...args, '--root', FIXTURE, '--config', config, '--cache-dir', join(dir, 'cache'), '--no-watch'], {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'ignore', 'pipe']
    });
    async_cleanups.push(async () => void child.kill());
    let stderr = '';
    const url = new Promise<string>((resolve, reject) => {
      child.stderr?.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
        const ready = /ready on (http:\/\/\S+\/mcp)/.exec(stderr);
        if (ready?.[1] !== undefined) resolve(ready[1]);
      });
      child.once('exit', () => reject(new Error(`exited before it was ready:\n${stderr}`)));
    });
    url.catch(() => undefined);
    const exit = new Promise<{ code: number | null; stderr: string }>((resolve) => child.once('exit', (code) => resolve({ code, stderr })));
    return { child, url, exit };
  }

  it('serves tools over HTTP on a port it picked, with the token it was given', async () => {
    const { url } = start(['--http', '--port', '0'], { LEAN_CONTEXT_TOKEN: 'cli-token-123' });
    const address = await url;
    expect((await fetch(address, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status).toBe(401);
    const client = new Client({ name: 'cli', version: '0.0.0' }, { versionNegotiation: { mode: 'legacy' } });
    await client.connect(new StreamableHTTPClientTransport(new URL(address), { requestInit: { headers: { authorization: 'Bearer cli-token-123' } } }));
    async_cleanups.push(() => client.close());
    expect(textOf(await client.callTool({ name: 'ctx_search', arguments: { query: 'token bucket rate limiting' } }))).toMatch(/middleware\.ts:\d+-\d+ function rateLimit/);
  }, 60_000);

  it('wires the per-client state: sessions get repeat-read notes, an unidentified stateless client never does', async () => {
    const { url } = start(['--http', '--port', '0']);
    const address = await url;
    const read = { name: 'ctx_read', arguments: { path: 'crates/geo/src/route.rs', start: 1, end: 3 } };

    const session = new Client({ name: 'cli', version: '0.0.0' }, { versionNegotiation: { mode: 'legacy' } });
    await session.connect(new StreamableHTTPClientTransport(new URL(address)));
    async_cleanups.push(() => session.close());
    expect(textOf(await session.callTool(read))).toMatch(/^crates\/geo\/src\/route\.rs:1-3 of \d+/);
    expect(textOf(await session.callTool(read))).toMatch(/^Unchanged since it was returned earlier in this session/);

    const stateless = new Client({ name: 'cli', version: '0.0.0' }, { versionNegotiation: { mode: 'auto' } });
    await stateless.connect(new StreamableHTTPClientTransport(new URL(address)));
    async_cleanups.push(() => stateless.close());
    const first = textOf(await stateless.callTool(read));
    expect(first).toMatch(/^crates\/geo\/src\/route\.rs:1-3 of \d+/);
    expect(textOf(await stateless.callTool(read))).toBe(first);
  }, 60_000);

  it('refuses to listen beyond loopback without a token', async () => {
    const { exit } = start(['--http', '--host', '0.0.0.0', '--port', '0'], { LEAN_CONTEXT_TOKEN: '' });
    const { code, stderr } = await exit;
    expect(code).toBe(1);
    expect(stderr).toMatch(/refusing to listen on 0\.0\.0\.0 without LEAN_CONTEXT_TOKEN/);
  }, 60_000);

  it('rejects an invalid port', async () => {
    const { exit } = start(['--http', '--port', '99999']);
    const { code, stderr } = await exit;
    expect(code).toBe(1);
    expect(stderr).toMatch(/invalid port: 99999/);
  }, 60_000);
});
