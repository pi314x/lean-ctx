import { Server, type CallToolResult, type Tool } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { schemas, type Engine, type ToolName } from './engine.js';
import { messageOf } from './log.js';
import { NAME, VERSION } from './version.js';

export const INSTRUCTIONS = `lean-context returns just enough code and command output, and keeps the rest one call away. Prefer it to whole-file reads, grep chains and raw shell output:
- Finding code: ctx_search (ranked snippets with path:lines and the enclosing symbol) instead of grep followed by reading files.
- Understanding a file: ctx_outline first; ctx_symbol for one function, class or method; ctx_read with start/end for exact lines. Read a whole file only when you are about to edit most of it.
- Tests, builds, type checks, git: ctx_run returns the failures, errors and a summary; the full output stays under a handle that ctx_expand can grep or slice. Do not re-run a command just to see more of its output.
- Do not re-read what was already returned in this conversation; an identical repeat read answers with a short note.
Token figures are estimates (ctx_stats).`;

const DESCRIPTIONS: Record<ToolName, string> = {
  ctx_search:
    'Ranked code search over the project (BM25 on identifier-split tokens; symbol names weigh most). Returns path:start-end, the enclosing symbol and a trimmed snippet for each hit, merged and de-duplicated, within budget_tokens. Use instead of grep + reading files. Expand a hit with ctx_symbol or ctx_read.',
  ctx_outline:
    'Skeleton of one file: declarations and signatures with line ranges, first line of doc comments, imports collapsed to a count. Usually a small fraction of the file. Use before reading a file.',
  ctx_symbol:
    'The full body of one function, class, method, type or constant, with line numbers. Accepts "name", "Type.method" or "Type::method"; give path to disambiguate. Lists candidates when the name is ambiguous.',
  ctx_read:
    'Read lines of a file with line numbers: give start/end. Asking for a whole file that exceeds budget_tokens returns its outline instead. Paths are relative to the project root; nothing outside it is readable.',
  ctx_run:
    'Run an allowlisted command (tests, builds, type checks, read-only git) without a shell and return distilled output: errors and failures with their context, a summary for known formats, repeated lines folded, head and tail. The full output is kept under a handle for ctx_expand. Commands not on the allowlist are refused.',
  ctx_expand: 'Fetch part of a stored ctx_run output by handle: lines matching a regex (grep, optional context), a line range (start/end), or the tail.',
  ctx_stats: 'Estimated tokens returned versus a naive baseline (whole files, raw output), per tool, for this session and all sessions of this project.'
};

const READ_ONLY: ReadonlySet<ToolName> = new Set<ToolName>(['ctx_search', 'ctx_outline', 'ctx_symbol', 'ctx_read', 'ctx_expand', 'ctx_stats']);

function inputSchemaOf(tool: ToolName): Tool['inputSchema'] {
  const json = z.toJSONSchema(schemas[tool], { io: 'input' }) as Record<string, unknown>;
  delete json.$schema;
  return json as Tool['inputSchema'];
}

export const TOOLS: Tool[] = (Object.keys(schemas) as ToolName[]).map((name) => ({
  name,
  description: DESCRIPTIONS[name],
  inputSchema: inputSchemaOf(name),
  annotations: READ_ONLY.has(name) ? { readOnlyHint: true, openWorldHint: false } : { readOnlyHint: false, destructiveHint: false, openWorldHint: false }
}));

const failure = (message: string): CallToolResult => ({ content: [{ type: 'text', text: message }], isError: true });

export function createServer(engine: Engine): Server {
  const server = new Server({ name: NAME, version: VERSION }, { capabilities: { tools: {} }, instructions: INSTRUCTIONS });

  server.setRequestHandler('tools/list', () => ({ tools: TOOLS }));

  server.setRequestHandler('tools/call', async (request, ctx) => {
    const { name } = request.params;
    try {
      const result = await engine.call(name, request.params.arguments ?? {}, ctx.mcpReq.signal);
      const payload: CallToolResult = { content: [{ type: 'text', text: result.text }], ...(result.isError === true && { isError: true }) };
      return server.projectCallToolResult(payload, undefined);
    } catch (error) {
      return failure(`${name} failed: ${messageOf(error)}`);
    }
  });

  return server;
}
