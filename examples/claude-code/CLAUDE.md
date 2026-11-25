## Reading code and command output (lean-context)

This project has the lean-context MCP server. Use it to keep context small:

- Find code with `ctx_search` (identifiers or a short description), not grep followed by reading files.
- Before opening a file, look at `ctx_outline`. Get one function or class with `ctx_symbol`, exact lines with `ctx_read` (start/end). Read a whole file only when you are about to edit most of it.
- Run tests, builds, type checks and read-only git through `ctx_run`. It returns failures, errors and a summary; the full output stays under a handle. Use `ctx_expand` (grep, start/end, tail) for more instead of re-running the command.
- Do not re-read what is already in the conversation.
