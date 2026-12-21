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

## Describe, guides and large output

- `orch_query op=describe name=<op or CLI command>` returns the typed schema (usage, positionals, options with metavar and choices) parsed from the command's `--help`, so every flag stays reachable through `extra`.
- Judgment guides are the `references/*.md` files, except the changelogs. Read them as `orch://guides/{topic}` resources or with `orch_query op=guide topic=<topic>`; both return the same bytes. Add `name=<section>` to get one rule card instead of the whole file.
- A `stdout` or `stderr` past `AO_MCP_BYTE_BUDGET` is cut at a character boundary, and the result carries `truncated`, `omitted_bytes` and `stdout_sha256` or `stderr_sha256`. The full stream is stored under `AO_MCP_OUTPUT_DIR` (directory mode 0700, file mode 0600, named by its SHA-256). `orch_query op=output sha256=<hash>` reads it back verified, in pages (`offset`, answer `next_offset`), or as `view=errors` or `view=summary`.

## Settings

| Variable                 | Default                                                                                                | Allowed          | Effect                                                                                                                                      |
| ------------------------ | ------------------------------------------------------------------------------------------------------ | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `AO_MCP`                 | enabled                                                                                                | `0` disables     | The server stays up, lists no tools and answers every call with the CLI route.                                                              |
| `AO_MCP_BYTE_BUDGET`     | `16384`                                                                                                | 1024 to 1048576  | UTF-8 byte cap for each returned `stdout` and `stderr`; `truncated` and `omitted_bytes` report the rest.                                    |
| `AO_MCP_OUTPUT_DIR`      | `$XDG_STATE_HOME/agent-orchestration/mcp-output`, else `~/.local/state/agent-orchestration/mcp-output` | an absolute path | Where full streams past the byte budget are stored. Files are content-addressed and never rewritten; delete the directory to reclaim space. |
| `AO_MCP_CALL_TIMEOUT_MS` | `55000`                                                                                                | 1000 to 600000   | A call past this limit is stopped and tells the agent to check history before retrying with the same key.                                   |

An invalid value stops startup with an `action:` line.

A call past the timeout is answered at the deadline and its Python child is killed. Processes that child started (`git`, `gh`) are not tracked and finish on their own, so a timed-out write may still complete: check history before retrying with the same key.

## Daemon fast path, updates and conformance

Run it with `orch mcp` (`node engine/src/cli.ts mcp`). When `preferences.daemon.mode` is `on` or `auto` and `AO_NO_DAEMON` is not `1`, queries and mutations that carry an idempotency key go to the running `orchd` and fall back to the Python bridge when it is absent, silent or answers badly. Unkeyed mutations never use the daemon, because a lost reply could follow a committed write. Measured on one host against a warm daemon: a `history` query took 4.4 ms through the daemon and 64 ms through the bridge; the socket round trip alone is 0.4 ms.

The server compares the installed `SKILL.md` version with the one it started with on every request. After an update it hands each later request to a fresh `orch mcp` child of the new install (`VERSION_SKEW`), so a long session never mixes the old tool table with the new Python. A client that opened with `initialize` also receives one `notifications/tools/list_changed` and re-lists. A fresh child that hangs or dies answers the request with an `action:` error at the deadline.

`conformance.process.test.ts` drives the server with the 2025-11-25 `@modelcontextprotocol/sdk` client and the 2026-07-28 `@modelcontextprotocol/client` (both `auto` and pinned negotiation) over real stdio. The SDK validates every `structuredContent` against the advertised `outputSchema`.

## Streamable HTTP (2026-07-28)

The daemon serves the same four tools over stateless `POST /mcp` on its loopback port. A request is MCP when it carries an `Mcp-Method` header; every other request keeps the daemon's own JSON-RPC route. There is no session, `initialize` or `GET` stream: each request stands alone, and the handler is the same `createHandler` the stdio server uses, so `tools/list`, `tools/call` and `resources/read` match stdio and the CLI.

- Auth: `Authorization: Bearer <token>` from the daemon's `0600` runtime file (`http_url`, `token`). A missing or wrong bearer answers `401`; a `Host` or `Origin` that is not the loopback listener answers `403`.
- Header checks: `Mcp-Method` must equal the body method, `Mcp-Name` must equal `params.name` (`tools/call`) or `params.uri` (`resources/read`), and `MCP-Protocol-Version`, when sent, must equal the request's protocol version. A mismatch answers `400` with JSON-RPC code `-32020` and is never dispatched.
- Status: notifications answer `202`; parse and invalid-request errors `400`; an unknown method `404`; tool results stay `200`.
- Kill switch: `AO_MCP_TRANSPORT=stdio` answers `404` with an `action:` line and keeps stdio as the only transport. `AO_MCP`, `AO_MCP_BYTE_BUDGET` and `AO_MCP_OUTPUT_DIR` apply as for stdio.

`http.process.test.ts` drives a real daemon with the 2026-07-28 `@modelcontextprotocol/client` Streamable HTTP transport.

## Adding an operation

Add one row to `rows` in `ops.ts`: `tool command rpc positional flags required fixed`. A flag is `param` (sent as `--param=value`, underscores become hyphens) or `param:--flag`. Columns that do not apply are `-`. `query` rows must be on the dispatcher's read-only list; everything else uses `mutate`.
