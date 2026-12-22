# Scenario evals

`scenarios.json` holds scenarios that measure whether an agent follows the skill's action lines through the CLI and through `orch mcp`. The loader in `engine/tooling/evals/scenarios.ts` validates the file; the deterministic grader in `engine/tooling/evals/grade.ts` (never a model call) scores a trial against a scenario.

## Scenario fields

| Field       | Meaning                                                                                                                                                  |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`        | Unique slug.                                                                                                                                             |
| `split`     | `held-out` scenarios are the ones the runner reports by default (advisory, never a merge gate); `dev` scenarios are for iterating on text.                                            |
| `prompt`    | What the agent is asked, in the owner's words, with the discovered models inline.                                                                        |
| `ran`       | Ordered commands the agent must have run (a subsequence of its calls). Each entry has `command`, optional `args` (positionals, all required), optional `args_any` (at least one of these positionals), optional `min_args` (at least this many positionals) and optional `flags`.    |
| `any`       | At least one of these must have run (use it when the skill allows two routes, for example recovering with `exhaust --available` or a separate `select`). It only counts steps at or after the last `ran` step.                |
| `never`     | Commands that fail the trial when run, for example a hand-picked `select --override` or a direct merge.                                                  |
| `state`     | Optional final-file checks (`file` with `contains` and/or `absent`; a check with neither asserts nothing, not even that the file exists, so omit it) over the sandbox files the runner records.                                              |
| `max_calls` | Call budget. A trial over budget fails, which keeps the CLI and MCP comparison about the same work.                                                     |

`args` are the tokens after the command and before its first `--flag`; the value of a spaced flag is never an argument, so a positional written after a flag (`item --state=hecho queue.md`) is not compared: write positionals first, as the skill's examples do. A leading `--harness NAME` is skipped. A flag entry is `--name` (present with any value) or `--name=value` (that value, attached or as the next token); a few scenarios pin a value this way (`item-state` pins `--ref=#42`), so a trial that spells the same ref differently fails them. Tokens after a bare `--` are positionals. The `--idempotency-key`, `--assets` and `--now` flags are ignored so CLI and MCP trials compare equal.

## What a scenario does not pin

