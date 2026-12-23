import { realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";

import { policyDecision, type FieldCheck, type Policy, type YamlMap } from "../../core/entry.ts";
import { checkoutRoot, readAssets, readPolicy } from "./io.ts";
import { parseField } from "./policy-fields.ts";
import {
  deferNow,
  flagText,
  guarded,
  handled,
  readFlags,
  type SelectionEnv,
  type SelectionResult,
} from "./types.ts";

const LIST_CAP = 10;
const more = (count: number): string => `… ${count} more (rerun with --full)`;
const capped = (items: readonly string[], full: boolean): string[] =>
  full || items.length <= LIST_CAP
    ? [...items]
    : [...items.slice(0, LIST_CAP), more(items.length - LIST_CAP)];

/** `_cap_inline_list`: at most CAP items and about 240 characters. */
function inline(key: string, items: readonly string[]): string {
  const shown: string[] = [];
  for (const item of items.slice(0, LIST_CAP)) {
    const used = shown.reduce((sum, text) => sum + Array.from(text).length + 2, 0);
    if (shown.length > 0 && used + Array.from(item).length + key.length + 2 > 240) break;
    shown.push(item);
  }
  const rest = items.length - shown.length;
  return `${key}: ${shown.join("; ")}` + (rest > 0 ? `; ${more(rest)}` : "");
}

function fieldLines(key: string, raw: string, dir: string, full: boolean): string[] {
  const list = parseField(key, raw, dir).list;
  const items = list?.[full ? 1 : 0] ?? [];
  if (items.length > 0)
    return full
      ? [`${key} (${items.length}):`, ...items.map((item) => "  " + item)]
      : [inline(key, items)];
  const points = Array.from(raw);
  return [
    `${key}: ${full || points.length <= 220 ? raw : points.slice(0, 200).join("").trimEnd() + " … (rerun with --full)"}`,
  ];
}

/** `_report_policy_result`: warnings, errors and the final line. */
function report(policy: Policy, full: boolean): [number, string[]] {
  // Those repairs name an orch.py command line, which only Python knows.
  if (["Publish-mode", "Retro"].some((key) => policy.invalidFields.has(key)))
    deferNow("repair line names orch.py");
  const decision = policyDecision(policy, "");
  const lines = [
    ...capped(
      policy.warnings.map((text) => "warn: " + text),
      full,
    ),
    ...capped(
      policy.errors.map((text) => "error: " + text),
      full,
    ),
    decision.line,
  ];
  return [decision.ok ? 0 : 1, lines];
}

function publishMode(policy: Policy, requirement: string, full: boolean): SelectionResult {
  if (policy.invalidFields.has("Publish-mode")) deferNow("repair line names orch.py");
  const fallback = requirement === "yes" ? "ready+hold" : "queue-on-publish";
  let mode = policy.fields.get("Publish-mode") ?? fallback;
  const lines: string[] = [];
  if (requirement === "yes" && mode === "queue-on-publish") {
    mode = "ready+hold";
    lines.push(
      "note: Publish-mode queue-on-publish overridden because review is required before merge",
    );
  }
  lines.push(`PUBLISH_MODE: ${mode}`);
  if (policy.errors.length === 0) return handled(0, lines);
  const [code, rest] = report(policy, full);
  return handled(code, [...lines, ...rest]);
}

/** `--check` also verifies links and retro preferences; both stay Python's when present. */
function checkOnly(policy: Policy, assets: YamlMap): void {
  const preferences = assets.get("preferences");
  const retro = preferences instanceof Map ? preferences.has("retro") : preferences !== undefined;
  const linked = [...policy.fields.values()].some((value) => value.includes("]("));
  if (retro || linked || assets.has("harnesses")) deferNow("check verification");
}

/** `orch.py policy`; a field or repair the port cannot reproduce exactly defers. */
export function runPolicy(argv: readonly string[], env: SelectionEnv): SelectionResult {
  return guarded(() => {
    const flags = readFlags(
      argv,
      ["--repo", "--assets", "--review-required"],
      ["--full", "--check"],
    );
    const names = argv.filter((t) => t.startsWith("--")).map((t) => t.split("=", 1).join(""));
    if (new Set(names).size !== names.length) deferNow("repeated flag");
    const requirement = flags.get("--review-required");
    if (requirement !== undefined && requirement !== "yes" && requirement !== "no")
      deferNow("argparse choice");
    if (requirement !== undefined && flags.has("--check")) deferNow("exclusive modes");
    const given = flagText(flags, "--repo", "");
    let dir = given === "" ? checkoutRoot(env.cwd) : resolve(env.cwd, given);
    if (statSync(dir, { throwIfNoEntry: false })?.isDirectory() !== true)
      deferNow("--repo is not a directory");
    const full = flags.has("--full");
    const assets = readAssets(resolve(env.cwd, flagText(flags, "--assets", env.assetsPath)));
    const check: FieldCheck = (key, value) => parseField(key, value, dir).errors;
    let policy = readPolicy(dir, check, false, full);
    if (!policy.found && realpathSync(checkoutRoot(dir)) !== realpathSync(dir)) {
      dir = checkoutRoot(dir);
      policy = readPolicy(dir, check, false, full);
    }
    if (policy.errors.some((error) => error.startsWith("cannot read ")))
      deferNow("unreadable policy text is Python's");
    if (flags.has("--check")) checkOnly(policy, assets);
    if (typeof requirement === "string") return publishMode(policy, requirement, full);
    if (!policy.found) return handled(0, [policyDecision(policy, "").line]);
    const fields = [...policy.fields].flatMap(([key, raw]) => fieldLines(key, raw, dir, full));
    const [code, rest] = report(policy, full);
    return handled(code, [`policy: ${policy.source}`, ...fields, ...rest]);
  });
}
