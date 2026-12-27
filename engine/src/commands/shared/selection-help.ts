export const selectionHelp = {
  check: `usage: orch.py check [options]

options:
  -h, --help                 show this help message and exit
  --full                     print every detail line and remove the list caps
  --assets ASSETS
  --now NOW
  --catalog CATALOG
  --lockfile LOCKFILE
  --available PAIRS|@FILE    provider:model pairs or @discovery.json
  --previous-discovery FILE  compare @FILE with an earlier JSON capture

example: python3 scripts/orch.py check --available claude:claude-opus-5-5
`,
  classify: `usage: orch.py classify [options]

options:
  -h, --help              show this help message and exit
  --full                  print every detail line and remove the list caps
  --assets ASSETS
  --size {0,1,2}          (required)
  --uncertainty {0,1,2}   (required)
  --deps {0,1,2}          (required)
  --consequences {0,1,2}  (required)
  --verification {0,1,2}  (required)
  --coordination {0,1,2}  (required)

example: python3 scripts/orch.py classify --size 2 --uncertainty 1 --deps 2 --consequences 1 --verification 1 --coordination 2
`,
  defer: `usage: orch.py defer [options] [--assets F] [--catalog F] [--now ISO]

options:
  -h, --help                                     show this help message and exit
  --full                                         print every detail line and remove the list caps
  --repo NAME                                    repository name or alias used in the selection ledger
  --ref REF                                      (required) item or batch label
  --role {implementer,reviewer,orchestrator}
  --complexity {trivial,standard,hard,frontier}
  --risk {low,medium,high}
  --coordination {0,1,2}
  --available AVAILABLE
  --implementer IMPLEMENTER
  --ui
  --prefer-family PREFER_FAMILY
  --below-tier {stage,wait,proceed}
  --user-hold                                    the user explicitly asked to wait
  --needs NEEDS                                  with --user-hold (required): follow-up target (e.g. provider:<id>/<tier>)
  --after AFTER                                  with --user-hold: ISO resume time
  --on-recovery                                  with --user-hold: due as soon as the pool recovers
  --pool-busy POOL=N[,...]                       running children per pool (e.g. codex=2,antigravity/Gemini=1)
  --pool-cap N                                   max parallel children per pool (default: 2)

example: python3 scripts/orch.py defer --ref PR-42 --role implementer --complexity standard --risk low --available claude:claude-opus-5-5,codex:gpt-6-2-sol
`,
  escalate: `usage: orch.py escalate [options]

options:
  -h, --help                                     show this help message and exit
  --full                                         print every detail line and remove the list caps
  --assets ASSETS
  --now NOW
  --catalog CATALOG
  --repo-name NAME                               repository name used in the review ledger
  --role {implementer,reviewer,orchestrator}     (required)
  --ref REF                                      (required) short item label (no paths)
  --current P:M@E                                (required) the rung that fell short
  --cause {rework,findings,status}               (required) use --findings with findings; status means STATUS: ESCALATE
  --available AVAILABLE                          (required)
  --findings N                                   important review findings (orchestrator: unflagged ones)
  --complexity {trivial,standard,hard,frontier}
  --risk {low,medium,high}
  --coordination {0,1,2}
  --implementer P:M                              reviewer: the implementing model (never escalated to)
  --dry-run                                      print the decision without logging it
  --run-id ID                                    selection receipt ID (default: auto)
  --to P:M@E                                     use with --approved after the user approves the rung
  --ledger LEDGER

example: python3 scripts/orch.py escalate --role implementer --ref PR-42 --current codex:gpt-6-2-sol@medium --cause rework --available codex:gpt-6-2-sol --complexity standard --risk low
`,
  exhaust: `usage: orch.py exhaust [options] [--assets F] [--catalog F] [--now ISO]

positional arguments:
  provider
  message
options:
  -h, --help                                     show this help message and exit
  --full                                         print every detail line and remove the list caps
  --run-id RUN_ID                                identity for deduplicating reports
  --repo NAME                                    repository name or alias used in the selection ledger
  --group GROUP
  --model MODEL
  --self                                         orchestrator's own conversation hit quota (uses --coordination)
  --schedule ID                                  with --self: the recurring supervision schedule to pause on a hold
  --coordination {0,1,2}
  --complexity {trivial,standard,hard,frontier}
  --risk {low,medium,high}
  --available AVAILABLE
  --role {implementer,reviewer,orchestrator}
  --implementer IMPLEMENTER
  --ui
  --below-tier {stage,wait,proceed}
  --ref REF
example: python3 scripts/orch.py exhaust claude "You've hit your weekly limit · resets Nov 23, 3am"
`,
  failure: `usage: orch.py failure [options] (scale: --full --help)

positional arguments:
  message                                     the child's error text

options:
  -h, --help                                  show this help message and exit
  --full                                      print every detail line and remove the list caps
  --assets ASSETS
  --now NOW
  --catalog CATALOG
  --ref REF                                   (required) short item label (no paths)
  --known REGEX=>ACTION                       repo \`Known failures:\` pattern, checked first
  --repo, --repo-dir DIR                      repository directory to load Known failures from (default: cwd)
  --dry-run                                   classify without writing friction
  --ledger LEDGER
  --provider PROVIDER                         effective provider instance
  --model MODEL                               effective model ID
  --role {implementer,reviewer,orchestrator}  worker role from the selection receipt (required unless inferred from an active selection with instance
                                              caps)
  --run-id RUN_ID                             refused run ID for idempotent logging
  --long-running                              refused child was a long-running thread (e.g. deploy)
  --select ARGS                               refusal: the original select arguments, to rerun with exclusions

example: python3 scripts/orch.py failure "context length exceeded" --ref item-1 --role implementer --repo .
`,
  followups: `usage: orch.py followups [options]
options:
  -h, --help                                  show this help message and exit
  --full                                      print every detail line and remove the list caps
  --assets ASSETS
  --now NOW
  --catalog CATALOG
  --ledger LEDGER                             gate ledger used by the held check
  --due
  --add
  --done DONE
  --entry ID                                  entry ID printed for an ambiguous ref
  --plans-dir PLANS_DIR                       plan files (default: plans/ next to assets.yaml)
  --rekey OLD_REF                             move follow-ups to --ref NEW_REF
  --stale                                     list stale follow-ups
  --expire                                    archive stale follow-ups
  --restore REF                               restore archived follow-ups for this ref
  --kind {ui-review,preferred-review,resume}
  --ref REF
  --needs NEEDS
  --after AFTER
  --on-recovery                               resume: also due as soon as the needed pool is usable again (quota waits)
  --available AVAILABLE
example: python3 scripts/orch.py followups --due --available claude:claude-opus-5-5
`,
  policy: `usage: orch.py policy [options]

options:
  -h, --help                  show this help message and exit
  --full                      print every detail line and remove the list caps
  --assets ASSETS
  --catalog CATALOG
  --repo, --repo-dir DIR      repository directory (default: the current directory)
  --check                     verify relative links and linked SKILL.md files exist
  --review-required {yes,no}  print the item publish mode for its review requirement
  --context-tokens N          compare observed input tokens with the effective refresh threshold
  --context-window N          observed context-window size
  --context-model MODEL       resolve the window from the catalog

example: python3 scripts/orch.py policy --check
`,
  probe: `usage: orch.py probe [options]

options:
  -h, --help                                 show this help message and exit
  --full                                     print every detail line and remove the list caps
  --assets ASSETS
  --now NOW
  --catalog CATALOG
  --capabilities                             show active capability quarantines
  --ledger FILE                              ledger for capability evidence
  --init                                     create assets.yaml when it is missing
  --provider PROVIDER
  --low-threshold LOW_THRESHOLD
  --exhausted-threshold EXHAUSTED_THRESHOLD
  --available AVAILABLE
  --fresh                                    bypass the usage cache TTL (429 backoff still applies)

example: python3 scripts/orch.py probe --available claude:claude-opus-5-5
`,
  severity: `usage: orch.py severity [options]

options:
  -h, --help         show this help message and exit
  --full             print every detail line and remove the list caps
  --assets ASSETS
  --now NOW
  --catalog CATALOG

example: python3 scripts/orch.py severity
`,
  status: `usage: orch.py status [options]

positional arguments:
  provider
  {ok,low}

options:
  -h, --help         show this help message and exit
  --full             print every detail line and remove the list caps
  --assets ASSETS
  --now NOW
  --catalog CATALOG

example: python3 scripts/orch.py status claude low
`,
  surface: `usage: orch.py surface [options]

options:
  -h, --help                       show this help message and exit
  --full                           print every detail line and remove the list caps
  --assets ASSETS
  --now NOW
  --phases PHASES
  --children CHILDREN
  --repo NAME                      target repository name or alias
  --expected-hours EXPECTED_HOURS
  --stacked
  --owner-steers
  --no-conversations               harness cannot launch top-level conversations
  --approved                       owner already authorized this conversation

example: python3 scripts/orch.py surface --phases 3 --children 4
`,
} as const;
