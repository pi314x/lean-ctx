# How savings are accounted

Every `ctx_*` call (except `ctx_stats`) records two numbers in the project's index database (`.lean-context/index.db`, table `stats`):

- **returned**: the estimated tokens of the text the tool actually returned.
- **baseline**: the estimated tokens an agent *without* lean-context would plausibly have paid for the same information, using the built-in tools of a typical coding agent (Read, Grep, Bash).

`ctx_stats` shows both per tool, for the current session and for all sessions of the project. These are **estimates, not billing**: see "Token counting" below.

## Baseline per tool

The rule is to be conservative: when in doubt, the baseline is the cheaper plausible alternative, and no baseline is ever larger than what the alternative tool would really have returned.

| Tool | Baseline | Why this, and the caps |
|---|---|---|
| `ctx_search` | The whole files of the top-ranked hits that were shown, at most **3 files**, each capped at the first 2,000 lines. Never less than what was returned. | Without a ranked search an agent greps and then reads the matching files. The grep output itself is *not* counted (it would only add to the baseline). 2,000 lines is the default limit of Claude Code's Read tool. |
| `ctx_outline` | The whole file (2,000-line cap). | The alternative to an outline is reading the file. |
| `ctx_symbol` (one match) | The whole file the symbol is in (2,000-line cap), never less than returned. | To see one function an agent reads the file. A small file gives a small or no saving, and that is what is recorded. |
| `ctx_symbol` (ambiguous / not found) | Same as returned (no saving). | A grep for the name would cost about the same. |
| `ctx_read`, whole file that fits the budget | The whole file. | Same as Read; the returned text carries line numbers, so this is usually a small *negative* saving. |
| `ctx_read`, whole file over the budget (outline returned) | The whole file (2,000-line cap). | The agent asked for the file and got its outline. |
| `ctx_read`, a line range | Same as returned (no saving). | Read with offset/limit costs the same. A range cut to the budget is also recorded without saving: lines that were not sent are not "saved". |
| `ctx_read` / `ctx_symbol`, identical repeat in a session | What would have been returned again. | The short "unchanged" note replaces a second copy. |
| `ctx_run` | The raw output with ANSI escapes removed, capped at the first **30,000 characters**. | Claude Code's Bash tool truncates output at 30,000 characters by default (`BASH_MAX_OUTPUT_LENGTH`). The cap means a 300k-token log counts as at most ~10k tokens of baseline. |
| `ctx_expand` | **0**. | The raw output was already counted at `ctx_run` time; every token fetched later is pure cost of the lean path and lowers the net saving. |
| `ctx_stats` | Not recorded. | |

What is deliberately *not* counted in favour of lean-context: the grep calls a baseline agent makes before reading, re-reads after context compaction, re-running a command because its output was truncated, and the follow-up reads after a wrong file. The benchmark (`docs/benchmark.md`) models some of these explicitly and reports them separately.

## Token counting

All numbers come from a `TokenCounter` (`src/tokens.ts`). The default, `heuristic-v1`, is a segment-based approximation of a BPE tokenizer on code: word pieces (camelCase split) cost ceil(length/6), digit runs ceil(length/3), runs of punctuation ceil(length/2), newlines 1, a single space 0. On this repository it yields 2.7 to 3.5 characters per token, which is likely *more* tokens than Claude's tokenizer produces for the same text. It has **not** been calibrated against the real tokenizer (no API key was available while building this). Because baseline and returned text go through the same counter, the saving *ratio* is much less sensitive to the counter than the absolute token numbers are.

The counter's name is stored with the index; changing the counter rebuilds the index, so stored numbers never mix methods. The counter is an interface: a calibrated or exact counter can be plugged in without touching the tools.
