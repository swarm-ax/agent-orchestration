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

export function parseSelectOptions(argv: readonly string[]): { flags: Flags; excluded: string[] } {
  const extended = argv.some((arg) => EXTRA_OPTIONS.has(arg.split("=", 1)[0] ?? ""));
  const excluded: string[] = [];
  const flags = parseFlags(
    extended ? EXTENDED_SELECT : SELECT,
    argv,
    new Map([["--exclude-provider", excluded]]),
  );
  if (extended && !flags.has("--override") && !flags.has("--reason")) requireExtendedForm(flags);
  return { flags, excluded };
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

const overrideSpelling = pythonRegex(String.raw`^[ -~]*:[ -~]*@[ -~]*\Z`);

export type SelectOverride = { provider: string; model: string; effort: string; reason: string };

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
  "--surface-rule",
  "--prefer-family",
];

/** Validated override arguments for the tracked implementer path, else `undefined`. */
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
  if (
    parsed === undefined ||
    reason === "" ||
    !trackedForm(flags) ||
    text(flags, "--ref").trim() === "" ||
    text(flags, "--complexity") === "" ||
    text(flags, "--risk") === "" ||
    available === "" ||
    available.startsWith("@") ||
    OVERRIDE_EXCLUDED.some((name) => flags.has(name))
  )
    return undefined;
  return { ...parsed, reason };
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
