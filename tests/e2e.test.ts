import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FIXTURE, tempDir } from './helpers.js';

const SERVER = join(process.cwd(), 'dist', 'index.js');

const textOf = (result: unknown): string => {
  const content = (result as { content?: { type: string; text?: string }[] }).content ?? [];
  return content.map((part) => part.text ?? '').join('\n');
};

describe('stdio end to end: the built server, a real MCP client, every tool', () => {
  let client: Client;

  beforeAll(async () => {
    if (!existsSync(SERVER)) throw new Error('dist/index.js is missing: run `npm run build` first (npm test does).');
    const dir = tempDir('lean-context-e2e-');
    const config = join(dir, 'config.json');
    writeFileSync(config, JSON.stringify({ run: { allow: [{ command: 'git', subcommands: ['--version'] }, { command: 'node', subcommands: ['--version'] }] } }));
    client = new Client({ name: 'e2e', version: '0.0.0' });
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [SERVER, '--root', FIXTURE, '--config', config, '--cache-dir', join(dir, 'cache'), '--no-watch'],
        stderr: 'pipe'
      })
    );
  }, 60_000);

  afterAll(async () => {
    await client?.close();
  });

  it('lists the seven ctx_* tools with schemas and sends instructions', async () => {
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual(['ctx_expand', 'ctx_outline', 'ctx_read', 'ctx_run', 'ctx_search', 'ctx_stats', 'ctx_symbol']);
    const search = tools.find((tool) => tool.name === 'ctx_search');
    expect(search?.inputSchema.required).toEqual(['query']);
    expect(client.getInstructions()).toMatch(/ctx_search/);
  });

  it('answers every tool over the wire', async () => {
    const search = textOf(await client.callTool({ name: 'ctx_search', arguments: { query: 'token bucket rate limiting' } }));
    expect(search).toMatch(/services\/api\/src\/http\/middleware\.ts:\d+-\d+ function rateLimit/);

    const outline = textOf(await client.callTool({ name: 'ctx_outline', arguments: { path: 'crates/geo/src/route.rs' } }));
    expect(outline).toMatch(/pub fn two_opt\(/);

    const symbol = textOf(await client.callTool({ name: 'ctx_symbol', arguments: { name: 'Ledger.close_period' } }));
    expect(symbol).toMatch(/workers\/billing\/billing\/ledger\.py:\d+-\d+ method Ledger\.close_period/);

    const read = textOf(await client.callTool({ name: 'ctx_read', arguments: { path: 'contracts/Escrow.sol', start: 1, end: 3 } }));
    expect(read).toMatch(/^contracts\/Escrow\.sol:1-3 of \d+\n1: \/\/ SPDX/);

    const refused = await client.callTool({ name: 'ctx_read', arguments: { path: '../../package.json' } });
    expect(refused.isError).toBe(true);

    const run = textOf(await client.callTool({ name: 'ctx_run', arguments: { command: 'node', args: ['--version'] } }));
    expect(run).toMatch(/\$ node --version → exit 0 .* handle r1/);
    expect(run).toMatch(/v\d+\.\d+\.\d+/);

    const denied = await client.callTool({ name: 'ctx_run', arguments: { command: 'node', args: ['-e', '1'] } });
    expect(denied.isError).toBe(true);

    const expand = textOf(await client.callTool({ name: 'ctx_expand', arguments: { handle: 'r1', grep: 'v\\d+' } }));
    expect(expand).toMatch(/1: v\d+/);

    const stats = textOf(await client.callTool({ name: 'ctx_stats', arguments: {} }));
    expect(stats).toMatch(/ctx_search\s+1/);
    expect(stats).toMatch(/method: heuristic-v1/);

    const invalid = await client.callTool({ name: 'ctx_search', arguments: { query: 42 } });
    expect(invalid.isError).toBe(true);
  }, 60_000);
});
