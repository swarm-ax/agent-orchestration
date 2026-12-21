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

`AO_EVALS_MONTHLY_TRIALS` (default `600`, `0` disables) is the cap the scenario runner will apply to the agent trials it starts (the runner lands in the next PRs; nothing reads the variable yet). It caps the trials the scenario evals may start per UTC month. Each trial also counts under normal quota rules. It is an environment setting, like the fleet observer's, because `assets.yaml` preference keys are registered and read by the Python scripts and this tooling does not touch them.
