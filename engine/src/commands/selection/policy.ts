import { readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import {
  policyDecision,
  preference,
  type FieldCheck,
  type Policy,
  type YamlMap,
  type YamlValue,
} from "../../core/entry.ts";
import { splitLines } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { Defer, loadCatalog, resolveImplementer } from "../../reviewer-selection/entry.ts";
import { checkoutRoot, parseJson, readAssets, readPolicy } from "./io.ts";
import { parseField } from "./policy-fields.ts";
import { assetsFile, harnessView, regularFile } from "./severity.ts";
import {
  action,
  deferNow,
  flagText,
  guarded,
  handled,
  readFlags,
  wholeNumber,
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

/** `_selected_repo_policy`: the directory's policy, else the checkout root's. */
function selectedPolicy(dir: string, full: boolean): [string, Policy] {
  const load = (at: string): Policy => {
    const check: FieldCheck = (key, value) => parseField(key, value, at).errors;
    return readPolicy(at, check, false, full);
  };
  let selected = dir;
  let policy = load(dir);
  if (!policy.found && realpathSync(checkoutRoot(dir)) !== realpathSync(dir)) {
    selected = checkoutRoot(dir);
    policy = load(selected);
  }
  if (policy.errors.some((error) => error.startsWith("cannot read ")))
    deferNow("unreadable policy text is Python's");
  return [selected, policy];
}

const CATALOG = new URL("../../../../skills/agent-orchestration/catalog.yaml", import.meta.url);
const REFRESH = ["refresh_tokens", "refresh_percent"] as const;

/**
 * The YAML reader folds `2.0` into the integer 2, which Python refuses. Every line naming `key`
 * must therefore spell a plain integer or word (or nothing, when the value is not a number).
 */
function plainValue(path: string, key: string, value: unknown): void {
  if (value === undefined) return;
  const optional = typeof value === "number" ? "" : "?";
  const plain = pythonRegex(
    String.raw`^[ \t]*(?:- )?${key}:(?:[ \t]+(?:[0-9]+|[A-Za-z]+))${optional}[ \t]*(?:#.*)?\Z`,
  );
  const lines = splitLines(readFileSync(path, "utf8"));
  if (lines.some((line) => line.includes(key) && !plain.test(line))) deferNow("number spelling");
}

const positive = (value: unknown): value is number => Number.isInteger(value) && Number(value) > 0;

/** `context_window` of `--context-model` in the bundled and local catalog. */
function modelWindow(model: string, assetsPath: string): YamlValue | undefined {
  try {
    const local = join(dirname(assetsPath), "catalog.local.yaml");
    const present = regularFile(local);
    const found = resolveImplementer(loadCatalog(CATALOG.pathname, assetsPath), model);
    const window = found?.get("context_window");
    if (present) plainValue(local, "context_window", window);
    return window;
  } catch (error) {
    if (error instanceof Defer) deferNow(error.message);
    throw error;
  }
}

type Layer = Map<string, unknown>;

/** The policy `Context` options, and the valid `context.*` preferences with their warnings. */
function thresholds(policy: Policy, path: string, env: SelectionEnv): [Layer[], string[]] {
  if (policy.invalidFields.has("Context")) deferNow("context policy warning");
  const raw = policy.fields.get("Context");
  const project: Layer = new Map(
    raw === undefined ? [] : Object.entries(parseJson(raw) as Record<string, unknown>),
  );
  const { view } = harnessView(readAssets(path), env);
  const local: Layer = new Map();
  const warnings: string[] = [];
  for (const key of REFRESH) {
    const value = preference(view, "context." + key);
    if (value === undefined) continue;
    plainValue(path, key, value);
    const valid = positive(value) && (key === "refresh_tokens" || value <= 100);
    if (value === null || valid) local.set(key, value);
    else if (key !== "refresh_tokens" || value !== "auto")
      warnings.push(`warn: invalid context.${key} in assets; check it with orch.py check`);
  }
  return [[project, local], warnings];
}

/** `_context_refresh_action`: compare observed input tokens with the effective threshold. */
function contextRefresh(
  flags: ReturnType<typeof readFlags>,
  dir: string,
  env: SelectionEnv,
): SelectionResult {
  const input = wholeNumber(String(flags.get("--context-tokens")));
  const given = flags.get("--context-window");
  let window: YamlValue | undefined = given === undefined ? undefined : wholeNumber(String(given));
  if (input < 0 || (window !== undefined && Number(window) <= 0))
    return handled(1, [
      action("pass a non-negative input-token count and a positive context-window size"),
    ]);
  const [, policy] = selectedPolicy(dir, false);
  const path = assetsFile(flags, env);
  const [layers, warnings] = thresholds(policy, path, env);
  const [key, value] = layers
    .flatMap((layer) => REFRESH.filter((k) => layer.has(k)).map((k) => [k, layer.get(k)] as const))
    .at(0) ?? ["refresh_percent", 75];
  const answer = (text: string) => handled(0, [...warnings, action(text)]);
  if (value === null)
    return answer("keep context (token threshold disabled; refresh on harness signals)");
  let threshold = Number(value);
  if (key === "refresh_percent") {
    const model = flagText(flags, "--context-model", "");
    if (window === undefined && model !== "") window = modelWindow(model, path);
    if (!positive(window))
      return answer(
        "keep context (unknown window; pass --context-window or refresh on harness signals)",
      );
    const scaled = window * threshold + 99;
    if (!Number.isSafeInteger(scaled)) deferNow("window size");
    threshold = Math.floor(scaled / 100);
  }
  if (!Number.isSafeInteger(threshold)) deferNow("threshold size");
  return answer(
    input >= threshold
      ? `refresh context (reached ${threshold} input tokens)`
      : `keep context (below ${threshold} input tokens)`,
  );
}

/** Flag combinations argparse rejects, and option-like values it reads differently. */
function contextFlags(flags: ReturnType<typeof readFlags>, argv: readonly string[]): void {
  const model = argv.indexOf("--context-model");
  if (model >= 0 && argv[model + 1]?.startsWith("-") === true) deferNow("flag value");
  if (flags.has("--context-window") && flags.has("--context-model")) deferNow("exclusive flags");
  if (flags.has("--context-window")) wholeNumber(String(flags.get("--context-window")));
  if (flags.has("--context-tokens") && (flags.has("--check") || flags.has("--review-required")))
    deferNow("exclusive modes");
}

// The engine's git keeps only some `GIT_*` variables and Python's keeps all of them, so any
// other than these may pick another repository root.
const HARMLESS_GIT = pythonRegex(
  String.raw`^GIT_(?:EDITOR|SEQUENCE_EDITOR|PAGER|ASKPASS|TERMINAL_PROMPT|MERGE_AUTOEDIT|AUTHOR_\w+|COMMITTER_\w+)\Z`,
);

/** Inputs that can steer Python to another repository than the engine's. */
function steeringInputs(flags: ReturnType<typeof readFlags>, env: SelectionEnv): void {
  const steering = (name: string) => name.startsWith("GIT_") && !HARMLESS_GIT.test(name);
  if (Object.keys(env.env ?? process.env).some(steering)) deferNow("GIT_* variables set");
  if (String(flags.get("--repo") ?? "").startsWith("-")) deferNow("option-like value");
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
      [
        "--repo",
        "--assets",
        "--review-required",
        "--context-tokens",
        "--context-window",
        "--context-model",
      ],
      ["--full", "--check"],
    );
    const names = argv.filter((t) => t.startsWith("--")).map((t) => t.split("=", 1).join(""));
    if (new Set(names).size !== names.length) deferNow("repeated flag");
    const requirement = flags.get("--review-required");
    if (requirement !== undefined && requirement !== "yes" && requirement !== "no")
      deferNow("argparse choice");
    if (requirement !== undefined && flags.has("--check")) deferNow("exclusive modes");
    if ([...flags.values()].includes("")) deferNow("empty value");
    contextFlags(flags, argv);
    steeringInputs(flags, env);
    const given = flagText(flags, "--repo", "");
    const start = given === "" ? checkoutRoot(env.cwd) : resolve(env.cwd, given);
    if (statSync(start, { throwIfNoEntry: false })?.isDirectory() !== true)
      deferNow("--repo is not a directory");
    if (flags.has("--context-tokens")) return contextRefresh(flags, start, env);
    if (flags.has("--context-window") || flags.has("--context-model"))
      return handled(1, [action("use --context-window or --context-model with --context-tokens")]);
    const full = flags.has("--full");
    const assets = readAssets(assetsFile(flags, env));
    const [dir, policy] = selectedPolicy(start, full);
    if (flags.has("--check")) checkOnly(policy, assets);
    if (typeof requirement === "string") return publishMode(policy, requirement, full);
    if (!policy.found) return handled(0, [policyDecision(policy, "").line]);
    const fields = [...policy.fields].flatMap(([key, raw]) => fieldLines(key, raw, dir, full));
    const [code, rest] = report(policy, full);
    return handled(code, [`policy: ${policy.source}`, ...fields, ...rest]);
  });
}
