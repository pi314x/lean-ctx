import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ledgerFromEnv } from '../src/ledger.js';
import { FIXTURE, engineFor, tempDir } from './helpers.js';

interface Line {
  layer: string;
  kind: string;
  sent: number;
  baseline?: number;
  counter: string;
}

function withLedger() {
  const file = join(tempDir(), 'ledger.jsonl');
  const ledger = ledgerFromEnv('context', 'heuristic-v1', { CTX_LEDGER_FILE: file, CTX_LEDGER_SESSION: 'test-session' });
  const lines = (): Line[] => {
    try {
      return readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as Line);
    } catch {
      return [];
    }
  };
  return { file, ledger, lines };
}

describe('the ledger', () => {
  it('records the tokens returned and the baseline of each call, as the engine accounts them', async () => {
    const { ledger, lines } = withLedger();
    const { engine } = engineFor(FIXTURE, { ledger });
    const measured = await engine.measure('ctx_search', { query: 'verifyToken' });
    await engine.call('ctx_search', { query: 'verifyToken' });
    const [line] = lines();
    expect(lines()).toHaveLength(1);
    expect(line).toMatchObject({ layer: 'context', kind: 'ctx_search', counter: 'heuristic-v1', sent: measured.returned, baseline: measured.baseline });
    expect(measured.baseline).toBeGreaterThan(0);
  });

  it('keeps a baseline of zero for a call that adds cost without replacing anything, so the saving agrees with ctx_stats', async () => {
    const { ledger, lines } = withLedger();
    const { engine } = engineFor(FIXTURE, { ledger });
    const refused = await engine.call('ctx_expand', { handle: 'run-nope' });
    expect(refused.isError).toBe(true);
    const [line] = lines();
    expect(line?.kind).toBe('ctx_expand');
    expect(line?.sent).toBeGreaterThan(0);
    expect(line?.baseline).toBe(0);
  });

  it('does not record ctx_stats, which accounts for nothing', async () => {
    const { ledger, lines } = withLedger();
    const { engine } = engineFor(FIXTURE, { ledger });
    await engine.call('ctx_stats', {});
    expect(lines()).toEqual([]);
  });

  it('stores no query, path or output: only counts and ids', async () => {
    const { file, ledger } = withLedger();
    const { engine } = engineFor(FIXTURE, { ledger });
    await engine.call('ctx_search', { query: 'verifyToken' });
    const raw = readFileSync(file, 'utf8');
    expect(raw).not.toContain('verifyToken');
    expect(raw).not.toContain('jwt.ts');
  });

  it('never fails a tool call because the ledger cannot be written', async () => {
    const blocker = join(tempDir(), 'a-file');
    writeFileSync(blocker, '');
    const ledger = ledgerFromEnv('context', 'heuristic-v1', { CTX_LEDGER_FILE: join(blocker, 'ledger.jsonl') });
    const { engine } = engineFor(FIXTURE, { ledger });
    const result = await engine.call('ctx_search', { query: 'verifyToken' });
    expect(result.isError).toBeUndefined();
    expect(result.text).toContain('verifyToken');
    expect(ledger?.dropped).toBe(1);
  });

  it('costs nothing and writes nothing when no ledger is configured', async () => {
    expect(ledgerFromEnv('context', 'heuristic-v1', {})).toBeUndefined();
    const { engine } = engineFor(FIXTURE);
    expect((await engine.call('ctx_search', { query: 'verifyToken' })).text).toContain('verifyToken');
  });
});
