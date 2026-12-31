import { blankPathOption } from "../commands/shared/blank-path.ts";
import { strip } from "../core/yaml.ts";
import { pythonRegex } from "../parity/regex.ts";
import { parseFlags, text, usageError, type Flags, type Spec } from "./argv.ts";
import { assetsPresent, requireReadablePolicy } from "./assets-shape.ts";
import {
  offeredPairs,
  parseRung,
  requireEmptySandbox,
  specialImplementer,
  trackedForm,
} from "./inputs.ts";
import { requireRefusalHost } from "./real-host.ts";
import { alternates, requirePlainPath } from "./select-alternates.ts";
import { splitSelectArgs, type SelectArgs } from "./select-argv.ts";
import { action, deferNow, handled, type RoutingEnv, type RoutingResult } from "./types.ts";

const ROLES = ["implementer", "reviewer", "orchestrator"];

export const SELECT: Spec = {
  command: "select",
  usage: "usage: orch.py select [options] [--repo-dir DIR]",
  valued: {
    "--assets": null,
    "--catalog": null,
    "--plans-dir": null,
    "--base": null,
    "--head": null,
    "--available": null,
    "--exclude-provider": null,
    "--plan": null,
    "--surface-rule": [
      "owner-steers",
      "other-repo",
      "stacked",
      "phases",
      "children",
      "hours",
      "bounded-work",
      "harness",
    ],
    "--prefer-family": null,
    "--role": ROLES,
    "--complexity": ["trivial", "standard", "hard", "frontier"],
    "--risk": ["low", "medium", "high"],
    "--coordination": "coordination",
    "--implementer": null,
    "--phase": ["plan", "review", "supervise"],
    "--current": null,
    "--rubric": null,
    "--ref": null,
    "--repo": null,
    "--repo-dir": null,
    "--run-id": null,
  },
  switches: ["--ui", "--final-review"],
  prefixes:
    "--help --full --base --head --final-review --fallback --below-tier --fail-on-low".split(" "),
  required: [],
};

const EXTRA_VALUES = {
  "--fallback": ["proceed", "defer", "ask"],
  "--below-tier": ["stage", "wait", "proceed"],
  "--override": null,
  "--reason": null,
};
const EXTRA_SWITCHES = ["--full", "--fail-on-low"];
const EXTRA_OPTIONS = new Set([...Object.keys(EXTRA_VALUES), ...EXTRA_SWITCHES]);
const EXTENDED_SELECT: Spec = {
  ...SELECT,
  strict: true,
  valued: { ...SELECT.valued, ...EXTRA_VALUES },
  switches: [...SELECT.switches, ...EXTRA_SWITCHES],
};

/** Flags that require item history, checkout validation or receipts. */
export const ITEM = ["--ref", "--repo", "--repo-dir", "--run-id"];

export function parseSelectOptions(
  original: readonly string[],
  trailingHelp = false,
): {
  flags: Flags;
  excluded: string[];
} & Pick<SelectArgs, "paths" | "clock" | "ledger"> {
  const args = trailingHelp ? original.slice(0, -1) : original;
  if (blankPathOption(args, ["--assets", "--plan", "--ledger"]))
    deferNow("an empty path needs Python");
  const { rest: argv, paths, clock, ledger, missing } = splitSelectArgs(args, EXTENDED_SELECT);
  const extended = argv.some((arg) => EXTRA_OPTIONS.has(arg.split("=", 1)[0] ?? ""));
  const excluded: string[] = [];
  const flags = parseFlags(
    extended ? EXTENDED_SELECT : SELECT,
    argv,
    new Map([["--exclude-provider", excluded]]),
    { original, trailingHelp },
  );
  if (missing !== undefined) usageError(SELECT, missing);
  if (trailingHelp) return { flags, excluded, paths, clock, ledger };
  if (extended && !flags.has("--override") && !flags.has("--reason"))
    requireExtendedForm(flags, paths);
  // Python reads Review-skip from the cwd policy unless a target checkout (`--repo-dir`) with a
  // review target (`--base`/`--head`/`--final-review`) sets `_target_policy`, and repeats
  // `--ledger` in a final review's commands.
  if (
    paths.length > 0 &&
    ((flags.has("--repo-dir") &&
      (flags.has("--base") || flags.has("--head") || flags.has("--final-review"))) ||
      text(flags, "--role") === "orchestrator" ||
      (!flags.has("--override") && specialImplementer(flags)))
  )
    deferNow("--paths needs Python");
  requireUnrepeatedFiles(flags, ledger);
  return { flags, excluded, paths, clock, ledger };
}

/** Python repeats `--catalog` and `--ledger` in the commands a review range prints. */
function requireUnrepeatedFiles(flags: Flags, ledger: string | undefined): void {
  if (!["--base", "--head", "--final-review"].some((name) => flags.has(name))) return;
  if (ledger !== undefined) deferNow("--ledger needs Python");
  if (flags.has("--catalog")) deferNow("--catalog with a review range needs Python");
}

function requireExtendedForm(flags: Flags, paths: readonly string[]): void {
  // These options have no effect before ranking. Afterwards, only the ordinary,
  // untracked path can prove a preference fallback or a below-tier choice is unused.
  if (
    paths.length > 0 ||
    !flags.has("--available") ||
    text(flags, "--available").startsWith("@") ||
    specialImplementer(flags) ||
    [
      ...ITEM,
      "--ui",
      "--phase",
      "--current",
      "--rubric",
      "--base",
      "--head",
      "--final-review",
    ].some((name) => flags.has(name))
  )
    deferNow("flag needs argparse");
}

