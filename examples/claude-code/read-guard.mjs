#!/usr/bin/env node
// Optional Claude Code PreToolUse hook: deny the built-in Read tool on a large file when no offset/limit is given,
// and point the model at ctx_outline / ctx_symbol / ctx_read instead. No dependencies; Node 18+.
//
// Input (stdin, JSON): { hook_event_name: "PreToolUse", tool_name: "Read", tool_input: { file_path, offset?, limit? }, cwd, ... }
// Output: nothing (allow), or on stdout
//   { "hookSpecificOutput": { "hookEventName": "PreToolUse", "permissionDecision": "deny", "permissionDecisionReason": "..." } }
// with exit code 0. The reason is shown to the model. See README "Enforcement hook" for what was and was not verified.
//
// Settings (environment variables):
//   LEAN_CONTEXT_READ_MAX_TOKENS  deny above this many estimated tokens (default 6000)
//   LEAN_CONTEXT_READ_GUARD=off   disable the guard
import { statSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';

// Bytes per token, a deliberately rough estimate for source code (the server's own counter is more careful).
const BYTES_PER_TOKEN = 3.6;
const PASS_THROUGH = /\.(png|jpe?g|gif|webp|bmp|ico|svg|pdf|ipynb)$/i;

function readStdin() {
  return new Promise((resolvePromise) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => (data += chunk));
    process.stdin.on('end', () => resolvePromise(data));
    process.stdin.on('error', () => resolvePromise(''));
  });
}

function decide(input, env) {
  if (env.LEAN_CONTEXT_READ_GUARD === 'off') return undefined;
  if (input?.tool_name !== 'Read') return undefined;
  const toolInput = input.tool_input ?? {};
  if (toolInput.offset !== undefined || toolInput.limit !== undefined) return undefined;
  const filePath = typeof toolInput.file_path === 'string' ? toolInput.file_path : undefined;
  if (filePath === undefined || PASS_THROUGH.test(filePath)) return undefined;
  const cwd = typeof input.cwd === 'string' ? input.cwd : process.cwd();
  const abs = isAbsolute(filePath) ? filePath : resolve(cwd, filePath);
  let size;
  try {
    const stat = statSync(abs);
    if (!stat.isFile()) return undefined;
    size = stat.size;
  } catch {
    return undefined;
  }
  const limit = Number.parseInt(env.LEAN_CONTEXT_READ_MAX_TOKENS ?? '6000', 10);
  const estimate = Math.round(size / BYTES_PER_TOKEN);
  if (!Number.isFinite(limit) || estimate <= limit) return undefined;
  const rel = relative(cwd, abs).replace(/\\/g, '/');
  const shown = rel.startsWith('..') ? abs.replace(/\\/g, '/') : rel;
  return (
    `${shown} is about ${estimate} tokens. Instead of reading all of it: ctx_outline {"path":"${shown}"} for its structure, ` +
    `ctx_symbol {"name":"..."} for one declaration, ctx_read {"path":"${shown}","start":N,"end":M} for lines, ` +
    'or Read again with offset and limit (needed before editing).'
  );
}

const raw = await readStdin();
let input;
try {
  input = JSON.parse(raw);
} catch {
  process.exit(0); // never block on input we do not understand
}
const reason = decide(input, process.env);
if (reason !== undefined) {
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } }));
}
process.exit(0);
