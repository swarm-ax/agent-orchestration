/**
 * `orch.py <command> --help` for the commands the engine answers without reading host state. The
 * texts use argparse's fixed width and Python 3.14's compact spelling for value-taking aliases,
 * independently of the installed Python version.
 */
import { printable, pythonOutputIsUtf8, utf8Output } from "../../host/text.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { canonicalHelp } from "./canonical-help.ts";
import { hookHelp } from "./hook-help.ts";
import { selectionHelp } from "./selection-help.ts";
import { workflowHelp } from "./workflow-help.ts";

export const standaloneHelp = {
  ...hookHelp,
  ...selectionHelp,
  ...workflowHelp,
} as const;

const TEXTS: Readonly<Record<string, string>> = {
  ...standaloneHelp,
  select: `usage: orch.py select [options] [--repo-dir DIR]
options:
  -h, --help                                     show this help message and exit
  --full                                         print every detail line and remove the list caps
  --assets ASSETS
  --catalog CATALOG
  --surface-rule RULE                            from surface (choices: owner-steers|other-repo|stacked|phases|children|hours|bounded-work|harness)
  --run-id ID                                    record a selection receipt (use auto to generate a fresh ID)
  --rubric SCORES                                the six classify scores for the receipt
  --role {implementer,reviewer,orchestrator}     default: implementer; reviewer with --implementer
  --complexity {trivial,standard,hard,frontier}
  --risk {low,medium,high}
  --coordination {0,1,2}
  --available AVAILABLE                          discovered P:M pairs (required for reviews or without override)
  --override P:M@E                               record a rung override (with --reason)
  --reason TEXT                                  why the override is needed
  --fallback {proceed,defer,ask}
  --below-tier {stage,wait,proceed}
  --ref REF                                      item label; use --repo NAME for the selection ledger
  --fail-on-low
  --implementer IMPLEMENTER
  --phase {plan,review,supervise}                orchestrator: effort for this phase (with --current)
  --current P:M@E                                orchestrator: its base rung (with --phase)
  --paths PATH [PATH ...]                        changed paths for Review-skip rules
example: python3 scripts/orch.py select --complexity standard --risk low --available claude:claude-opus-5-5,codex:gpt-6-2-sol
`,
  log: `usage: orch.py log [options] [--event select|complete|friction|retro|revert] [--handback] [--failure-stage dispatch|delegate] [--category SLUG --severity P0-P3 --note TEXT [--issue REF | --unlinked]] [--phase start [--if-due [--closed-issue REF]] | --claim ID [--defer-rows N,...]] [--ui] [--surface subagent|conversation] [--surface-rule RULE] [--service-tier default|fast|ultrafast] [--repo NAME] [--repo-dir DIR] [--assets F] [--catalog F] [--ledger F] [--now ISO] [--full] (scale: --full --help)

options:
  -h, --help                                      show this help message and exit
  --complexity {trivial,standard,hard,frontier}   select: required with --risk/--provider/--model/--effort; complete: inherited from its select
  --risk {low,medium,high}
  --provider PROVIDER
  --model MODEL
  --effort EFFORT
  --reviewer REVIEWER
  --outcome {ok,failed,quota,stall,rework,incomplete,blocked-design}
  --findings FINDINGS
  --unflagged N                                   orchestrator: findings exposing a gap in its brief or plan
  --provisional                                   work ran below the required tier (below_tier or ui_fallback proceed); needs a tier-meeting re-review
  --ref REF                                       short item label (no paths); makes retries countable
  --failure-class {quota,rate-limit,infra,refusal,context-cap,tool,unknown}
  --role {implementer,reviewer,orchestrator}
  --rubric K=N,...
  --requested P:M@E
  --effective P:M@E

example: python3 scripts/orch.py log --complexity standard --risk low --provider claude --model claude-opus-5-5 --effort high
`,
  "dispatch-check": `usage: orch.py dispatch-check [options] [--repo-dir DIR]
options:
  -h, --help                                     show this help message and exit
  --full                                         print every detail line and remove the list caps
  --assets ASSETS
  --now NOW
  --catalog CATALOG
  --ref REF                                      (required) item label
  --harness CURRENT_HARNESS                      harness that reported the observation
  --resumed                                      resolve a mismatch in the existing thread
  --selection ID                                 bind the provisional receipt from select --run-id
  --worker-run ID                                worker turn ID when absent from the observation
  --expected P:M@E[,TIER]|@RECEIPT               selection from select or a JSON select ledger row
  --observed FILE|-                              harness JSON file or stdin
  --ledger FILE                                  ledger path (defaults to ledger.jsonl next to assets)
  --pay-per-use-approved                         owner approved metered spend for this selection
  --role {implementer,reviewer,orchestrator}     role of the selected work
  --complexity {trivial,standard,hard,frontier}  complexity of the selected work
  --risk {low,medium,high}                       risk of the selected work
  --provider PROVIDER                            observed provider
  --model MODEL                                  observed model
  --effort EFFORT                                observed effort
  --service-tier SERVICE_TIER                    observed service tier
  --executed-model EXECUTED_MODEL                observed executed model
example: python3 scripts/orch.py dispatch-check --harness t3 --ref PR-42 --selection pr-42-run --observed result.json
`,
  "retro-check": `usage: orch.py retro-check [options] (scale: --full --help)
  -h, --help                     show this help message and exit
  --full                         print every detail line and remove the list caps
  --assets ASSETS
  --repo REPO                    (required) repository name, as logged with --repo
  --repo-dir DIR                 checkout containing the retro policy
  --dispatch ITEM                reserve a fix and check its lane (optional --signature KIND:SOURCE:REASON)
  --file GROUP                   reserve a group or associate its filed issue
  --landing-lane LANE            recheck the lane before landing (choices: direct|reviewed-pr|owner-decision)
  --base BASE                    base revision for --dispatch deletions or fetched target SHA for --landing-lane
  --head HEAD                    full SHA of the final PR head for --landing-lane
  --diff-base REF                derive dispatch paths from REF...HEAD
  --new-path PATH                declare a new dispatch path (repeatable)
  --deleted-path PATH            declare a deleted dispatch path (repeatable)
  --paths [PATH ...]             repo-relative finding paths for --dispatch (empty for pathless findings)
  --issue-body FILE              Markdown for --dispatch or --upstream (see references/improvement.md)
  --owner-approved EVIDENCE-REF  record the owner's approval reference for an owner-decision dispatch
  --claim ID                     active session's retro claim
  --severity {P0,P1,P2,P3}       priority for a new --file reservation
  --rows N,...                   ledger line numbers to reserve for a filing group
  --issue REF                    issue actually filed for this reserved group
  --release                      release a filing reservation or a dispatch resolved as an evidence comment
  --closed-issue REF             verified closed issue (repeatable)
  --plans-dir DIR                thread snapshots (default: plans/ next to assets.yaml)
example: python3 scripts/orch.py retro-check --repo my-app
`,
  item: `usage: orch.py item <plan> <id-or-title> [options] | item lifecycle <plan> (--event-file JSON | --snapshot JSON) | item sync <plan> [--receipt] [--apply] | item ready <plan> | item handoff <plan>

positional arguments:
  plan                     plan file/slug, lifecycle, sync, ready, or handoff
  id-or-title              item ID/title, or plan for item modes

options:
  -h, --help               show this help message and exit
  --plans-dir DIR          plan files (default: plans/ next to assets.yaml)
  --new                    allow a new single-token title
  --state STATE            state beginning with a configured prefix (new items default to pending)
  --note NOTE              replace the item note
  --ref REFS               replace the issue and PR refs
  --needs-owner TEXT       record a decision for the owner
  --no-needs-owner         clear the owner decision
  --after ID,...           replace prerequisites (empty clears them)
  --thread ID              replace assignments (repeatable; empty clears them)
  --thread-harness ID      harness for supplied --thread IDs (e.g. t3 or codex)
  --replace-thread OLD-ID  replace only OLD-ID with the single --thread value
  --json                   output the item or ready queue as JSON
  --apply                  apply verified corrections from item sync
  --dispatch STEP          reserve a dispatch; record with --thread, --expected and --observed
  --from THREAD            classify an update from this child

example: python3 scripts/orch.py item queue.md "Check dependency" --state pending --repo-dir .
`,
  "land-check": `usage: orch.py land-check [options]
options:
  -h, --help                            show this help message and exit
  --full                                print every detail line and remove the list caps
  --assets ASSETS
  --catalog CATALOG
  --plan                                preview the next review commands without approving landing
  --repo-name NAME                      repository name or alias used in the review ledger
  --ref REF                             (required) item or PR label
  --risk {low,medium,high}              (required) task risk level
  --available AVAILABLE                 comma-separated provider:model pairs (or @file)
  --repo, --repo-dir DIR                checkout governing the landing policy
  --base SHA                            current merge-base for review evidence
  --head SHA                            current PR head (range check defaults to checkout HEAD)
  --attestation FILE                    review signal evidence from the forge (JSON)
  --adapter EXECUTABLE                  github (gh CLI), or a forge adapter executable (JSON over stdin)
  --forge-state FILE                    live forge range JSON from the repository integration
  --target TARGET                       canonical forge item (HOST/REPO-PATH#ITEM)
  --plan-ref REF                        local plan label whose reviewed range became --target (needs --adapter)
  --write-receipt FILE                  write the approved landing decision as JSON
  --receipt FILE                        validate a previous decision before --operation
  --operation {queue,merge}             merge runs preflight and lands; --receipt uses a prior decision
  --status                              read the queue outcome for --receipt without writing
  --merge-method {squash,merge,rebase}  GitHub direct merge method (default: squash)
example: python3 scripts/orch.py land-check --ref PR-42 --risk high --available claude:claude-opus-5-5,antigravity:gemini-4-neon
`,
  "review-round": `usage: orch.py review-round [options] [--assets FILE]
options:
  -h, --help                     show this help message and exit
  --repo, --repo-name NAME       canonical repo name
  --repo-dir DIR                 target checkout for review policy
  --ref REF                      (required) stable item or PR label across rounds
  --run-id RUN_ID                reviewer run ID or unique self-review pass ID
  --forge-state FILE             existing landing adapter JSON with checks for the reviewed head
  --result RESULT                default: findings (choices: clean|findings|regression|design-gap)
  --finding-class CLASS[=COUNT]  regression-vs-base, security, data-loss, follow-up, accepted-risk, false-pass, hang, ci-fail, other (repeatable)
  --from-report FILE             read VERDICT: FINDINGS: and optional ITEMS: with --adjudicate JSON
  --self                         record an implementer's self-review pass
  --text-only                    check PR text, or check a committed delta with --base, --head and --delta-from
  --base SHA                     full reviewed merge-base
  --head SHA                     reviewed commit or tree SHA from git write-tree before full review. For a tree, use --brief with --base
  --delta-from SHA               previous head with a round already recorded on this base
  --rebase-from SHA|BASE..HEAD   previous range for a range-diff review (combine with --delta-from REBASED_SHA to review a fix on top)
  --merge-from SHA|BASE..HEAD    previous range for a merge resolution review
  --resolves RUN_ID              verified earlier findings (repeatable, same run ID adds resolutions)
  --evidence RESULT              command result label or URL (repeatable)
  --dirty                        mark evidence from an uncommitted tree
  --reviewer P:M@E               reviewer's effective instance, model, and effort
  --implementer MODEL            effective implementing model
  --report URL                   link to the independent review report
example: python3 scripts/orch.py review-round --ref PR-42 --run-id "$REVIEW_RUN_ID" --base "$base" --head "$head" --evidence unit:passed --result clean
`,
  snapshot: `usage: orch.py snapshot [options]

positional arguments:
  LISTING                 T3 listing pages or Codex rollout files/session directories

options:
  -h, --help              show this help message and exit
  --full                  print every detail line and remove the list caps
  --assets ASSETS
  --now NOW
  --from {codex,t3}       normalize saved harness observations
  --out FILE              write reusable snapshot JSON
  --repo, --repo-dir DIR  repository policy to use for conversation IDs

example: python3 scripts/orch.py snapshot --from t3 page-1.json page-2.json --out snapshot.json
`,
  tick: `usage: orch.py tick [options]

positional arguments:
  FILE                    single-plan snapshot or harness input with --from

options:
  -h, --help              show this help message and exit
  --full                  print every detail line and remove the list caps
  --assets ASSETS
  --now NOW
  --mine THREAD           show work owned by this conversation
  --from {codex,t3}       normalize saved harness observations
  --managed               reconcile completions against a single managed plan
  --plans-dir DIR         plans to join with --snapshot
  --snapshot FILE         one conversation snapshot for all plans
  --repo, --repo-dir DIR  repository policy to use for supervision

example: python3 scripts/orch.py tick --from t3 page-1.json page-2.json --mine owner-thread
`,
} as const;

