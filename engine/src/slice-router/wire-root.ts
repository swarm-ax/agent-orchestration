import { strip } from "../core/yaml.ts";
import { splitLeadingHarness } from "./bridge-discovery.ts";
import type { Env } from "./router.ts";

const ROOT_HELP = `usage: orch.py [-h] <command> ...

  orch.py check     [--available provider:model[,...]] [--catalog F] [--assets F] [--now ISO] [--lockfile F]
  orch.py probe     [--fresh] [--provider P] [--low-threshold N] [--exhausted-threshold N] [--available ...] [--assets F] [--now ISO]
  orch.py classify  --size N --uncertainty N --deps N --consequences N --verification N --coordination N [--assets F]
  orch.py surface   [--phases N] [--children N] [--repo NAME] [--expected-hours N] [--stacked] [--owner-steers]
  orch.py [--harness NAME] select --available provider:model[,...] [--role R] [--complexity C --risk R | --coordination 0|1|2]
                    [--ref TEXT] [--implementer M] [--phase plan|review|supervise --current P:M@E] (see select --help)
  orch.py dispatch-check --ref ITEM --expected P:M@E[,TIER]|@RECEIPT [--observed FILE|- | setting flags]
  orch.py launch    <spec> [--harness t3|codex] [--resume UUID] [--available provider:model[,...]] [--no-probe] [--out FILE] [--assets F] [--catalog F] [--now ISO]
  orch.py schedule-codex <resume|board|tick> <unit> [--at ISO | --calendar EXPR] [--spec FILE --session UUID]
  orch.py defer     --ref ITEM [--role implementer|reviewer|orchestrator] [--complexity C --risk R | --coordination 0|1|2]
                    --available ... [--implementer M] [--ui] [--prefer-family F] [--below-tier M]
                    [--pool-busy POOL=N[,...]] [--pool-cap N]
                    [--user-hold --needs N [--after ISO] [--on-recovery]] [--catalog F] [--assets F] [--now ISO]
  orch.py followups [--due] [--add --kind K --ref R --needs N [--after ISO]] [--done R | --stale | --expire | --restore R] [--available ...] [--catalog F] [--assets F] [--now ISO]
  orch.py log       --event select --ref ITEM --complexity C --risk R --provider P --model M --effort E [--service-tier T --requested P:M@E --effective P:M@E]
                    --event complete --ref ITEM [--role R] --outcome O (inherits selection fields from its select)
                    --event friction --ref ITEM --note TEXT [--repo NAME] [--category SLUG] [--severity P0-P3] [--component project|skill:NAME] | --event retro --repo NAME [--repo-dir DIR] [--phase start [--if-due [--closed-issue REF]] | --claim ID [--defer-rows N,...]]
  orch.py handback --ref ITEM (--report FILE [--receipt FILE] [--expect-pr] [--design-block] | --query errors|summary)
  orch.py digest   --from codex --input FILE | --from t3 --run-id ID [--state-db FILE]
  orch.py export-sessions --from t3 --out FILE [--state-db FILE]
  orch.py usage     --from SOURCE (--run-id ID --role R [--input FILE] | --sessions DIR [--since ISO] | --input FILE) | orch.py runtime-evidence [options]
  orch.py history   [--usage | --context | --gates [--since ISO] | --models [--all] [--json] [--now ISO]] [--ref ITEM] [--last N] [--role implementer|reviewer|orchestrator [--by model,effort]] [--ledger F] [--assets F] [--catalog F]
  orch.py escalate  --role R --ref ITEM --current P:M@E --cause rework|findings|status --available ... (see escalate --help)
  orch.py exhaust   <provider> "<quota error message>" [--group G | --model M]
                    [--self --coordination 0|1|2 --available ... [--schedule ID] | --role orchestrator --coordination 0|1|2 --available ...
                     | --complexity C --risk R --available ... [--role implementer|reviewer] [--implementer M]]
                    [--catalog F] [--assets F] [--now ISO]
  orch.py status    <provider> ok|low [--assets F] [--now ISO]
  orch.py failure   "<error text>" --ref ITEM --role R --repo DIR [--provider P --model M --run-id ID] [--known REGEX=>ACTION ...] [--ledger F] [--dry-run]
  orch.py scope     --base REF [--max-files N] [--max-lines N] [--expect GLOB ...] [--repo DIR]
  orch.py land-check --ref R --risk low|medium|high [--base SHA [--head SHA]] [--available ...]
  orch.py policy    [--repo DIR] [--check | --context-tokens N] [--catalog F] [--assets F]
  orch.py item      <plan> <id-or-title> [--state STATE] | item sync <plan> [--apply] | item handoff <plan>
  orch.py decide    <plan> <id> "<decision>" [--source THREAD]
  orch.py pause|resume --plan PLAN [--item ID | --ref REF] (--reason TEXT for pause)
  orch.py plan      close <plan> --note TEXT | plan reopen <plan> | orch.py plan-check <plan.md> [--max-lines N] [--max-kb N]
  orch.py ledger-check [--repo NAME] [--repo-dir DIR] [--migrate] [--repair] [--plans-dir DIR] [--ledger F] [--assets F] [--now ISO]
  orch.py backlog --repo NAME [--plan PLAN] | orch.py retro-check --repo NAME [--dispatch ITEM | --file GROUP --claim ID [--rows N,... --severity P0..P3 | --issue REF | --release]]
  orch.py snapshot  --from t3|codex <input>... [--out F]
  orch.py tick      <plan.threads.json> [--repo DIR] [--assets F] [--now ISO] | [--plans-dir DIR] (--snapshot F | --from t3|codex <input>...) [--mine THREAD]
  orch.py rebalance <plan.threads.json> --available provider:model[,...] [--repo DIR]
  orch.py review-round --ref ITEM [--run-id ID --result RESULT --base SHA --head SHA --evidence RESULT | --self --run-id ID | --text-only]
  orch.py prod-check --target PATH_OR_HOST [--landed | --active-incident ID | --plan-exception] [--revision SHA] [--remote NAME] [--observation-until ISO]
  orch.py report    --event ID --kind update|ack|resource-release|no-reply [--conversation-language TAG]
  orch.py board     [--models [--all]] [--mine THREAD] [--plans-dir DIR] [--publish F] [--json] [--repo DIR] [--assets F] [--now ISO]
Exit codes (only the final \`action:\` line carries the decision):
  0  ok;  1  validation or invocation error
  2  no candidate meets the required tier (select / exhaust with selection args), no reviewer is usable, or no higher rung (escalate)
  3  quota, escalation, conversation authorization, landing or production hold, or a dispatch mismatch
  4  quota hit (probe >= exhausted_threshold, or select / exhaust found only exhausted providers)
  5  defer refused: a usable model exists (dispatch or stage now)
Optional dependency-free helper (Python 3.10+). Output caps lists at 10 by default. Use \`--full\` for every detail. \`<command> --help\` shows one example (tests/test_output_contract.py). Hook probe: \`orch.py hook --help\`. Use \`--idempotency-key KEY\` to replay a mutation result.

positional arguments:
  <command>

options:
  -h, --help  show this help message and exit
`;

