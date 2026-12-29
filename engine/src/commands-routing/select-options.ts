import { blankPathOption } from "../commands/shared/blank-path.ts";
import { strip } from "../core/yaml.ts";
import { pythonRegex } from "../parity/regex.ts";
import { parseFlags, text, type Flags, type Spec } from "./argv.ts";
import { assetsPresent, requireReadablePolicy } from "./assets-shape.ts";
import {
  offeredPairs,
  parseRung,
  requireEmptySandbox,
  specialImplementer,
  trackedForm,
} from "./inputs.ts";
import { requirePlainPath } from "./quiet-state.ts";
import { requireRefusalHost } from "./real-host.ts";
import { action, deferNow, handled, type RoutingEnv, type RoutingResult } from "./types.ts";

const ROLES = ["implementer", "reviewer", "orchestrator"];

export const SELECT: Spec = {
  command: "select",
  usage: "usage: orch.py select [options] [--repo-dir DIR]",
  valued: {
    "--assets": null,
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

export function parseSelectOptions(args: readonly string[]): {
  flags: Flags;
  excluded: string[];
  paths: string[];
} {
  if (blankPathOption(args, ["--assets"])) deferNow("an empty path needs Python");
  // Only the trailing nargs="+" form on a reviewer override is modelled.
  const start = args.indexOf("--paths");
  const argv = start < 0 ? args : args.slice(0, start);
  const paths = start < 0 ? [] : args.slice(start + 1);
  if (start >= 0) {
    if (!paths.length || paths.some((path) => !plainPath.test(path)))
      deferNow("flag needs argparse");
  }
  const extended = argv.some((arg) => EXTRA_OPTIONS.has(arg.split("=", 1)[0] ?? ""));
  const excluded: string[] = [];
  const flags = parseFlags(
    extended ? EXTENDED_SELECT : SELECT,
    argv,
    new Map([["--exclude-provider", excluded]]),
  );
  if (extended && !flags.has("--override") && !flags.has("--reason")) requireExtendedForm(flags);
  if (start >= 0 && (!flags.has("--override") || !text(flags, "--implementer")))
    deferNow("flag needs argparse");
  return { flags, excluded, paths };
}

function requireExtendedForm(flags: Flags): void {
  // These options have no effect before ranking. Afterwards, only the ordinary,
  // untracked path can prove a preference fallback or a below-tier choice is unused.
  if (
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

const plainPath = pythonRegex(String.raw`^[a-zA-Z0-9_][a-zA-Z0-9_./-]*[a-zA-Z0-9_]\Z`);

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
    available.startsWith("@") ||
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

export function selectEnvironment(flags: Flags, host: RoutingEnv): RoutingEnv {
  const assetsPath = text(flags, "--assets");
  const env = assetsPath ? { ...host, assetsPath } : host;
  if (assetsPath === "." || assetsPath.endsWith("/.")) deferNow("assets path form");
  if (assetsPath) requirePlainPath(env);
  return env;
}

/** The role's own refusals, in `_eval_selection`'s order: the error line and the next step. */
export function roleRefusal(flags: Flags, effective: string): [string, string] | undefined {
  const role = text(flags, "--role");
  const implementer = text(flags, "--implementer");
  if (role === "orchestrator") {
    if (implementer !== "")
      return [
        "error: --implementer cannot be used with --role orchestrator",
        "fix select arguments (drop --implementer for --role orchestrator) and rerun select",
      ];
    if (text(flags, "--coordination") === "")
      return [
        "error: --coordination 0|1|2 is required for --role orchestrator",
        "fix --coordination (0|1|2 required for --role orchestrator) and rerun select",
      ];
    return undefined;
  }
  if (role === "implementer" && implementer !== "")
    return [
      "error: --implementer cannot be used with --role implementer",
      "fix select arguments (use --role reviewer with --implementer, or drop --implementer) and rerun select",
    ];
  if (role === "reviewer" && implementer === "")
    return [
      "error: --implementer is required for --role reviewer",
      "fix --implementer (required for --role reviewer) and rerun select",
    ];
  if (text(flags, "--complexity") === "" || text(flags, "--risk") === "")
    return [
      `error: --complexity and --risk are required for --role ${effective}`,
      `fill --complexity and --risk from classify for --role ${effective}, then rerun select`,
    ];
  return undefined;
}

export function selectAvailable(flags: Flags): string | undefined {
  if (flags.has("--available")) return text(flags, "--available");
  const override = trackedOverride(flags);
  return override === undefined ? undefined : override.provider + ":" + override.model;
}