const overrideSpelling = pythonRegex(String.raw`^[ -~]*:[ -~]*@[ -~]*\Z`);

export type SelectOverride = {
  provider: string;
  model: string;
  effort: string;
  reason: string;
  implicit: boolean;
};

const OVERRIDE_EXCLUDED = [
  "--plan",
  "--repo",
  "--repo-dir",
  "--base",
  "--head",
  "--final-review",
  "--phase",
  "--current",
  "--coordination",
  "--ui",
  "--full",
  "--fail-on-low",
  "--below-tier",
  "--fallback",
  "--prefer-family",
];

/** Validated override arguments for the tracked selection path, else `undefined`. */
export function trackedOverride(flags: Flags): SelectOverride | undefined {
  if (!flags.has("--override") || !flags.has("--reason")) return undefined;
  const raw = text(flags, "--override");
  const reason = strip(text(flags, "--reason"));
  const parsed =
    overrideSpelling.test(raw) &&
    !raw.includes(",") &&
    raw.indexOf("@") === raw.lastIndexOf("@") &&
    raw.indexOf(":") <= raw.indexOf("@")
      ? parseRung(raw)
      : undefined;
  const available = text(flags, "--available");
  const implicit = !flags.has("--available");
  const reviewer =
    ["", "reviewer"].includes(text(flags, "--role")) && !!text(flags, "--implementer");
  if (
    parsed === undefined ||
    reason === "" ||
    (!trackedForm(flags) && !(reviewer && !implicit)) ||
    text(flags, "--ref").trim() === "" ||
    text(flags, "--complexity") === "" ||
    text(flags, "--risk") === "" ||
    (!implicit && available === "") ||
    OVERRIDE_EXCLUDED.some((name) => flags.has(name))
  )
    return undefined;
  return { ...parsed, reason, implicit };
}

/** The override checks before selection history, ranking, or a receipt write. */
export function selectOverrideRefusal(flags: Flags, env: RoutingEnv): RoutingResult | undefined {
  const raw = text(flags, "--override");
  const reason = strip(text(flags, "--reason"));
  if (
    flags.has("--override") &&
    (!overrideSpelling.test(raw) ||
      raw.includes(",") ||
      raw.indexOf("@") !== raw.lastIndexOf("@") ||
      raw.indexOf(":") > raw.indexOf("@") ||
      parseRung(raw) === undefined)
  )
    deferNow("flag needs argparse");

  const message =
    !flags.has("--override") || reason === ""
      ? "rerun select with both --override P:M@E and a non-blank --reason TEXT, or omit both"
      : flags.has("--phase")
        ? "rerun select without --phase and --current to record a new dispatch override"
        : undefined;
  if (message === undefined && trackedOverride(flags) !== undefined) return undefined;
  // An eligible override carries receipt metadata. File/cache discovery and checkout
  // selectors can also change what Python says before it validates the override.
  const available = text(flags, "--available");
  if (
    message === undefined ||
    available.startsWith("@") ||
    ["--plan", "--repo", "--repo-dir", "--base", "--head", "--final-review"].some((name) =>
      flags.has(name),
    )
  )
    return deferNow("flag needs argparse");
  const pairs = offeredPairs(available);
  if (pairs.length === 0) return deferNow("flag needs argparse");

  requirePlainPath(env);
  if (assetsPresent(env)) {
    requireRefusalHost(env, pairs, { select: true, pausedRef: text(flags, "--ref") });
  } else {
    requireEmptySandbox(env);
    requireReadablePolicy(env.repoRoot || env.cwd);
  }
  return handled(1, [action(message)]);
}

export function selectEnvironment(
  { flags, clock, ledger }: ReturnType<typeof parseSelectOptions>,
  host: RoutingEnv,
): RoutingEnv {
  const assetsPath = text(flags, "--assets");
  const other = alternates(
    text(flags, "--catalog"),
    text(flags, "--plans-dir"),
    host.cwd,
    assetsPath || host.assetsPath,
  );
  // One literal in declaration order: scriptc fixes the key order of this type.
  const env: RoutingEnv = {
    cwd: host.cwd,
    assetsPath: assetsPath || host.assetsPath,
    repoRoot: host.repoRoot,
    env: host.env,
    selectHooks: host.selectHooks,
    selectCapture: host.selectCapture,
    lockMeter: host.lockMeter,
    catalogPath: other.catalogPath,
    plansDir: other.plansDir,
    ledgerPath: ledger,
    clock,
    lockBudget: host.lockBudget,
  };
  if (assetsPath === "." || assetsPath.endsWith("/.")) deferNow("assets path form");
  if (assetsPath) requirePlainPath(env);
  // A plan or an override is resolved against the usual folder here; Python may look elsewhere.
  if (
    other.plansDir !== undefined &&
    (["--plan", "--override", "--reason"].some((name) => flags.has(name)) ||
      text(flags, "--available").startsWith("@"))
  )
    deferNow("--plans-dir needs Python");
  // Discovery capture and its cache read the shipped catalog.
  if (other.catalogPath !== undefined && !flags.has("--available") && !flags.has("--override"))
    deferNow("--catalog needs explicit offers");
  return env;
}

export function selectAvailable(flags: Flags): string | undefined {
  if (flags.has("--available")) return text(flags, "--available");
  const override = trackedOverride(flags);
  return override === undefined ? undefined : override.provider + ":" + override.model;
}