/**
 * Commands whose printed `orch.py` retries keep a leading `--harness` as `orch.py` does. Any other
 * command called with one is Python's: add it here only after checking every command it prints.
 */
export const PREFIXED_COMMANDS: ReadonlySet<string> = new Set([
  "classify",
  "surface",
  "severity",
  "policy",
  "select",
  "dispatch-check",
  "scope",
  "review-round",
  "land-check",
  "retro-check",
  "snapshot",
]);

/**
 * These take the flag from the call alone. Their guards read `AGENT_ORCHESTRATION_HARNESS` as the
 * user's own override, so the flag is not copied into it.
 */
const FLAG_ONLY: ReadonlySet<string> = new Set(["retro-check", "snapshot"]);

type Invocation = ReturnType<typeof splitLeadingHarness> & {
  argv: string[];
  env: Env;
  harnessArgv: string[];
};

export function invocation(original: readonly string[], base: Env): Invocation {
  const { cmd, subArgv, globalHarness } = splitLeadingHarness(original);
  const harness = strip(globalHarness ?? "");
  const env =
    harness !== "" && !FLAG_ONLY.has(cmd ?? "")
      ? { ...base, AGENT_ORCHESTRATION_HARNESS: harness }
      : base;
  const argv = cmd === undefined ? [] : [cmd, ...subArgv];
  const harnessArgv = original.slice(0, original.length - argv.length);
  return { cmd, subArgv, argv, env, globalHarness, harnessArgv };
}

export function allowsPrefix({ cmd, globalHarness }: Invocation): boolean {
  return globalHarness === undefined || PREFIXED_COMMANDS.has(cmd ?? "");
}

export function hasRoutableCommand(call: Invocation): call is Invocation & { cmd: string } {
  return call.cmd !== undefined && allowsPrefix(call);
}

export function rootAnswer({
  cmd,
  globalHarness,
}: Invocation):
  | { status: "handled"; exitCode: number; stdout: string; stderr: string }
  | undefined {
  if (cmd === "--help" || cmd === "-h")
    return { status: "handled", exitCode: 0, stdout: ROOT_HELP, stderr: "" };
  let problem: string;
  if (cmd === "--harness") problem = "argument --harness: expected one argument";
  else if (cmd === undefined && globalHarness !== undefined)
    problem = "the following arguments are required: <command>";
  else return undefined;
  return {
    status: "handled",
    exitCode: 2,
    stdout: "",
    stderr: `usage: orch.py [-h] <command> ...\norch.py: error: ${problem}\n`,
  };
}
