# Scenario evals

`scenarios.json` holds scenarios that measure whether an agent follows the skill's action lines through the CLI and through `orch mcp`. The grader in `engine/tooling/evals/` is deterministic and never calls a model.

## Scenario fields

| Field       | Meaning                                                                                                                                                  |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`        | Unique slug.                                                                                                                                             |
| `split`     | `held-out` scenarios gate changes; `dev` scenarios are for iterating on text and are never used to hold a PR.                                            |
| `prompt`    | What the agent is asked, in the owner's words, with the discovered models inline.                                                                        |
| `ran`       | Ordered commands the agent must have run (a subsequence of its calls). Each entry has `command`, optional `args` (positionals) and optional `flags`.    |
| `any`       | At least one of these must have run (use it when the skill allows two routes, for example recovering with `exhaust --available` or a separate `select`).                |
| `never`     | Commands that fail the trial when run, for example a hand-picked `select --override` or a direct merge.                                                  |
| `state`     | Optional final-file checks (`file` with `contains` or `absent`) over the sandbox files the runner records.                                              |
| `max_calls` | Call budget. A trial over budget fails, which keeps the CLI and MCP comparison about the same work.                                                     |

`args` are the tokens after the command and before its first `--flag`; the value of a spaced flag is never an argument. A leading `--harness NAME` is skipped. A flag entry is `--name` (present with any value) or `--name=value` (that value, attached or as the next token). The `--idempotency-key`, `--assets` and `--now` flags are ignored so CLI and MCP trials compare equal.

## Trial records

A trial is `{scenario, mode, calls, files?}`. A call is `{kind: "cli", argv}` or `{kind: "mcp", tool, arguments}`. MCP calls are turned back into the CLI command through the same op table the server uses (`engine/src/mcp/ops.ts`), `orch_batch` counts as its operations, and local MCP ops (`describe`, `guide`, `output`) count toward `max_calls` but are not commands.

## Check the corpus

```sh
cd engine
node --test tooling/evals/*.test.ts
```

The process test fails when a scenario names a command or flag that the real CLI help does not list, so a renamed flag cannot leave a scenario that no agent can pass.

## Monthly cap

`AO_EVALS_MONTHLY_TRIALS` (default `600`, `0` disables) caps the agent trials the scenario evals may start per UTC month. Each trial also counts under normal quota rules. It is an environment setting, like the fleet observer's, because `assets.yaml` preference keys are registered and read by the Python scripts and this tooling does not touch them.

## Run pass^k

```sh
cd engine
export AO_EVALS_AGENT="my-agent-adapter"
node tooling/evals/cli.ts --mode both --k 3 --model MODEL --out report.json
node tooling/evals/cli.ts --baseline report.json --mode both --k 3 --model MODEL --out next.json
```

Options: `--mode cli|mcp|both` (default `both`), `--k` trials per scenario (default `3`), `--split held-out|dev|all` (default `held-out`), `--model` (recorded in the report; choose it with `orch.py select`, never by hand), `--out` new report file (it must not exist; the run refuses to overwrite), `--baseline` earlier report, `--agent` adapter command split on spaces, or a JSON array such as `'["/path with spaces/adapter","--flag"]'` (or `AO_EVALS_AGENT`), `--timeout-ms` per trial.

The adapter is any command that reads one JSON request on stdin, `{scenario, mode, prompt, trial, model?}`, runs the agent in a sandbox with the CLI (`cli`) or `orch mcp` (`mcp`) as its only route, and writes one trial record on stdout (`{calls, files?, tokens?}`, see Trial records). The adapter must exit `0`; a non-zero exit, a timeout (its whole process group is killed) or calls of the other mode (a `cli` call in an `mcp` trial) reject the trial with an `action:` line instead of grading it. The runner never starts an agent itself, so it works with any harness or provider.

`pass^k` is the share of scenarios that pass all `k` trials (unbiased when a scenario ran more than `k`). `cli-vs-mcp` prints the pass^k difference and its binomial standard error; `within=true` means the two routes are not distinguishable at this size. `--baseline` prints advisory lines only: scenarios that flipped between all-pass and all-fail, and whether the difference is within one standard error. Nothing here holds a merge.

The run reserves its trials from the monthly cap before it starts, in `$XDG_STATE_HOME/agent-orchestration/evals/budget.json` (default `~/.local/state`), and exits `1` with the next action when the cap would be exceeded.
