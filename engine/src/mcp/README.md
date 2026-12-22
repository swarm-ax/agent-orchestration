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

### Invalidation streams (`subscriptions/listen`)

A `POST /mcp` with `Mcp-Method: subscriptions/listen` passes the same auth and header checks, then gets a `text/event-stream` reply instead of JSON. Over HTTP, `server/discover` advertises `resources.subscribe: true`; stdio does not serve listen.

- Request: list the URIs in `params.notifications.resourceSubscriptions`, at most 64: `orch://plans/{repo}/{slug}`, `orch://fleet/exceptions`, `orch://leases/{repo}`, `orch://gates/{repo}/{ref}`. Each variable is one percent-encoded path segment of unreserved characters and `%XX` escapes, so repo `o/r` is written `o%2Fr`. Decoded, no variable may hold NUL; `{repo}` and `{ref}` may hold `/` (`OWNER/REPO`, `refs/heads/main`) but no empty, `.` or `..` piece between slashes, and `{slug}` is one name without `/` that is not `.` or `..`. Any other URI, a `resourceSubscriptions` that is not an array of strings, or more than 64 of them, answers `400` with code `-32602`, and no stream opens.
- Stream: the first event is `notifications/subscriptions/acknowledged`, naming the honored filter (resource URIs only; list-change kinds are left out). Then each committed write sends `notifications/resources/updated` with `uri` and `_meta["orch/seq"]` (the event bus `seq`) for every URI on the write's repo or every URI when the write names no repo. `orch://fleet/exceptions` follows every write, and a gate URI matches on repo alone. A notification tells the client to re-read: it never carries the resource body. Re-read an invalidated URI with `resources/read` (see [Reading listen URIs](#reading-listen-uris-resourcesread)) or the matching `orch_query` operation. Expect some extra invalidations.
- Coalescing: a stream holds at most one pending invalidation per URI (the latest `seq`). A burst, or a reader that stops draining the socket, sends one notification per URI once the socket drains; the stream never queues.
- Reconnect: there is no session, `Last-Event-ID` or replay. After any reconnect, re-read each URI once with `orch_query`; `seq` lets the client skip URIs that are already current. Invalidations normally arrive within 100 ms of the commit.
- End: the client closes the stream to cancel. The server ends it with the `subscriptions/listen` result (`resultType: "complete"`) when the daemon stops or after `AO_MCP_LISTEN_IDLE_SECONDS` without a notification, then closes the socket if the reader has not taken those final bytes within 5 s. An SSE comment line every 15 s keeps the connection open and does not count as activity.

| Variable                     | Default | Allowed    | Effect                                                                                                            |
| ---------------------------- | ------- | ---------- | ----------------------------------------------------------------------------------------------------------------- |
| `AO_MCP_LISTEN_IDLE_SECONDS` | `14400` | 1 to 86400 | A stream with no notification for this long ends gracefully; the client reconnects and re-reads.                  |
| `AO_MCP_MAX_LISTENERS`       | `1024`  | 1 to 65536 | Open listen streams per daemon. A new listen past the cap answers `429` with code `-32000` and an `action:` line. |

An invalid value fails only listen requests, answering `500` with code `-32603` and an `action:` line naming the variable. Listen streams take no `AO_EVENT_MAX_WAITERS` slot. `AO_MCP_TRANSPORT=stdio` refuses listen with the same `404` as every other MCP request.

### Reading listen URIs (`resources/read`)

`resources/read` of a listen URI returns one `application/json` content whose `text` is the `structuredContent` of the matching `orch_query` call, byte for byte the same JSON. The read runs through the same path as that call: `AO_MCP=0` answers the disabled result, the daemon or bridge dispatches it, and `AO_MCP_BYTE_BUDGET` caps its output. This works over stdio and HTTP. `resources/list` lists `orch://fleet/exceptions` beside the guides, and `resources/templates/list` lists the three templates.

| URI                          | `orch_query` call                                        | Notes                                                                                                                       |
| ---------------------------- | -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `orch://fleet/exceptions`    | `op=board exceptions=true`                               | The board JSON page with only the plans that have exceptions.                                                               |
| `orch://plans/{repo}/{slug}` | `op=plan_check plan=<plans>/<slug>.md`                   | `<plans>` is `plans/` next to `assets.yaml`, the board's default. Plans are user-level: `{repo}` scopes invalidations only. |
| `orch://gates/{repo}/{ref}`  | `op=history ref=<ref> extra=["--gates","--repo=<repo>"]` | Gate holds, resolutions and waits for that ref. `history --gates` takes a repository name or alias, not `OWNER/REPO`.       |
| `orch://leases/{repo}`       | none                                                     | Listen-only: no read-only operation serves path leases until W3-03. The read answers `-32602` naming it.                    |

Listen and read share one parser, so they accept the same URIs. Any other `orch://` URI except a guide, and the leases URI, answer `-32602` with an `action:` line over both stdio protocols and HTTP; a missing guide keeps its `-32002` (legacy) answer. A URI outside `orch://` is read as a guide. The plan is read through `plan-check` exactly as `orch_query op=plan_check` reads a path, so a symlink in `plans/` is followed.

### Load profile

