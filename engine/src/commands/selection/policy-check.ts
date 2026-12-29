// What `orch.py policy --check` verifies beyond a plain `policy`: the retro preferences of
// assets.yaml (`report_retro_cap_preferences`), and the links in policy-links.ts. Every repair of
// the assets structure keeps Python's wording: the port only proves that Python has none.

import { preference, pyRepr, type YamlMap, type YamlValue } from "../../core/entry.ts";
import { HARNESS_ID, modelledText } from "../../host/text.ts";
import { openThread } from "../../host/thread.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { readRegularFile } from "../../regular-file.ts";
import { shellQuote } from "../../supervision/text.ts";
import { assetDiagnostics, decimalTickInterval, type Diagnostic } from "./policy-asset-layout.ts";
import { asMap, commentLine, harnessView, regularFile } from "./severity.ts";
import { action, deferNow, type SelectionEnv } from "./types.ts";

export { contextPreferences } from "./policy-asset-layout.ts";
export { kindOf, linkErrors } from "./policy-links.ts";

export const orchCommand = (...words: string[]): string =>
  ["orch.py", ...words].map(shellQuote).join(" ");

const layoutWhitespace = pythonRegex(String.raw`^\ufeff|\r(?=\n)|\t`, "g");

function assetLayout(path: string): Diagnostic[] {
  if (!regularFile(path)) return [];
  const text = readRegularFile(path, "utf8");
  modelledText(text.replaceAll(commentLine, "").replaceAll(layoutWhitespace, " "));
  return assetDiagnostics(text);
}

type Rule = (value: YamlValue) => boolean;
const isMap = (value: YamlValue | undefined): value is YamlMap => value instanceof Map;
const oneOf =
  (...names: string[]): Rule =>
  (value) =>
    typeof value === "string" && names.includes(value);
/** A map with no other key than `rules`, each value passing its own. */
const shaped =
  (rules: Record<string, Rule>): Rule =>
  (value) =>
    isMap(value) &&
    [...value].every(([key, item]) => Object.hasOwn(rules, key) && rules[key]?.(item) === true);

const isRetroKey = (key: string): boolean =>
  ["retro", "retros", "cap_exempt_severity"].includes(key) || key.startsWith("retro.");

/** A scope of assets.yaml with its retro settings, if any, under `preferences.retro`. */
function plainScope(scope: YamlMap): boolean {
  const preferences = scope.get("preferences") ?? null;
  return (
    (preferences === null || isMap(preferences)) &&
    !scope.has("preference") &&
    ![...scope.keys()].some(isRetroKey) &&
    ![...asMap(preferences).keys()].some((key) => key !== "retro" && isRetroKey(key))
  );
}

const overlayPreferences: Rule = (value) => {
  if (!isMap(value)) return false;
  if (["models", "approved_emergency", "approved_fast"].some((key) => value.has(key))) return false;
  if (!value.has("review")) return true;
  const review = value.get("review");
  const cross = asMap(review).get("cross_family_high_risk");
  return isMap(review) && [undefined, true, false, "strict"].some((choice) => choice === cross);
};
const effortKey: Rule = (value) => typeof value === "string" && value.trim() !== "";
const provider = shaped({
  service_tier: oneOf("default", "fast", "fast-when-approved"),
  effort_key: effortKey,
});

/** The accepted keys of the current harness overlay. */
const plainOverlay = (ids: readonly YamlValue[]): Rule =>
  shaped({
    providers: (value) =>
      isMap(value) && [...value].every(([id, item]) => ids.includes(id) && provider(item)),
    preferences: overlayPreferences,
    routines: shaped({
      tick: shaped({
        interval_minutes: (value) => Number.isInteger(value) && Number(value) > 0,
      }),
    }),
    adapters: shaped({
      snapshot: oneOf("codex", "t3"),
      dispatch: oneOf("t3", "claude", "codex", "normalized"),
    }),
    discovery_command: () => true,
    discovery_profile: () => true,
  });

const retroWord = (word: string): boolean =>
  word === "<<" || word.startsWith("*") || word.split(".").some(isRetroKey);
/** Whether a key, a text or an alias below `value` may be a retro setting. */
function mayHoldRetro(value: YamlValue): boolean {
  if (typeof value === "string") return value.startsWith("*");
  if (Array.isArray(value)) return value.some(mayHoldRetro);
  return [...asMap(value)].some(([key, item]) => retroWord(key) || mayHoldRetro(item));
}

/** Whether `value` names `harness` where Python wants it directly under `harnesses`. */
function holdsHarness(value: YamlValue, harness: string, top: boolean): boolean {
  if (Array.isArray(value)) return value.some((item) => holdsHarness(item, harness, top));
  return [...asMap(value)].some(([name, item]) => {
    const bare = name.startsWith("harnesses.") ? name.slice("harnesses.".length) : name;
    if (bare === harness && (top || bare !== name || mayHoldRetro(item))) return true;
    return bare.startsWith(harness + ".") || holdsHarness(item, harness, false);
  });
}

