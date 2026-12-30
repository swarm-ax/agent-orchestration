import { dirname, join, resolve } from "node:path";

import { policyDecision, type Policy, type YamlValue, type YamlMap } from "../../core/entry.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { readRegularFile, existsSync, realpathSync, statSync } from "../../regular-file.ts";
import {
  catalogScalar,
  Defer,
  loadCatalog,
  resolveImplementer,
} from "../../reviewer-selection/entry.ts";
import { checkoutRoot, parseJson, readAssets, readPolicy, skillFile } from "./io.ts";
import { contextPreferences, kindOf, orchCommand, retroPreferences } from "./policy-check.ts";
import {
  activationNotice,
  compatibilityWarnings,
  contextPolicyFields,
  automaticRiskGlobs,
  typedPolicy,
  type Field,
  type RiskField,
} from "./policy-diagnostics.ts";
import { assetsFile, regularFile } from "./severity.ts";
import {
  action,
  deferNow,
  flagText,
  guardedUtf8,
  handled,
  modelledText,
  readFlags,
  wholeNumber,
  type SelectionEnv,
  type SelectionResult,
  utf8,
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

function fieldLines(key: string, raw: string, field: Field | undefined, full: boolean): string[] {
  const list = field?.list;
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
function repairCommand(dir: string, explicit?: string): string {
  return orchCommand(
    ...(explicit !== undefined && explicit !== "" ? ["--harness", explicit] : []),
    "policy",
    "--check",
    "--repo",
    dir,
  );
}

function report(
  policy: Policy,
  command: string,
  full: boolean,
  risk?: RiskField,
): [number, string[]] {
  const lines = [
    ...capped(
      policy.warnings.map((text) => "warn: " + text),
      full,
    ),
    ...capped(
      policy.errors.map((text) => "error: " + text),
      full,
    ),
  ];
  if (risk !== undefined && risk.issues.length > 0) {
    lines.push(
      ...capped(
        risk.issues.map((text) => "error: " + text),
        full,
      ),
    );
    lines.push(...capped(risk.repairs, full).map(action));
    lines.push(
      action(
        "repair the policy globs: list the allowed characters instead of negated classes and use normalized repo-relative paths, then rerun policy --check",
      ),
    );
    return [1, lines];
  }
  if (policy.invalidFields.has("Retro.cap_exempt_severity"))
    return [
      1,
      [...lines, action(`fix Retro.cap_exempt_severity in ${policy.source} and run ${command}`)],
    ];
  const decision = policyDecision(policy, command);
  return [decision.ok ? 0 : 1, [...lines, decision.line]];
}

function publishMode(
  policy: Policy,
  command: string,
  requirement: string,
  full: boolean,
  notes: readonly string[],
  risk?: RiskField,
): SelectionResult {
  if (policy.invalidFields.has("Publish-mode")) deferNow("repair line names orch.py");
  const fallback = requirement === "yes" ? "ready+hold" : "queue-on-publish";
  let mode = policy.fields.get("Publish-mode") ?? fallback;
  const lines = [...notes];
  if (requirement === "yes" && mode === "queue-on-publish") {
    mode = "ready+hold";
    lines.push(
      "note: Publish-mode queue-on-publish overridden because review is required before merge",
    );
  }
  lines.push(`PUBLISH_MODE: ${mode}`);
  if (policy.errors.length === 0) return handled(0, lines);
  const [code, rest] = report(policy, command, full, risk);
  return handled(code, [...lines, ...rest]);
}

const retroBom = pythonRegex(String.raw`^\ufeff(?=(?:[-*] )?Retro:)`, "gm");

/** `_selected_repo_policy`: the directory's policy, else the checkout root's. */
function selectedPolicy(dir: string, full: boolean): [string, Policy] {
  const load = (at: string): Policy => {
    const texts = [at];
    const seen = (text: string) =>
      void texts.push(text.includes("\\u") ? "\0" : text.replaceAll(retroBom, ""));
    const policy = readPolicy(at, () => [], false, full, seen);
    modelledText(...texts);
    return policy;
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

const REFRESH: readonly string[] = ["refresh_tokens", "refresh_percent"];

const positive = (value: unknown): value is number =>
  Number.isInteger(value) && Number(value) > 0 && Number(value) <= 2 ** 31 - 1;

/** `context_window` of `--context-model` in the bundled and local catalog. */
function modelWindow(model: string, assetsPath: string): YamlValue | undefined {
  try {
    const local = join(dirname(assetsPath), "catalog.local.yaml");
    regularFile(local);
    const found = resolveImplementer(loadCatalog(skillFile("catalog.yaml"), assetsPath), model);
    const value =
      found === undefined
        ? undefined
        : catalogScalar(found, "context_window", found.get("context_window"));
    return typeof value === "number" ? value : undefined;
  } catch (error) {
    if (error instanceof Defer) deferNow(error.message);
    throw error;
  }
}

type Layer = Map<string, unknown>;

/** The policy `Context` options, and the valid `context.*` preferences with their warnings. */
function thresholds(policy: Policy, path: string, env: SelectionEnv): [Layer[], string[]] {
  const invalid = policy.invalidFields.has("Context");
  const raw = invalid ? undefined : policy.fields.get("Context");
  const project: Layer = new Map(
    raw === undefined ? [] : Object.entries(parseJson(raw) as Record<string, unknown>),
  );
  const local: Layer = new Map();
  const warnings = invalid
    ? ["warn: context policy unavailable; check it with orch.py policy --check"]
    : [];
  for (const [key, value, decimal] of contextPreferences(readAssets(path), env, REFRESH)) {
    if (value === undefined) continue;
    const valid = positive(value) && !decimal && (key === "refresh_tokens" || value <= 100);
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
  const [selected, policy] = selectedPolicy(dir, false);
  const unknown = contextPolicyFields(policy, selected);
  const notes = compatibilityWarnings(selected, policy, unknown, homeOf(env));
  const path = assetsFile(flags, env);
  const [layers, warnings] = thresholds(policy, path, env);
  const [key, value] = layers
    .flatMap((layer) => REFRESH.filter((k) => layer.has(k)).map((k) => [k, layer.get(k)] as const))
    .at(0) ?? ["refresh_percent", 75];
  const answer = (text: string) => handled(0, [...notes, ...warnings, action(text)]);
  if (value === null)
    return answer("keep context (token threshold disabled; refresh on harness signals)");
  let threshold = Number(value);
  if (key === "refresh_percent") {
    const model = flagText(flags, "--context-model", "");
    if (window === undefined && model !== "") window = modelWindow(model, path);
    if (window === undefined || (given === undefined && !positive(window)))
      return answer(
        "keep context (unknown window; pass --context-window or refresh on harness signals)",
      );
    const scaled = Number(window) * threshold + 99;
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

// Python refuses an integer of thousands of digits; 640 is the lowest limit it can be given.
const longNumber = pythonRegex("[0-9]{640}");

/** Python loads `catalog.local.yaml` before the policy, so one it may refuse is Python's. */
function requireCatalog(assetsPath: string): void {
  if (!existsSync(join(dirname(assetsPath), "catalog.local.yaml"))) return;
  const unproven = () => deferNow("local catalog needs Python");
  try {
    loadCatalog(skillFile("catalog.yaml"), assetsPath, (path) => {
      if (!statSync(path).isFile()) unproven();
      const text = utf8.decode(readRegularFile(path));
      modelledText(text);
      return longNumber.test(text) ? unproven() : text;
    });
  } catch {
    unproven();
  }
}

const oddRepo = pythonRegex(String.raw`^(?:~|//)`);
const HARNESS_VARS = ["AGENT_ORCHESTRATION_HARNESS", "T3CODE_THREAD_ID", "CODEX_THREAD_ID"];

/** Inputs Python may read otherwise, or that can steer it to another repository or harness. */
function steeringInputs(flags: ReturnType<typeof readFlags>, env: SelectionEnv): void {
  const host = env.env ?? process.env;
  const harness = HARNESS_VARS.map((name) => host[name] ?? "");
  // The start directory is made of the working directory and `--repo`, both checked here.
  modelledText(env.cwd, env.assetsPath, ...harness, ...[...flags.values()].map(String));
  const steering = (name: string) => name.startsWith("GIT_") && !HARMLESS_GIT.test(name);
  if (Object.keys(host).some(steering)) deferNow("GIT_* variables set");
  if (String(flags.get("--repo") ?? "").startsWith("-")) deferNow("option-like value");
}

const homeOf = (env: SelectionEnv): string | undefined => (env.env ?? process.env).HOME;

/** `orch.py policy`; a field or repair the port cannot reproduce exactly defers. */
export function runPolicy(
  argv: readonly string[],
  input: SelectionEnv,
  explicit?: string,
): SelectionResult {
  const harness = explicit?.trim() ?? "";
  const env =
    harness === ""
      ? input
      : { ...input, env: { ...input.env, AGENT_ORCHESTRATION_HARNESS: harness } };
  return guardedUtf8(env, () => {
    const args = argv.map((arg) =>
      arg === "--repo-dir" || arg.startsWith("--repo-dir=") ? "--repo" + arg.slice(10) : arg,
    );
    const flags = readFlags(
      args,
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
    const names = args.filter((t) => t.startsWith("--")).map((t) => t.split("=", 1).join(""));
    if (new Set(names).size !== names.length) deferNow("repeated flag");
    const requirement = flags.get("--review-required");
    if (requirement !== undefined && requirement !== "yes" && requirement !== "no")
      deferNow("argparse choice");
    if (requirement !== undefined && flags.has("--check")) deferNow("exclusive modes");
    if ([...flags.values()].includes("")) deferNow("empty value");
    contextFlags(flags, args);
    steeringInputs(flags, env);
    const given = flagText(flags, "--repo", "");
    // Python expands `~`, keeps a leading `//` and rebuilds a path whose `..` crosses a missing part.
    if (oddRepo.test(given)) deferNow("--repo spelling needs Python");
    const start = given === "" ? checkoutRoot(env.cwd) : resolve(env.cwd, given);
    const spelled = given.startsWith("/") ? given : `${env.cwd}/${given}`;
    if ([start, spelled].some((at) => kindOf(at) !== "directory"))
      deferNow("--repo is not a directory");
    if (flags.has("--context-tokens")) return contextRefresh(flags, start, env);
    if (flags.has("--context-window") || flags.has("--context-model"))
      return handled(1, [action("use --context-window or --context-model with --context-tokens")]);
    const full = flags.has("--full");
    const path = assetsFile(flags, env);
    const assets = readAssets(path);
    const check = flags.has("--check");
    if (check) {
      const written = flagText(flags, "--assets", env.assetsPath);
      const lines = retroPreferences(assets, path, written, env, explicit);
      if (lines.length > 0) return handled(1, lines);
    }
    requireCatalog(path);
    return showPolicy(start, path, full, check, requirement, assets, homeOf(env), explicit);
  });
}

function showPolicy(
  start: string,
  assetsPath: string,
  full: boolean,
  check: boolean,
  requirement: string | true | undefined,
  assets: YamlMap,
  home: string | undefined,
  explicit?: string,
): SelectionResult {
  const [dir, policy] = selectedPolicy(start, full);
  const { fields, risk, unknown } = typedPolicy(dir, policy, assetsPath, check);
  const notes = compatibilityWarnings(dir, policy, unknown, home);
  const command = repairCommand(dir, explicit);
  if (typeof requirement === "string")
    return publishMode(policy, command, requirement, full, notes, risk);
  if (!policy.found) return handled(0, [policyDecision(policy, "").line]);
  const lines = [
    ...notes,
    `policy: ${policy.source}`,
    ...(risk?.automatic === true ? activationNotice(assets) : []),
  ];
  for (const [key, raw] of Array.from(policy.fields)) {
    lines.push(...fieldLines(key, raw, fields.get(key), full));
    if (key === "High risk" && risk?.automatic === true) lines.push(...automaticRiskGlobs(full));
  }
  const [code, rest] = report(policy, command, full, risk);
  return handled(code, [...lines, ...rest]);
}