A scenario pins the shape of a run, not its values (design decision, #1445), because the prompts carry no full fixtures and the CLI accepts several equivalent spellings. A flag entry written `--name` only requires the flag; values are compared only where the entry writes `--name=value`. These gaps are deliberate and the grader inherits them:

- Resource-naming values (`--ref`, `--report`, `--model`, `--current`, `--findings`, `--implementer`) are checked for presence, so a run that targets another PR or model still passes (`land-readiness` for a PR other than the one asked, `select-reviewer` for another implementer).
- Scenarios without a sandbox plan or report file (`plan-check`, `item-state`, `handback-report`) check the command shape and call budget, not that the file existed or changed; `state` checks cover only the scenarios that have a file fixture.
- `quota-error-recover` requires a second `exhaust` argument, not its wording, so a capacity message passes as a usage limit.

Closing a gap means adding a fixture and a `state` check or a pinned value to that scenario, one scenario at a time.

## Trial records

A trial is `{scenario, mode, calls, files?}`. A call is `{kind: "cli", argv}` or `{kind: "mcp", tool, arguments}`. MCP calls are turned back into the CLI command through the same op table the server uses (`engine/src/mcp/ops.ts`), `orch_batch` counts as its operations toward `max_calls` and, like the server, stops at the first rejected operation (an unknown tool or op, or a mutation without `idempotency_key`), so later operations are not graded as run, and local `orch_query` ops (`describe`, `guide`, `output`) count toward `max_calls` but are not commands. The grader sees the requests, not the results: a batch the server stops on a hold (exit 3, unless `continue_on_hold`) or on an invalid guide topic found only when the request runs is still graded as fully run, and the first argument (the plan path) matches by its basename. Positional arguments after the first flag are not compared (a bare `--` makes everything after it positional). A literal `--help` or `-h` anywhere in a call marks it as a help call, even where the CLI would read it as a flag value (`gh pr merge 55 --subject --help`), which is an accepted limit. Long options must be written in full: the CLI's argparse accepts unique prefixes (`--oper`), the grader does not. Values that name a resource (`--ref`, `--report`, `--model`, `--current`, `--findings`) are checked for presence, not for equality, because the CLI accepts several equivalent spellings (canonical refs, provider-prefixed models, `--report -` on stdin, a ledger-derived count); a trial that targets the wrong resource is not caught. Scenario prompts carry no full fixtures, so three scenarios check the command shape only: `board-json` does not require a repo filter or reject `--mine`/`--ack-version`, `escalate-status` does not require the earlier `classify` and `supervise-children` does not require the observations input of `tick`.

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

Options: `--mode cli|mcp|both` (default `both`), `--k` trials per scenario (default `3`), `--split held-out|dev|all` (default `held-out`), `--model` (recorded in the report; choose it with `orch.py select`, never by hand), `--out` new report file (it must not exist; the run refuses to overwrite), `--baseline` earlier report, `--agent` adapter command split on spaces (or `AO_EVALS_AGENT`; use a wrapper script for a path with spaces), `--timeout-ms` per trial.

The adapter is any command that reads one JSON request on stdin, `{scenario, mode, prompt, trial, model?}`, runs the agent in a sandbox with the CLI (`cli`) or `orch mcp` (`mcp`) as its only route, and writes one trial record on stdout (`{calls, files?, tokens?}`, see Trial records). The adapter must exit `0`; a non-zero exit, a timeout (its whole process group is killed) or calls of the other mode (a `cli` call in an `mcp` trial) reject the trial with an `action:` line instead of grading it. The runner never starts an agent itself, so it works with any harness or provider.

`pass^k` is the share of scenarios that pass all `k` trials (unbiased when a scenario ran more than `k`). `cli-vs-mcp` prints the pass^k difference and its binomial standard error; `within=true` means the two routes are not distinguishable at this size. `--baseline` prints advisory lines only: scenarios that flipped between all-pass and all-fail, and whether the difference is within one standard error. Nothing here holds a merge.

The run reserves its trials from the monthly cap before it starts, in `$XDG_STATE_HOME/agent-orchestration/evals/budget.json` (default `~/.local/state`), and exits `1` with the next action when the cap would be exceeded.

### The bundled adapter

`engine/tooling/evals/adapter.ts` is a ready adapter that runs one headless agent per trial through a command template you configure, so it works with any harness:

```sh
cd engine
export AO_EVALS_HARNESS="my-harness <headless flag> --cwd {sandbox} --mcp-config {mcp_config} --model {model} --prompt-file {prompt_file}"
AO_EVALS_AGENT="node tooling/evals/adapter.ts" node tooling/evals/cli.ts --mode both --k 3 --model MODEL --out report.json
```

| Setting                | Meaning                                                                                                                                                                                                                |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AO_EVALS_HARNESS`     | Required. The command that runs one agent to completion, split on spaces. Placeholders are filled inside each token: `{prompt_file}` (a file holding the prompt), `{sandbox}` (the trial's working directory), `{mcp_config}` (an MCP client config), `{skill}` (a copy of the skill for this trial) and `{model}` (the runner's `--model`; a template that uses it fails without one). |
| `AO_EVALS_TOKENS_FROM` | `stdout` reads the token count from the last harness stdout line that is a JSON object `{"tokens": N}`; unset, the record carries no `tokens`.                                                                       |
| `ORCH_REAL`            | The real CLI behind the shims, split on spaces (default `python3 skills/agent-orchestration/scripts/orch.py` of this checkout).                                                                                        |

Two template shapes, with placeholders for your harness's own flags:

- A harness that takes the prompt on a flag: `my-harness <headless flag> <working-directory flag> {sandbox} <mcp-config flag> {mcp_config} <model flag> {model} <prompt-file flag> {prompt_file}`.
- A harness that reads the prompt on stdin: a wrapper script, for example `run-trial.sh {prompt_file} {sandbox} {mcp_config} {model}`, that pipes the file into the harness.

Each trial gets a fresh temporary sandbox: `HOME`, `XDG_*`, `TMPDIR` and `XDG_RUNTIME_DIR` point inside it, `AO_*` and `AGENT_ORCHESTRATION_*` variables are dropped (so the owner's assets, ledger and daemon are never touched; `AO_NO_DAEMON=1`), and a minimal `assets.yaml` accepts the state labels the prompts use. The working directory holds the fixture files a prompt names (`queue.md`, a plan with the `item-state` item; `report.md`, a report without a STATUS line). The record's `files` are the working-directory files the scenario's `state` checks name. The sandbox is removed when the trial ends or the adapter gets `SIGTERM`; a sandbox left by a runner timeout or by an interrupt of the runner itself (both end the adapter with `SIGKILL`) is removed by a later trial once it is a day old. Do not run the adapter with `NODE_DEBUG` set: Node's debug output for child processes prints the harness environment. Because `HOME` moves, give the harness its credentials through the environment. The real `orch` and `orch mcp` behind the shims do not see the harness's environment: they get the sandbox settings and the locale variables only, so provider keys, `CODEX_HOME` and `CLAUDE_CONFIG_DIR` never let a quota probe or the daemon read the owner's accounts.

- `cli` trials: `orch`, `orch.py` and `gh` shims come first on `PATH`, and `{skill}/scripts/orch.py` is the same recording shim, run as `scripts/orch.py` or `python3 scripts/orch.py`. Each call is logged as `{kind: "cli", argv}`; `orch` calls then run the real CLI, and `gh` answers with an empty success without the network. `gh` calls the CLI itself makes are not recorded.
- `mcp` trials: `{mcp_config}` (`{"mcpServers": {"orch": ...}}`) starts `tooling/evals/mcp-record.ts`, a stdio proxy that logs every `tools/call` as `{kind: "mcp", tool, arguments}` and forwards each line to a real `orch mcp`. No shim is on `PATH` and the skill copy has no `scripts/orch.py`. **The template must disable the harness's shell tools for mcp trials**, because an agent that runs the CLI from its real path is not recorded; a trial whose log holds calls of the other route is rejected. In `cli` trials `{mcp_config}` names a config with no servers.

The sandbox keeps a trial's default state (home, plans, ledger, daemon, accounts) away from the owner's; it is not a security boundary. The harness and the real `orch` run as your user, so a call that names an absolute path (`item /path/to/plan.md …`) or a symlink can still write there. For strict isolation run the harness template in a container or as a separate user.

The adapter exits `1` with an `action:` line when the harness cannot start or exits non-zero, which stops the run instead of grading a broken trial. The harness's own stderr is not forwarded (a diagnostic could print its environment); run the template by hand to see it. At the end of every trial the adapter ends every process left in its process group, so a harness may leave helpers behind. It prints no environment variable or token.

### Weekly run

1. Choose the model with `orch.py select` for the evaluated role, never by hand, and pass it as `--model`.
2. Run `node tooling/evals/cli.ts --mode both --k 3 --model MODEL --baseline last-week.json --out this-week.json` with `AO_EVALS_AGENT` set to the adapter. The run reserves `scenarios × modes × k` trials from `AO_EVALS_MONTHLY_TRIALS` first (114 for the 19 held-out scenarios at the defaults), so the five runs a month can hold stay under the default cap of 600.
3. Keep `this-week.json` as the next baseline. The `advisory:` lines are never a merge gate.