type Vars = Readonly<Record<string, string | undefined>>;

// The global, not `node:process`: that module's ESM facade opens stdin and leaves a piped fd
// non-blocking, so a later synchronous read of it fails with EAGAIN.
const host = globalThis.process;

/**
 * Python 3.14 colours help for a terminal or on request; that output is not modelled. The bridge
 * runs Python with `-I`, which ignores `PYTHON_COLORS=0`, so it never counts as turning colour off.
 */
const mayColour = (env: Vars, terminal: boolean): boolean =>
  env.PYTHON_COLORS === "1" || (env.FORCE_COLOR ?? "") !== "" || terminal;

/** Whether Python may colour argparse's usage text, help or refusal, for a caller with `env`. */
export const mayColourUsage = (env: Vars = host.env): boolean =>
  mayColour(env, host.stdout.isTTY === true);

const LOG_EVENTS = ["select", "complete", "friction", "retro", "revert"];

/** `log` also answers `--event E --help`: argparse prints the same text once the choice passed. */
const lone = (command: string, argv: readonly string[]): readonly string[] =>
  command === "log" && argv[0] === "--event" && LOG_EVENTS.includes(argv[1] ?? "")
    ? argv.slice(2)
    : argv;

/**
 * The help to print when `argv` is exactly `--help` or `-h`, else `undefined`: the caller parses
 * on and defers, because argparse may reject an earlier argument or add the severity scale. Help
 * Python may colour or write in another encoding than UTF-8 is `undefined` too. Without Python
 * there is nothing to defer to, so the version-sensitive commands print their canonical text.
 */