function subtree(assets: YamlValue, path: readonly string[]): YamlValue {
  let value = assets;
  for (const key of path)
    value = (Array.isArray(value) ? value[Number(key)] : asMap(value).get(key)) ?? null;
  return value;
}

const EQUIVALENT_INDENTATION = ["discarded line", "split key"];

function discardedKey(assets: YamlMap, path: readonly string[]): string {
  let value: YamlValue = assets;
  for (const key of path) {
    if (Array.isArray(value) && Number.isInteger(Number(key)) && Number(key) < value.length) {
      value = value[Number(key)] ?? null;
      continue;
    }
    const map = asMap(value);
    if (!map.has(key)) return key;
    value = map.get(key) ?? null;
  }
  return path.at(-1) ?? "";
}

function ambiguousHarness(harness: string, discarded: string, raw: boolean): boolean {
  const name = Array.from(harness, (char) =>
    ".*+?^${}()|[]\\".includes(char) ? "\\" + char : char,
  ).join("");
  const root = String.raw`(?:harnesses\.)?${name}`;
  const field = "(?:preferences|retro|retros|cap_exempt_severity)";
  const lead = String.raw`(?:^|[\[{,]\s*|-\s+)`;
  const traits = String.raw`(?:(?:&\S+|!\S*)\s+)*["']?`;
  return raw
    ? pythonRegex(
        String.raw`${lead}(?:\?\s+)?${traits}${root}(?:["']?\s*:|\.${field}\b)|${lead}\?\s+${traits}${root}["']?(?:\s*(?::|$))`,
      ).test(discarded)
    : pythonRegex(
        String.raw`^(?:-\s*|[\[{]\s*)*["']?${root}(?:["']?$|\.${field}(?:\.|["']?$))`,
      ).test(discarded);
}

function containsRetro(value: YamlValue): boolean {
  return Array.isArray(value)
    ? value.some(containsRetro)
    : [...asMap(value)].some(([key, item]) => isRetroKey(key) || containsRetro(item));
}

function relevantPath([key, ...parts]: readonly string[]): boolean {
  return (
    key === undefined ||
    key === "preference" ||
    isRetroKey(key) ||
    (key === "preferences" && (parts.length === 0 || parts.some(isRetroKey)))
  );
}

function checkInactive(
  path: readonly string[],
  assets: YamlMap,
  indentation: boolean,
  ambiguous: boolean,
  harness: string,
): boolean {
  const name = path[1] ?? "";
  return (
    indentation &&
    (ambiguous ||
      name === "preferences" ||
      isRetroKey(name) ||
      !isMap(subtree(assets, path.slice(0, 2))) ||
      path.slice(2).includes(harness))
  );
}

function layoutSubject(
  path: readonly string[],
  assets: YamlMap,
  label: string,
  field: readonly string[],
): boolean {
  if (path.length === 1 && path[0] === "harnesses") return true;
  if (relevantPath(field)) return true;
  if (label === "unsupported flow map") return containsRetro(subtree(assets, path.slice(0, -1)));
  return (
    label === "invalid indentation" &&
    (path.some(isRetroKey) || containsRetro(subtree(assets, path)))
  );
}

function diagnosticRepair(
  { issue, path }: Diagnostic,
  assets: YamlMap,
  harness: string,
): string | undefined {
  const raw = EQUIVALENT_INDENTATION.includes(issue);
  const label = raw ? "invalid indentation" : issue;
  const overlay = path[0] === "harnesses" && path.length > 1;
  const active = overlay && path[1] === harness;
  const indentation = label === "invalid indentation";
  const discarded = raw ? path.slice(-1).join("") : discardedKey(assets, path);
  const ambiguous =
    indentation && overlay && harness !== "" && ambiguousHarness(harness, discarded, raw);
  if (issue === "split key" && !ambiguous && !(active && path.length > 2)) return undefined;
  if (overlay && !active && !checkInactive(path, assets, indentation, ambiguous, harness))
    return undefined;
  if (!active && !ambiguous && !layoutSubject(path, assets, label, overlay ? path.slice(2) : path))
    return undefined;
  const field =
    issue === "unsupported flow map"
      ? `${path.slice(0, -1).join(".")} at ${path.at(-1)}`
      : path.join(".");
  return `fix ${label} at ${field}`;
}

function layoutRepair(
  diagnostics: readonly Diagnostic[],
  assets: YamlMap,
  harness: string | undefined,
): string | undefined {
  for (const diagnostic of diagnostics) {
    const repair = diagnosticRepair(diagnostic, assets, harness ?? "");
    if (repair !== undefined) return repair;
  }
  return undefined;
}