`load.process.test.ts` starts a real daemon, warms the route with three bursts of 300 calls, opens 1,000 listen streams and then measures five rounds of 300 `tools/call` requests (`orch_query op=guide`, answered in TypeScript). It asserts that all 1,000 streams stay open and each receives the invalidation of one real ledger write (sent before the first and after the last round, outside the timing), the best round's p95 and the daemon's `RssAnon` increase over the warmed-up baseline; the thresholds are constants at the top of the file. Measured on a 32-core Linux host with Node 26.15 (load 6 to 13):

| Measure                                                 | Result                   | Asserted     |
| ------------------------------------------------------- | ------------------------ | ------------ |
| Call latency, 8 in flight, 1,000 listeners open         | p50 0.42 ms, p95 0.83 ms | p95 ≤ 2 ms   |
| Call latency, 300 simultaneous (burst)                  | p50 11.5 ms, p95 21.3 ms | printed only |
| `RssAnon` warmed up, before listeners                   | 56 to 58 MB              | printed only |
| `RssAnon` with 1,000 listeners after the measured calls | 100 to 102 MB            | printed only |
| `RssAnon` increase                                      | 44 MB                    | ≤ 64 MB      |

- The burst row is a per-call latency percentile under 300 simultaneous calls. One event loop serves them in turn at about 100 µs each, so most of that latency is time spent queued behind the other calls; the per-call bound is asserted with a window of 8 in flight.
- The p95 bound is 2 ms locally and 20 ms when `CI` is set: one 4-CPU run beside the MCP suite measured a best-of-5 p95 of 3.88 ms while the others stayed at 1.7 to 1.9 ms, and merge-queue runs on a busier host measured 10.7 and 11.4 ms with every round's p50 about 3x higher. The `RssAnon` increase stayed at or under 46 MiB in every run, so it keeps 64 MB everywhere.
- The test needs an open-file soft limit of at least 2,500 (1,000 streams plus a 300-call burst on each side). Below that it prints the `ulimit -Sn 4096` action and does not run.
- #624's absolute "≤ 64 MB `RssAnon`" cannot be met by a Node daemon: Node, type stripping, the daemon's modules and JIT already take about 56 MB before any listener. The listeners add about 10 KB of live heap each, almost all of it Node's own HTTP objects (socket, parser, request and response); the rest of the increase is V8 young-generation headroom. The absolute figure belongs to the native build (W3-02). On macOS the test prints that the `RssAnon` assertion did not run (`/proc` is Linux-only) and still asserts latency.

### Harness registration (`orch mcp --install`)

`orch mcp --install --transport http --harness <claude|codex> [--dry-run] [--url <url>] [--name <id>]` registers the daemon's HTTP route in the harness's user-level config. It writes the loopback URL and a way to fetch the bearer, never the bearer itself:

| Harness  | Config file                                              | Entry                                                                                                     |
| -------- | -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `claude` | `$CLAUDE_CONFIG_DIR/.claude.json`, else `~/.claude.json` | `mcpServers.<name>`: `type: "http"`, `url`, and `headersHelper` running `orch mcp --token-helper headers` |
| `codex`  | `$CODEX_HOME/config.toml`, else `~/.codex/config.toml`   | `[mcp_servers.<name>]`: `url` and `bearer_token_env_var = "AO_MCP_BEARER"`                                |

- URL: `--url` (only `http://127.0.0.1:<port>/mcp` or `http://localhost:<port>/mcp`), else the running daemon's `http_url`. Start the daemon with a fixed `--http-port`, because the registered URL must stay valid across restarts.
- Token: `orch mcp --token-helper headers` prints `{"Authorization":"Bearer <token>"}` and `--token-helper token` prints the bearer, both read from the daemon's runtime file, which must be a regular file owned by the user with mode `0600`. The bearer rotates on every daemon start: Claude Code runs the helper on each connection, while for Codex the installer prints an `action:` line to export `AO_MCP_BEARER` from the helper in the shell that starts Codex, again after each daemon restart.
- Repository guard: the target is refused when it, or the path its symlinks resolve to, has a `.git` entry in an ancestor directory, or when `git` from that directory reports it tracked or inside a work tree (this sees `GIT_DIR` and `GIT_WORK_TREE`). A repository git cannot find from there, such as a bare dotfiles repository used only through a shell alias, is not detected.
- `--dry-run` prints the entry it would write (never the rest of the file, which can hold other servers' bearers) and `would change: <path>` and writes nothing. A write keeps the file's mode (a new file gets `0600`) and replaces it atomically; a re-run with the same URL reports `unchanged`; two installs racing on the same config file can lose one entry (run them one after the other). Other entries and tables are kept. An entry of the same name that is a stdio `command`, an inline `mcp_servers` table in TOML, a TOML file with CRLF line endings or a multi-line string anywhere in it, or invalid JSON is refused with an `action:` line; pass `--name` (default `agent-orchestration`) to register beside it.
- A refusal exits `1`, a usage error `2`. `AO_MCP_TRANSPORT=stdio` refuses the install. Stdio registration is unchanged: `--install` takes `--transport http` only, and `orch mcp` with no flags serves stdio as before.

## Adding an operation

Add one row to `rows` in `ops.ts`: `tool command rpc positional flags required fixed`. A flag is `param` (sent as `--param=value`, underscores become hyphens) or `param:--flag`. Columns that do not apply are `-`. `query` rows must be on the dispatcher's read-only list; everything else uses `mutate`.
