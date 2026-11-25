import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { tempRepo } from './helpers.js';

const HOOK = join(process.cwd(), 'examples', 'claude-code', 'read-guard.mjs');

function runHook(input: unknown, env: Record<string, string> = {}): { stdout: string; status: number | null } {
  const result = spawnSync(process.execPath, [HOOK], { input: typeof input === 'string' ? input : JSON.stringify(input), encoding: 'utf8', env: { ...process.env, ...env } });
  return { stdout: result.stdout, status: result.status };
}

describe('read-guard hook (PreToolUse)', () => {
  const root = (): string => tempRepo({ 'big.ts': `${'export const value = computeSomethingExpensive(1, 2, 3);\n'.repeat(1000)}`, 'small.ts': 'export const a = 1;\n' });

  it('denies a whole-file Read of a large file and points at ctx_outline', () => {
    const cwd = root();
    const { stdout, status } = runHook({ hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: join(cwd, 'big.ts') }, cwd });
    expect(status).toBe(0);
    const out = JSON.parse(stdout) as { hookSpecificOutput: { hookEventName: string; permissionDecision: string; permissionDecisionReason: string } };
    expect(out.hookSpecificOutput.hookEventName).toBe('PreToolUse');
    expect(out.hookSpecificOutput.permissionDecision).toBe('deny');
    expect(out.hookSpecificOutput.permissionDecisionReason).toMatch(/ctx_outline \{"path":"big\.ts"\}/);
  });

  it('allows small files, ranged reads, other tools, a disabled guard and unparseable input', () => {
    const cwd = root();
    const big = join(cwd, 'big.ts');
    const allowed = [
      runHook({ tool_name: 'Read', tool_input: { file_path: join(cwd, 'small.ts') }, cwd }),
      runHook({ tool_name: 'Read', tool_input: { file_path: big, offset: 1, limit: 50 }, cwd }),
      runHook({ tool_name: 'Grep', tool_input: { pattern: 'x' }, cwd }),
      runHook({ tool_name: 'Read', tool_input: { file_path: big }, cwd }, { LEAN_CONTEXT_READ_GUARD: 'off' }),
      runHook({ tool_name: 'Read', tool_input: { file_path: big }, cwd }, { LEAN_CONTEXT_READ_MAX_TOKENS: '1000000' }),
      runHook('not json')
    ];
    for (const result of allowed) {
      expect(result.status).toBe(0);
      expect(result.stdout).toBe('');
    }
  });
});
