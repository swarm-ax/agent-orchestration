# orch MCP server

`node engine/src/mcp/entry.ts` serves four coarse tools over stdio (newline-delimited JSON-RPC 2.0). It speaks the 2025-11-25 and 2025-06-18 protocols through `initialize`, and 2026-07-28 through `server/discover` with the per-request `_meta` envelope.

| Tool          | Operations                                                                                                   |
| ------------- | ------------------------------------------------------------------------------------------------------------ |
| `orch_query`  | `board`, `plan_check`, `backlog`, `history`, `check`, `policy`, `probe`, `tick`, `retro_check`, `land_check` |
| `orch_step`   | `select`, `escalate`                                                                                         |
| `orch_mutate` | `item`, `log`, `review_round`, `exhaust`, `handback` (`idempotency_key` required)                            |
| `orch_batch`  | up to 16 operations in order; stops at the first hold (status 2 or higher) unless `continue_on_hold` is true |

Each operation takes its hot-path parameters inline. Pass any other flag as `extra`, an array of CLI tokens appended after the inline ones. `tools/list` is about 1k tokens.

Calls run `bridge.py` in an isolated Python child, so results match the CLI. Replies carry `structuredContent` (`op`, `status`, `output` or `stdout`, `stderr`) and one short text line. A hold (status 2 or higher) is a result; status 1 and dispatcher errors set `isError`.

## Settings

| Variable                 | Default | Allowed         | Effect                                                                                                    |
| ------------------------ | ------- | --------------- | --------------------------------------------------------------------------------------------------------- |
| `AO_MCP`                 | enabled | `0` disables    | The server stays up, lists no tools and answers every call with the CLI route.                            |
| `AO_MCP_BYTE_BUDGET`     | `16384` | 1024 to 1048576 | UTF-8 byte cap for each returned `stdout` and `stderr`; `truncated` and `omitted_bytes` report the rest.  |
| `AO_MCP_CALL_TIMEOUT_MS` | `55000` | 1000 to 600000  | A call past this limit is stopped and tells the agent to check history before retrying with the same key. |

An invalid value stops startup with an `action:` line.

A call past the timeout is answered at the deadline and its Python child is killed. Processes that child started (`git`, `gh`) are not tracked and finish on their own, so a timed-out write may still complete: check history before retrying with the same key.

## Adding an operation

Add one row to `rows` in `ops.ts`: `tool command rpc positional flags required fixed`. A flag is `param` (sent as `--param=value`, underscores become hyphens) or `param:--flag`. Columns that do not apply are `-`. `query` rows must be on the dispatcher's read-only list; everything else uses `mutate`.
