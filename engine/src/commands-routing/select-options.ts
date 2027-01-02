import { blankPathOption } from "../commands/shared/blank-path.ts";
import { strip } from "../core/yaml.ts";
import { pythonRegex } from "../parity/regex.ts";
import { parseFlags, text, usageError, type Flags, type Spec } from "./argv.ts";
import { assetsPresent, requirePlainPolicy, requireReadablePolicy } from "./assets-shape.ts";
import {
  offeredPairs,
  parseRung,
  requireEmptySandbox,
  specialImplementer,
  trackedForm,
} from "./inputs.ts";
import { requireRefusalHost } from "./real-host.ts";
import { splitSelectArgs, type SelectArgs } from "./select-argv.ts";
import { hasReviewRange, queryFiles, requirePlainPath } from "./select-query-files.ts";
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

/** A reviewer or orchestrator ranking with no item, where Python never reads `--ui`. */
export function uiIgnored(flags: Flags): boolean {
  if (ITEM.some((name) => flags.has(name))) return false;
  const role = text(flags, "--role");
  return role === "orchestrator" || text(flags, "--implementer") !== "";
}

function catalogRecording(flags: Flags): boolean {
  return ["--catalog", "--run-id", "--ref"].every((key) => flags.has(key));
}

function pathsNeedPython(flags: Flags, paths: readonly string[]): boolean {
  if (paths.length === 0) return false;
  if (flags.has("--repo-dir") && hasReviewRange(flags)) return true;
  if (text(flags, "--role") === "orchestrator") return true;
  return (
    !flags.has("--override") &&
    (specialImplementer(flags) || flags.has("--surface-rule") || flags.has("--prefer-family"))
  );
}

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
    { original, trailingHelp, missing },
  );
  if (missing !== undefined) usageError(SELECT, missing);
  if (trailingHelp) return { flags, excluded, paths, clock, ledger };
  if (extended && !flags.has("--override") && !flags.has("--reason"))
    requireExtendedForm(flags, paths);
  // Python reads Review-skip from the cwd policy unless a target checkout (`--repo-dir`) with a
  // review target (`--base`/`--head`/`--final-review`) sets `_target_policy`, and repeats
  // `--ledger` in a final review's commands.
  if (pathsNeedPython(flags, paths)) deferNow("--paths needs Python");
  if (ledger !== undefined && !catalogRecording(flags) && hasReviewRange(flags))
    deferNow("--ledger needs Python");
  return { flags, excluded, paths, clock, ledger };
}

const FULL_OPTIONS = [
  "--full",
  "--available",
  "--role",
  "--risk",
  "--complexity",
  "--implementer",
  "--assets",
  "--now",
];

export function requireFullQuery(flags: Flags, env: RoutingEnv): void {
  if (
    !["implementer", "reviewer"].includes(text(flags, "--role")) ||
    text(flags, "--risk") === "high" ||
    [...flags.keys()].some((key) => !FULL_OPTIONS.includes(key)) ||
    env.queryFiles !== undefined ||
    env.ledgerPath !== undefined
  )
    deferNow("flag needs argparse");
  requirePlainPolicy(env.repoRoot || env.cwd);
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
  // One literal in declaration order: scriptc fixes the key order of this type.
  const env: RoutingEnv = {
    cwd: host.cwd,
    assetsPath: assetsPath || host.assetsPath,
    repoRoot: host.repoRoot,
    env: host.env,
    selectHooks: host.selectHooks,
    selectCapture: host.selectCapture,
    lockMeter: host.lockMeter,
    queryFiles: queryFiles(flags, host.cwd, assetsPath || host.assetsPath),
    ledgerPath: ledger,
    clock,
    lockBudget: host.lockBudget,
  };
  if (assetsPath === "." || assetsPath.endsWith("/.")) deferNow("assets path form");
  if (assetsPath) requirePlainPath(env);
  return env;
}

export function selectAvailable(flags: Flags): string | undefined {
  if (flags.has("--available")) return text(flags, "--available");
  const override = trackedOverride(flags);
  return override === undefined ? undefined : override.provider + ":" + override.model;
}

const localQuery = pythonRegex(String.raw`^[a-zA-Z][a-zA-Z0-9_.-]{0,62}\Z`);
const shared = ["--ref", "--assets", "--available", "--role", "--complexity", "--risk"];
const coordinator = [...shared, "--coordination", "--current", "--phase", "--surface-rule"];
const worker = [...shared, "--plan"];

export function queryForm(
  flags: Flags,
  env: RoutingEnv,
): "plan" | "ladder" | "defaults" | undefined {
  const role = text(flags, "--role");
  const ref = text(flags, "--ref");
  if (!localQuery.test(ref) || ref.endsWith("-") || !env.repoRoot) return;
  const orch = role === "orchestrator";
  if (![...flags.keys()].every((key) => (orch ? coordinator : worker).includes(key))) return;
  if (!flags.has("--available") || text(flags, "--available").startsWith("@")) return;
  if (orch) return flags.has("--coordination") ? "ladder" : undefined;
  if (role !== "" && role !== "implementer") return;
  if (!flags.has("--complexity") || !flags.has("--risk")) return;
  if (flags.has("--plan")) return !flags.has("--role") ? "plan" : undefined;
  return assetsPresent(env) ? undefined : "defaults";
}
