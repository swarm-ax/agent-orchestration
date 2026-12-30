import type { ReadBytes } from "../../core/entry.ts";
import { parseArgparse, type ArgparseSpec } from "./argv.ts";
import { guarded, handled, type CommandResult } from "./result.ts";
import { commandHelpWithSeverity, severityGuidance } from "./severity-guidance.ts";

const ROLES = ["implementer", "reviewer", "orchestrator"] as const;
const RISKS = ["low", "medium", "high"] as const;
const COMPLEXITIES = ["trivial", "standard", "hard", "frontier"] as const;
const FAILURES = w("quota rate-limit infra refusal context-cap tool unknown");
const SURFACE = w("owner-steers other-repo stacked phases children hours bounded-work harness");
const COMMON = "--assets --now --repo --repo-dir --ledger --catalog --idempotency-key ";
function w(names: string): string[] {
  return names.trim().split(" ");
}
const TAIL = " (scale: --full --help)";
const LOG_TAIL =
  " [--event select|complete|friction|retro|revert] [--handback] [--failure-stage dispatch|delegate]" +
  " [--category SLUG --severity P0-P3 --note TEXT [--issue REF | --unlinked]]" +
  " [--phase start [--if-due [--closed-issue REF]] | --claim ID [--defer-rows N,...]]" +
  " [--ui] [--surface subagent|conversation] [--surface-rule RULE] [--service-tier default|fast|ultrafast]" +
  " [--repo NAME] [--repo-dir DIR] [--assets F] [--catalog F] [--ledger F] [--now ISO] [--full]" +
  TAIL;

const make = (
  command: string,
  freeFlags: string,
  choices: Record<string, readonly string[]>,
  switches: string,
  extra: Partial<ArgparseSpec> = {},
): ArgparseSpec => ({
  command,
  usageTail: TAIL,
  switches: w(switches),
  required: [],
  ...extra,
  valued: {
    ...Object.fromEntries(w(COMMON + freeFlags).map((name) => [name, null])),
    ...choices,
  },
});

const FULL_LOG_SPEC = make(
  "log",
  "--pr-head --revert-sha --claim --defer-rows --closed-issue --provider --model --effort --service-tier --reviewer --run-id --findings --unflagged --ref --rubric --requested --effective --category --severity --note --component --issue",
  {
    "--surface-rule": SURFACE,
    "--event": w("select complete friction retro revert"),
    "--failure-stage": ["dispatch", "delegate"],
    "--phase": ["start"],
    "--complexity": COMPLEXITIES,
    "--risk": RISKS,
    "--surface": ["subagent", "conversation"],
    "--outcome": w("ok failed quota stall rework incomplete blocked-design"),
    "--failure-class": FAILURES,
    "--role": ROLES,
  },
  "--full --if-due --ui --handback --provisional --unlinked",
  {
    usageTail: LOG_TAIL,
    ints: ["--findings", "--unflagged"],
    exclusive: [["--issue", "--unlinked"]],
  },
);

const FULL_FAILURE_SPEC = make(
  "failure",
  "--ref --known --provider --model --run-id --select",
  { "--role": ROLES },
  "--full --dry-run --long-running",
  { aliases: { "--repo-dir": "--repo" }, positionals: ["message"], required: ["--ref"] },
);

const RETRO_BASE_SPEC = make(
  "retro-check",
  "--dispatch --file --base --head --diff-base --new-path --deleted-path --issue-body --owner-approved --claim --rows --issue --closed-issue --plans-dir --upstream --target-repo --upstream-issue --signature",
  { "--landing-lane": ["direct", "reviewed-pr", "owner-decision"], "--severity": w("P0 P1 P2 P3") },
  "--full --release",
  {
    variadic: ["--paths"],
    exclusive: [w("--dispatch --file --landing-lane --upstream"), w("--rows --issue --release")],
    required: ["--repo"],
  },
);

const SPECS = { log: FULL_LOG_SPEC, failure: FULL_FAILURE_SPEC, "retro-check": RETRO_BASE_SPEC };
type Vars = Readonly<Record<string, string | undefined>>;

/** Validates help/usage errors BEFORE assets config for `log`, `failure`, `retro-check`. */
export function usageBeforeConfig(
  command: string,
  argv: readonly string[],
  env: Vars,
  cwd: string,
  assetsPath: string,
  read?: ReadBytes,
  deferCloseChoice = false,
): CommandResult | undefined {
  if (!Object.hasOwn(SPECS, command)) return undefined;
  const cmd = command as keyof typeof SPECS;
  const base = SPECS[cmd];
  const spec: ArgparseSpec =
    cmd === "retro-check"
      ? {
          ...base,
          onChoiceError: (name) =>
            name === "--severity"
              ? `\n${severityGuidance(argv, env, cwd, assetsPath, read)}`
              : undefined,
        }
      : base;
  const state = { help: false };
  const parsed = guarded(() => {
    const res = parseArgparse(
      { ...spec, deferCloseChoice, suggestCloseChoice: !deferCloseChoice },
      argv,
    );
    state.help = res.help;
    return handled(0, []);
  });
  if (parsed.status === "handled" && parsed.exitCode === 2) return parsed;
  if (!state.help) return undefined;
  const text = commandHelpWithSeverity(cmd, argv, env, cwd, assetsPath, read);
  return text === undefined
    ? undefined
    : { status: "handled", exitCode: 0, stdout: text, stderr: "" };
}
