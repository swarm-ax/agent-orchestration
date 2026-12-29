/**
 * `--help` for the commands whose argparse output depends on the Python version, in the one format
 * used once Python is gone: compact aliases and the `scripts/orch` name. Printed only when Python
 * is not allowed; the process test compares each text with argparse and `contracts/cli-v1.json`.
 */
import { SKILL_COMMAND } from "../../skill-dir.ts";

const TEXTS: Readonly<Record<string, string>> = {
  board: `usage: ${SKILL_COMMAND} board [options]

options:
  -h, --help                  show this help message and exit
  --full                      print every detail line and remove the list caps
  --assets ASSETS
  --mine THREAD               show work owned by this conversation
  --ack-version VERSION       acknowledge reading this installed skill version
  --available AVAILABLE       current harness discovery (provider:model pairs or @file)
  --plans-dir DIR             plan files (default: plans/ next to assets.yaml)
  --models                    show model evidence (--all includes empty strata)
  --json                      one budgeted JSON page for a dashboard
  --publish FILE              atomically write the JSON board to a local file
  --repo, --repo-dir DIR      checkout policy, or OWNER/REPO filter with --json (use --repo-dir for a checkout)
  --reconcile                 check refs against the forge
  --forge-repo HOST/REPO      scope issue flow to a forge repository (OWNER/REPO also works for GitHub)
  --forge-adapter EXECUTABLE  JSON adapter for issue flow during reconciliation
  --ledger FILE               use a local decision ledger
  --nudge                     claim daily nudges for delivery by the caller
  --fields KEY[,KEY...]       project the selected JSON data fields
  --limit BYTES               JSON byte budget (default: 16384)
  --cursor CURSOR             resume with next_cursor from the previous board JSON page (plans are under data)
  --exceptions                show only plans with exceptions in JSON

example: ${SKILL_COMMAND} board --mine owner-thread
`,
  decide: `usage: ${SKILL_COMMAND} decide [options]

positional arguments:
  plan                    plan file or slug
  id                      existing item ID
  decision                the owner's decision

options:
  -h, --help              show this help message and exit
  --full                  print every detail line and remove the list caps
  --assets ASSETS
  --now NOW
  --reject                dismiss existing advice for the open question
  --source THREAD         conversation where the owner answered
  --repo, --repo-dir DIR  repository policy for the plan
  --plans-dir DIR         plan files (default: plans/ next to assets.yaml)

example: ${SKILL_COMMAND} decide plan.md item-a "Use the current scope" --source coordinator
`,
  failure: `usage: ${SKILL_COMMAND} failure [options] (scale: --full --help)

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

example: ${SKILL_COMMAND} failure "context length exceeded" --ref item-1 --role implementer --repo .
`,
  plan: `usage: ${SKILL_COMMAND} plan [options]

positional arguments:
  {close,reopen}
  plan                      plan file or slug

options:
  -h, --help                show this help message and exit
  --full                    print every detail line and remove the list caps
  --assets ASSETS
  --now NOW
  --note NOTE               reason for closing the plan
  --outcome {done,dropped}  closure state for open rows (default: done)
  --repo, --repo-dir DIR    repository policy for the plan
  --plans-dir DIR           plan files (default: plans/ next to assets.yaml)

example: ${SKILL_COMMAND} plan close queue --note "Batch complete"
`,
  policy: `usage: ${SKILL_COMMAND} policy [options]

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

example: ${SKILL_COMMAND} policy --check
`,
  "prod-check": `usage: ${SKILL_COMMAND} prod-check [options]

options:
  -h, --help               show this help message and exit
  --full                   print every detail line and remove the list caps
  --assets ASSETS
  --now NOW
  --repo, --repo-dir DIR   checkout with the production policy
  --target PATH_OR_HOST    (required) production path or host
  --landed                 verify the change is on the fetched default branch
  --revision SHA           landed commit to verify (default: HEAD)
  --remote NAME            target remote for the landed revision (default: origin)
  --active-incident ID     active scoped incident named in the plan
  --plan-exception         the plan records an explicit landing exception
  --observation-until ISO  observation window's end from the plan
  --window-approved        owner authorized shortening the window
  --change-approved        owner authorized the production change

example: ${SKILL_COMMAND} prod-check --target deploy/live/app --landed
`,
  report: `usage: ${SKILL_COMMAND} report [options]

options:
  -h, --help                                     show this help message and exit
  --full                                         print every detail line and remove the list caps
  --assets ASSETS
  --now NOW
  --available AVAILABLE                          current harness discovery (provider:model pairs or @file)
  --repo, --repo-dir DIR                         checkout containing the reporting policy
  --event ID                                     (required) stable event identifier for deduplication
  --kind {update,ack,resource-release,no-reply}  (required)
  --conversation-language TAG                    language of the owner's messages
  --ledger LEDGER
  --plan FILE                                    plan file/slug for an update
  --item ITEM                                    item ID or title for a state change
  --state STATE                                  new state to record for the item

example: ${SKILL_COMMAND} report --event resource-42 --kind resource-release --conversation-language es
`,
  scope: `usage: ${SKILL_COMMAND} scope [options]

options:
  -h, --help                                  show this help message and exit
  --full                                      print every detail line and remove the list caps
  --assets ASSETS
  --catalog CATALOG
  --base BASE                                 (required) git ref to diff against (the merge-base with the selected head is used)
  --head SHA                                  inspect a committed range instead of the working tree
  --max-files MAX_FILES
  --max-lines MAX_LINES
  --expect GLOB [GLOB ...]                    paths the task should touch
  --repo, --repo-dir DIR                      repository directory (default: the current directory)
  --role {implementer,reviewer,orchestrator}  current role when routing --task
  --task {implementation,confirmation}        route work before editing
  --risk {low,medium,high}
  --outcome OUTCOME                           one-line intended outcome
  --stop STOP                                 one-line measurement or stop criterion
  --ref REF                                   stable item reference for the author receipt
  --author P:M@E                              effective author of the committed range
  --author-role {implementer,orchestrator}

example: ${SKILL_COMMAND} scope --base origin/main --max-files 20 --expect 'src/**'
`,
  usage: `usage: ${SKILL_COMMAND} usage [options]

options:
  -h, --help                                  show this help message and exit
  --full                                      print every detail line and remove the list caps
  --assets ASSETS
  --catalog CATALOG
  --from {claude,codex,manual,t3}             (required)
  --run-id ID                                 stable identity for single-run capture
  --role {implementer,reviewer,orchestrator}  role for single-run capture
  --input FILE                                local Codex rollout or T3 thread read/list
  --sessions DIR                              Claude projects or Codex sessions directory
  --since ISO                                 bulk Claude or Codex: earliest timestamp, with UTC offset
  --map-from HARNESS [FILE ...]               bulk Claude or Codex: t3 FILE [FILE ...]
  --plans-dir DIR                             thread attribution (default: plans/ next to assets)
  --ref ITEM                                  item label for single-run capture
  --model MODEL                               model ID when the source omits it
  --estimate FIELD=N                          fill a missing metric (repeatable)
  --quality SIGNAL=N                          assessed rework, stall, or missed_notice count
  --refresh                                   first turn after a refresh with no measured predecessor
  --refresh-from SOURCE:ID                    link the turn immediately before the refresh
  --repo, --repo-dir DIR                      checkout for Ledger policy
  --skip-incomplete                           with --map-from: omit incomplete transcript files

example: ${SKILL_COMMAND} usage --from codex --sessions ~/.codex/sessions
`,
  worktrees: `usage: ${SKILL_COMMAND} worktrees [options]

options:
  -h, --help              show this help message and exit
  --repo, --repo-dir DIR
  --retire
  --branch BRANCH
  --path DIR              one checkout; not with --branch
  --adapter {github}
  --full                  print every detail line and remove the list caps
  --assets ASSETS
  --now NOW
  --catalog CATALOG

example: ${SKILL_COMMAND} worktrees --retire --branch feature
`,
};

/** `plan close --help` prints the plan help: argparse accepts the action first. */
const lone = (command: string, argv: readonly string[]): readonly string[] =>
  command === "plan" && (argv[0] === "close" || argv[0] === "reopen") ? argv.slice(1) : argv;

/** The help when `argv` asks for nothing else, else `undefined`. */
export function canonicalHelp(command: string, argv: readonly string[]): string | undefined {
  const [flag, ...rest] = lone(command, argv);
  if (rest.length > 0 || (flag !== "--help" && flag !== "-h")) return undefined;
  return Object.hasOwn(TEXTS, command) ? TEXTS[command] : undefined;
}