/** `_retro_asset_structure` finds nothing to repair for `harness`. */
function plainStructure(assets: YamlMap, harness: string | undefined): boolean {
  const harnesses = assets.get("harnesses") ?? null;
  if (!plainScope(assets) || (harnesses !== null && !isMap(harnesses))) return false;
  if (harness === undefined || !assets.has("harnesses")) return true;
  const others = new Map(asMap(harnesses));
  const own = others.get(harness);
  others.delete(harness);
  if (assets.has(harness) || others.has("preferences")) return false;
  if (holdsHarness(others, harness, true)) return false;
  if ([...others.values()].some((scope) => holdsHarness(scope, harness, true))) return false;
  if (own === undefined) return true;
  const pools = assets.get("providers");
  const ids = (Array.isArray(pools) ? pools : [])
    .map((pool) => asMap(pool).get("id") ?? null)
    .filter((id) => id !== "");
  return (
    HARNESS_ID.test(harness) &&
    isMap(own) &&
    plainScope(own) &&
    plainOverlay(ids)(own) &&
    !decimalTickInterval(own)
  );
}

const RETRO_KEYS = (
  "advise_on_item_done|advise_on_land|bypass_severity|cap_exempt_severity|closed_dedup_days|" +
  "default_lane|gate_manual_clear_ratio|gate_min_resolved|max_groups_per_day|min_gap_hours|" +
  "reservation_hours|upstream_auto|upstream_new_cap_per_day"
).split("|");
const CAP_EXEMPT = ["off", "critical", "high"];
const LANES = ["direct", "reviewed-pr", "owner-decision"];

/** `_report_retro_preferences`: an optional error line and the repair, or nothing. */
function retroRepair(scope: YamlMap, space: string): string[] {
  const retro = asMap(scope.get("preferences")).get("retro") ?? null;
  if (retro === null) return [];
  if (!isMap(retro)) return [`write ${space} as a map`];
  const unknown = [...retro.keys()].filter((key) => !RETRO_KEYS.includes(key));
  if (unknown.length > 0) {
    const keys = unknown.map(pyRepr).toSorted().join(", ");
    return [
      `remove or correct unknown keys ${keys} in ${space} (valid keys: ${RETRO_KEYS.join(", ")})`,
    ];
  }
  const allowed = (key: string, choices: readonly string[]) =>
    !retro.has(key) || oneOf(...choices)(retro.get(key) ?? null);
  if (!allowed("cap_exempt_severity", CAP_EXEMPT)) {
    const field = `${space}.cap_exempt_severity`;
    const choices = CAP_EXEMPT.join(", ");
    return [`error: ${field}: expected ${choices}`, `set ${field} to one of ${choices}`];
  }
  return allowed("default_lane", LANES) ? [] : [`fix ${space}.default_lane`];
}

/**
 * What `--check` prints about the retro preferences in `assets`, empty when they are valid.
 * `file` is where they were read and `written` is that path as the repair names it.
 */
export function retroPreferences(
  assets: YamlMap,
  file: string,
  written: string,
  env: SelectionEnv,
  explicit?: string,
): string[] {
  const diagnostics = assetLayout(file);
  let harness: string | undefined;
  if (assets.has("harnesses")) {
    if (env.env === undefined) deferNow("harness preference overlays");
    harness = openThread({ cwd: env.cwd, assetsPath: env.assetsPath, env: env.env }).harness;
  }
  const structure = layoutRepair(diagnostics, assets, harness);
  if (structure === undefined && !plainStructure(assets, harness))
    deferNow("assets structure needs Python");
  const lines = structure === undefined ? retroRepair(assets, "preferences.retro") : [structure];
  if (lines.length === 0 && harness !== undefined) {
    const own = asMap(asMap(assets.get("harnesses")).get(harness));
    lines.push(...retroRepair(own, `harnesses.${harness}.preferences.retro`));
  }
  const repair = lines.pop();
  if (repair === undefined) return [];
  const rerun = orchCommand(
    ...(explicit !== undefined && explicit !== "" ? ["--harness", explicit] : []),
    "check",
    "--assets",
    written,
  );
  return [...lines, action(`${repair} in ${written} and run ${rerun}`)];
}

/** `warn_inactive`: `review` holds the policy's valid Review-options. */
export function activationNotice(
  assets: YamlMap,
  review: Record<string, unknown>,
  env: SelectionEnv,
): string[] {
  const { overlay, view } = harnessView(assets, env);
  const { harness } = openThread({ ...env, env: env.env ?? process.env });
  const key = "cross_family_high_risk";
  const known = (value: unknown) => typeof value === "boolean" || value === "strict";
  const own = asMap(overlay.get("review")).get(key);
  const scopes = new Map(Object.entries(review.by_harness ?? {}));
  const project = review[key];
  // A project requirement wins over a harness preference that turns it off.
  const scoped = own === false && (project === true || project === "strict") ? undefined : own;
  const requirement =
    (harness === undefined
      ? undefined
      : (scopes.get(harness) as typeof review | undefined)?.[key]) ??
    (known(scoped) ? scoped : undefined);
  const shared = preference(view, `review.${key}`);
  if ((requirement ?? project ?? (known(shared) ? shared : false)) !== false) return [];
  const scope = harness !== undefined && requirement === false ? `.by_harness.${harness}` : "";
  return [
    `warning: class:auto-activating needs review.${key}; set "${key}": true in Review-options${scope}`,
  ];
}