export function helpText(
  command: string,
  argv: readonly string[],
  env: Vars = host.env,
  allowPython = true,
): string | undefined {
  const canonical = allowPython ? undefined : canonicalHelp(command, argv);
  if (canonical !== undefined) return canonical;
  const [flag, ...rest] = lone(command, argv);
  if (rest.length > 0 || (flag !== "--help" && flag !== "-h")) return undefined;
  if (!allowPython && command === "dispatch-check") return TEXTS[command];
  if (
    !Object.hasOwn(TEXTS, command) ||
    mayColourUsage(env) ||
    !utf8Output(env) ||
    !pythonOutputIsUtf8(env)
  )
    return undefined;
  const text = TEXTS[command];
  try {
    return text === undefined ? undefined : printable(text, env);
  } catch {
    return undefined;
  }
}

const HELP_REPLAY_CLOCK = pythonRegex(
  String.raw`^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\+00:00\Z`,
);

/** Review help seen in the CRA replay. The only flag before help is a bare boolean.
 * The replay can append a UTC clock argument, which argparse never reaches.
 */
export function reviewRoundReplayHelp(
  argv: readonly string[],
  env: Vars = host.env,
): string | undefined {
  if (
    env.LANG !== "C.UTF-8" ||
    [env.LC_ALL, env.LC_CTYPE, env.LC_MESSAGES, env.LANGUAGE].some(
      (locale) => locale !== undefined && locale !== "",
    )
  )
    return undefined;

  const cap = argv[0] === "--cap";
  const [help, clock, stamp, ...extra] = cap ? argv.slice(1) : argv;
  if (help !== "--help" || extra.length !== 0) return undefined;
  if (cap && argv.length === 2) return helpText("review-round", [help], env);
  if (clock !== "--now" || stamp === undefined || !HELP_REPLAY_CLOCK.test(stamp)) return undefined;
  return helpText("review-round", [help], env);
}
