export const workflowHelp = {
  backlog: `usage: orch.py backlog [options]

options:
  -h, --help       show this help message and exit
  --full           print every detail line and remove the list caps
  --assets ASSETS
  --now NOW
  --repo NAME      (required) repository name or alias
  --repo-dir DIR   repository policy directory
  --plan PLAN      limit candidates to a plan file or slug
  --ledger FILE    use a local decision ledger
  --plans-dir DIR  plan files (default: plans/ next to assets.yaml)

example: python3 scripts/orch.py backlog --repo my-app --plan roadmap
`,
  digest: `usage: orch.py digest [options]

options:
  -h, --help         show this help message and exit
  --full             print every detail line and remove the list caps
  --assets ASSETS
  --now NOW
  --catalog CATALOG
  --from {codex,t3}  (required)
  --input FILE       Codex rollout JSONL
  --state-db FILE    read-only T3 state database
  --run-id ID        terminal T3 run ID

example: python3 scripts/orch.py digest --from codex --input rollout.jsonl
`,
  handback: `usage: orch.py handback [options]

options:
  -h, --help                show this help message and exit
  --full                    print every detail line and remove the list caps
  --assets ASSETS
  --now NOW
  --catalog CATALOG
  --receipt FILE            optional JSON receipt sidecar
  --query {errors,summary}  query the latest archived receipt for this ref
  --report FILE             raw implementer result (text or JSON); use - for stdin
  --ref REF                 (required) reference used for the implementer's selection
  --expect-pr               the brief required a pull request
  --design-block            confirm a design decision blocked the turn
  --run-id ID               worker turn ID if missing from the ledger
  --effective P:M@E         observed rung if missing from the ledger
  --candidates P:M,...      candidate pairs to pass to escalate as --available
  --repo REPO               canonical ledger repository name
  --repo-dir DIR            checkout for repository and ref resolution
  --ledger FILE

example: python3 scripts/orch.py handback --ref task-42 --report report.txt --expect-pr
`,
  history: `usage: orch.py history [options] [--ledger FILE]
  -h, --help                                     show this help message and exit
  --full                                         print every detail line and remove the list caps
  --assets ASSETS
  --now NOW
  --catalog CATALOG
  --calibration                                  estimate implementer quality (add --check for walk-forward metrics)
  --models                                       show model evidence (--all includes empty strata; --json emits JSON)
  --pacing                                       project quota from current probe readings
  --gates                                        show gate holds, resolutions, and median waits
  --compare A,B                                  compare implementer outcomes by model[@effort]
  --since ISO                                    earliest hold or outcome, with UTC offset
  --complexity {trivial,standard,hard,frontier}  filter comparisons or model views to one complexity
  --risk {low,medium,high}                       filter comparisons or model views to one risk
  --repo NAME                                    with --gates: repository name or alias
  --usage                                        summarize the recorded usage metrics and provenance
  --context                                      compare refresh costs and quality for orchestrator turns
  --quality-events, --no-quality-events          include event-weighted quality with --context
  --hide-amounts                                 show coverage without usage amounts
  --plans-dir DIR                                plan ownership for --context
  --ref REF                                      one item label (no paths)
  --last N                                       only the N most recent refs or usage rows
  --role ROLE                                    filter to one role (choices: implementer|reviewer|orchestrator|unknown)
  --by GROUP                                     model with --usage, model,effort by role; --by-skill-version counts events by version
example: python3 scripts/orch.py history --last 5
`,
  launch: `usage: orch.py launch <spec> [options]

positional arguments:
  spec                         path to <name>.launch.yaml

options:
  -h, --help                   show this help message and exit
  --full                       print every detail line and remove the list caps
  --assets ASSETS
  --now NOW
  --catalog CATALOG
  --plans-dir DIR              board root for a managed plan
  --print-brief                compile text on stdout (see references/brief-template.md for overrides)
  --check-brief FILE           check mandatory fields in a hand-written brief
  --available AVAILABLE        comma-separated provider:model pairs (overrides spec available)
  --no-probe                   skip quota refresh before resolving the model
  --out FILE                   output path (default: <spec without .launch.yaml>.payload.json or .payload.txt)
  --conversation-language TAG  owner language when assets omit it
  --harness HARNESS            child harness and payload format (see references/brief-template.md)
  --resume UUID                continue an idle Codex session
  --codex-profile PROFILE      Codex profile for the selected provider instance
  --paths PATH [PATH ...]      changed paths for Review-skip rules
  --exclude-provider P         exclude this provider instance

example: python3 scripts/orch.py launch task.launch.yaml --available codex:gpt-6.2-sol,claudeAgent:claude-opus-5-5
`,
  "ledger-check": `usage: orch.py ledger-check [options]

options:
  -h, --help       show this help message and exit
  --full           print every detail line and remove the list caps
  --assets ASSETS
  --now NOW
  --repo NAME      limit the audit to one canonical repo
  --repo-dir DIR   repository policy for daily thresholds
  --repair         repair ledger segment names and verified partial copies under lock
  --migrate        rewrite mapped repo aliases in the entire ledger
  --plans-dir DIR  thread snapshots (default: plans/ next to assets.yaml)
  --ledger LEDGER

example: python3 scripts/orch.py ledger-check --repo my-app
`,
  "operator-turn": `usage: orch.py operator-turn [options]

positional arguments:
  {status,acquire,renew,verify,release,break}

options:
  -h, --help                                   show this help message and exit
  --full                                       print every detail line and remove the list caps
  --assets ASSETS
  --now NOW
  --resource RESOURCE                          (required) shared resource name, e.g. ci-runners
  --owner OWNER                                who takes the turn (acquire)
  --operation OPERATION                        what you will change (acquire)
  --ttl-seconds TTL_SECONDS                    lease length for acquire or renew (default 900, max 86400)
  --token TOKEN                                token printed by acquire (visible in process lists; prefer --token-file)
  --token-file FILE                            file holding the token printed by acquire
  --fingerprint FINGERPRINT                    resource state fingerprint; verify and release report drift
  --outcome {ok,failed,aborted}                release outcome
  --reason REASON                              why the turn is broken (break)
  --actor ACTOR                                who breaks the turn (break)
  --state-dir DIR                              lease files (default: operator-turns/ next to assets.yaml)
  --json                                       print the result as JSON

example: python3 scripts/orch.py operator-turn acquire --resource ci-runners --owner "thread-1" --operation "restart pool"
`,
  pause: `usage: orch.py pause [options]

options:
  -h, --help             show this help message and exit
  --full                 print every detail line and remove the list caps
  --assets ASSETS
  --now NOW
  --catalog CATALOG
  --plan PLAN            (required) plan file or slug
  --item ITEM            item ID or title
  --ref REF              work or forge ref
  --plans-dir PLANS_DIR  plan files (default: plans/ next to assets.yaml)
  --reason REASON        (required) reason for the indefinite hold
  --available AVAILABLE  model discovery for listing due follow-ups

example: python3 scripts/orch.py pause --plan queue --item api --reason "Waiting for owner approval"
`,
  "plan-check": `usage: orch.py plan-check <plan.md> [options]

positional arguments:
  plan                   user-local plan file (<slug>.md)

options:
  -h, --help             show this help message and exit
  --full                 print every detail line and remove the list caps
  --multi-item           require a board-visible plan with stable item IDs
  --plans-dir DIR        board root (default: plans/ next to assets.yaml)
  --max-lines MAX_LINES  Current state section bound (default 150)
  --max-kb MAX_KB        whole-file bound in KB (default 40)

example: python3 scripts/orch.py plan-check ~/.config/agent-orchestration/plans/queue.md
`,
  resume: `usage: orch.py resume [options]

options:
  -h, --help             show this help message and exit
  --full                 print every detail line and remove the list caps
  --assets ASSETS
  --now NOW
  --catalog CATALOG
  --plan PLAN            (required) plan file or slug
  --item ITEM            item ID or title
  --ref REF              work or forge ref
  --plans-dir PLANS_DIR  plan files (default: plans/ next to assets.yaml)

example: python3 scripts/orch.py resume --plan queue --item api
`,
  "runtime-evidence": `usage: orch.py runtime-evidence [options]

options:
  -h, --help                                      show this help message and exit
  --kind {compiler-gap,upgrade-failed,upgrade-success,target-missing,native-build,slice-missed,slice-success,primary-outage,npm-need}
  --event-id EVENT_ID
  --version VERSION
  --target TARGET
  --evidence EVIDENCE
  --since SINCE
  --seconds SECONDS
  --ledger LEDGER
  --full                                          print every detail line and remove the list caps
  --assets ASSETS
  --now NOW
  --catalog CATALOG

example: python3 scripts/orch.py runtime-evidence
`,
} as const;
