import type { ReadBytes } from "../../core/entry.ts";
import { parseArgparse, type ArgparseSpec } from "./argv.ts";
import { guarded, type CommandResult } from "./result.ts";
import { commandHelpWithSeverity, severityGuidance } from "./severity-guidance.ts";

const ROLES = w("implementer reviewer orchestrator");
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

const build = (
  command: string,
  options: string,
  choices: Readonly<Record<string, readonly string[]>>,
  switches: string,
  extra: Partial<ArgparseSpec> = {},
): ArgparseSpec => ({
  command,
  usageTail: extra.usageTail ?? TAIL,
  valued: choices,
  switches: w(switches),
  required: extra.required ?? [],
  exclusive: extra.exclusive ?? [],
  ints: extra.ints ?? [],
  variadic: extra.variadic ?? [],
  aliases: extra.aliases ?? {},
  complete: true,
  options: w(options),
  visible: extra.visible ?? [],
  paths: extra.paths ?? [],
  positionals: extra.positionals ?? [],
  onChoiceError: () => undefined,
  prefix: [],
});

function make(
  command: string,
  options: string,
  choices: Readonly<Record<string, readonly string[]>>,
  switches: string,
  extra: Partial<ArgparseSpec>,
) {
  return () => build(command, options, choices, switches, extra);
}
const FULL_LOG_SPEC = make(
  "log",
  "-h --help --full --assets --now --surface-rule --ledger --catalog --event --failure-stage --pr-head --revert-sha --phase --if-due --claim --repo-dir --defer-rows --closed-issue --complexity --risk --ui --surface --provider --model --effort --service-tier --reviewer --outcome --run-id --findings --unflagged --handback --repo --provisional --ref --failure-class --role --rubric --requested --effective --category --severity --note --component --issue --unlinked --idempotency-key",
  {
    "--surface-rule": w(
      "owner-steers other-repo stacked phases children hours bounded-work harness",
    ),
    "--event": w("select complete friction retro revert"),
    "--failure-stage": w("dispatch delegate"),
    "--phase": w("start"),
    "--complexity": w("trivial standard hard frontier"),
    "--risk": w("low medium high"),
    "--surface": w("subagent conversation"),
    "--outcome": w("ok failed quota stall rework incomplete blocked-design"),
    "--failure-class": w("quota rate-limit infra refusal context-cap tool unknown"),
    "--role": ROLES,
  },
  "--full --if-due --ui --handback --provisional --unlinked",
  {
    usageTail: LOG_TAIL,
    exclusive: [w("--issue --unlinked")],
    ints: w("--findings --unflagged"),
    visible: w(
      "-h --help --complexity --risk --provider --model --effort --reviewer --outcome --findings --unflagged --provisional --ref --failure-class --role --rubric --requested --effective",
    ),
    paths: w("--assets --ledger --catalog --repo-dir"),
  },
);

const FULL_FAILURE_SPEC = make(
  "failure",
  "-h --help --full --assets --now --catalog --ref --known --repo --dry-run --ledger --provider --model --role --run-id --long-running --select --idempotency-key --repo-dir",
  Object.fromEntries([["--role", ROLES]]),
  "--full --dry-run --long-running",
  {
    required: w("message --ref"),
    aliases: { "--repo-dir": "--repo" },
    visible: w(
      "-h --help --full --assets --now --catalog --ref --known --repo --dry-run --ledger --provider --model --role --run-id --long-running --select",
    ),
    paths: w("--assets --catalog --repo --ledger --repo-dir"),
    positionals: w("message"),
  },
);

const RETRO_BASE_SPEC = make(
  "retro-check",
  "-h --help --full --assets --now --repo --repo-dir --dispatch --signature --file --landing-lane --upstream --target-repo --upstream-issue --base --head --diff-base --new-path --deleted-path --paths --issue-body --owner-approved --claim --severity --rows --issue --release --closed-issue --plans-dir --ledger --idempotency-key",
  { "--landing-lane": w("direct reviewed-pr owner-decision"), "--severity": w("P0 P1 P2 P3") },
  "--full --release",
  {
    required: w("--repo"),
    exclusive: [w("--dispatch --file --landing-lane --upstream"), w("--rows --issue --release")],
    variadic: w("--paths"),
    visible: w(
      "-h --help --full --assets --repo --repo-dir --dispatch --file --landing-lane --base --head --diff-base --new-path --deleted-path --paths --issue-body --owner-approved --claim --severity --rows --issue --release --closed-issue --plans-dir",
    ),
    paths: w(
      "--assets --repo-dir --new-path --deleted-path --paths --issue-body --plans-dir --ledger",
    ),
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
  prefix: readonly string[] = [],
): CommandResult | undefined {
  if (!Object.hasOwn(SPECS, command)) return undefined;
  const cmd = command as keyof typeof SPECS;
  const result = guarded(() => {
    const spec = SPECS[cmd]();
    spec.prefix = prefix;
    spec.onChoiceError = (name) =>
      cmd === "retro-check" && name === "--severity"
        ? `\n${severityGuidance(argv, env, cwd, assetsPath, read)}`
        : undefined;
    const { help, advisory } = parseArgparse(spec, argv);
    const text = help ? commandHelpWithSeverity(cmd, argv, env, cwd, assetsPath, read) : undefined;
    return { status: "handled", exitCode: 0, stdout: text ?? "", stderr: advisory };
  });
  return result.status === "handled" && (result.exitCode !== 0 || result.stdout !== "")
    ? result
    : undefined;
}
