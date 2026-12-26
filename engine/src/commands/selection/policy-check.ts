// What `orch.py policy --check` verifies beyond a plain `policy`: the retro preferences of
// assets.yaml (`report_retro_cap_preferences`) and the links of free-text fields
// (`_check_policy_links`). Every repair of the assets structure keeps Python's wording: the port
// only proves that Python has none, and defers otherwise.
import { readFileSync, realpathSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

import { parseYaml, pyRepr, type YamlMap, type YamlValue } from "../../core/entry.ts";
import { splitLines } from "../../core/yaml.ts";
import { openThread } from "../../host/thread.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { shellQuote } from "../../supervision/text.ts";
import { asMap, regularFile } from "./severity.ts";
import { action, deferNow, type SelectionEnv } from "./types.ts";

const re = (source: string, flags = "") => pythonRegex(source, flags);
const link = re(String.raw`!?\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)`, "g");
const codeSpan = re("`[^`\n]*`", "g");
const elsewhere = re(String.raw`^(?:[A-Za-z][A-Za-z0-9+.-]*:|//)`);

/** The link's file part, percent-decoded as `urllib.parse.unquote` does. */
function linkedPath(target: string): string {
  const path = target.split("#", 1).join("");
  try {
    const decoded = path.includes("%") ? decodeURIComponent(path) : path;
    if (!decoded.includes("\0")) return decoded;
  } catch {
    // Python keeps or replaces what is not a valid UTF-8 escape.
  }
  return deferNow("link target needs Python");
}

/** `file` or `other` for a path that exists inside `root` once its symlinks are followed. */
function insideKind(path: string, root: string): "file" | "other" | undefined {
  try {
    const kind = statSync(path).isFile() ? "file" : "other";
    return relative(root, realpathSync(path)).startsWith("..") ? undefined : kind;
  } catch {
    return undefined;
  }
}

/** The broken links of one free-text field of the policy of `dir`. */
export function linkErrors(key: string, text: string, dir: string): string[] {
  const root = realpathSync(dir);
  // A relative link starts at the policy file: `.agents/orchestration.md` wins over AGENTS.md.
  const agents = join(dir, ".agents");
  const own = statSync(join(agents, "orchestration.md"), { throwIfNoEntry: false });
  const base = own === undefined ? dir : agents;
  const errors: string[] = [];
  for (const match of text.replaceAll(codeSpan, "").matchAll(link)) {
    const target = match[1] ?? "";
    if (elsewhere.test(target)) continue;
    const path = linkedPath(target);
    const places = path.startsWith("/")
      ? [resolve(root, "." + path)]
      : [resolve(base, path), resolve(root, path)];
    // `resolve` drops a trailing slash, as Python's `normpath` does.
    const found = places.map((place) => insideKind(place, root));
    if (found.every((kind) => kind === undefined))
      errors.push(`${key}: broken link ${pyRepr(target)} (not found in repo)`);
    else if (path.split("/").at(-1) === "SKILL.md" && !found.includes("file"))
      errors.push(`${key}: linked SKILL.md does not exist: ${pyRepr(target)}`);
  }
  return errors;
}

export const orchCommand = (...words: string[]): string =>
  ["orch.py", ...words].map(shellQuote).join(" ");

/**
 * The YAML reader folds `2.0` into the integer 2, which Python refuses. Every line naming `key`
 * must therefore spell a plain integer or word (or nothing, when the value is not a number).
 */
export function plainValue(path: string, key: string, value: unknown): void {
  if (value === undefined) return;
  const optional = typeof value === "number" ? "" : "?";
  const plain = pythonRegex(
    String.raw`^[ \t]*(?:- )?${key}:(?:[ \t]+(?:[0-9]+|[A-Za-z]+))${optional}[ \t]*(?:#.*)?\Z`,
  );
  const lines = splitLines(readFileSync(path, "utf8"));
  if (lines.some((line) => line.includes(key) && !plain.test(line))) deferNow("number spelling");
}

// A tab indent, a line that opens with a flow map, tag or anchor, or the `:` of a split key: with
// a repeated key or a dropped line, all that Python's reader can diagnose.
const oddMarkup = re(String.raw`^(?: *\t|\s*(?:- +)*[:&!]|\s*\{)`);

/** Proves that Python's reader has no diagnostic, and lists the floats with an integral value. */
function plainMarkup(path: string): number[] {
  const floats: number[] = [];
  if (!regularFile(path)) return floats;
  const text = readFileSync(path, "utf8");
  const markup = () => deferNow("assets markup needs Python");
  if (splitLines(text).some((line) => oddMarkup.test(line))) markup();
  const number = (raw: string) => {
    if (raw.includes(".")) floats.push(Number(raw));
  };
  parseYaml(text, { discarded: markup, number });
  return floats;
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
const effortKey: Rule = (value) =>
  typeof value === "string" && value.trim() !== "" && pyRepr(value) === `'${value}'`;
const provider = shaped({
  service_tier: oneOf("default", "fast", "fast-when-approved"),
  effort_key: effortKey,
});

/**
 * `overlay_issues` finds nothing in the overlay of the current harness. Python refuses a float
 * interval, which the engine's reader folds into an integer, so one of `floats` is not proven.
 */
const plainOverlay = (ids: readonly YamlValue[], floats: readonly number[]): Rule =>
  shaped({
    providers: (value) =>
      isMap(value) && [...value].every(([id, item]) => ids.includes(id) && provider(item)),
    preferences: overlayPreferences,
    routines: shaped({
      tick: shaped({
        interval_minutes: (value) =>
          Number.isInteger(value) && Number(value) > 0 && !floats.includes(Number(value)),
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
  if (typeof value === "string") return retroWord(value);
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

const harnessId = re(String.raw`^[A-Za-z0-9][A-Za-z0-9._-]*\Z`);

/** `_retro_asset_structure` finds nothing to repair for `harness`. */
function plainStructure(
  assets: YamlMap,
  harness: string | undefined,
  floats: readonly number[],
): boolean {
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
  const ids = (Array.isArray(pools) ? pools : []).map((pool) => asMap(pool).get("id") ?? null);
  return harnessId.test(harness) && isMap(own) && plainScope(own) && plainOverlay(ids, floats)(own);
}

const RETRO_KEYS = [
  "advise_on_item_done",
  "advise_on_land",
  "bypass_severity",
  "cap_exempt_severity",
  "closed_dedup_days",
  "default_lane",
  "gate_manual_clear_ratio",
  "gate_min_resolved",
  "max_groups_per_day",
  "min_gap_hours",
  "reservation_hours",
  "upstream_auto",
  "upstream_new_cap_per_day",
];
const CAP_EXEMPT = ["off", "critical", "high"];
const LANES = ["direct", "reviewed-pr", "owner-decision"];
const ascii = re(String.raw`^[ -~]*\Z`);

/** `_report_retro_preferences`: an optional error line and the repair, or nothing. */
function retroRepair(scope: YamlMap, space: string): string[] {
  const retro = asMap(scope.get("preferences")).get("retro") ?? null;
  if (retro === null) return [];
  if (!isMap(retro)) return [`write ${space} as a map`];
  const unknown = [...retro.keys()].filter((key) => !RETRO_KEYS.includes(key));
  if (unknown.length > 0) {
    if (!unknown.every((key) => ascii.test(key))) deferNow("retro key spelling needs Python");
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
): string[] {
  const floats = plainMarkup(file);
  let harness: string | undefined;
  if (assets.has("harnesses")) {
    if (env.env === undefined) deferNow("harness preference overlays");
    harness = openThread({ cwd: env.cwd, assetsPath: env.assetsPath, env: env.env }).harness;
  }
  if (!plainStructure(assets, harness, floats)) deferNow("assets structure needs Python");
  const own = asMap(asMap(assets.get("harnesses")).get(harness ?? ""));
  const base = retroRepair(assets, "preferences.retro");
  const lines =
    base.length > 0 ? base : retroRepair(own, `harnesses.${harness ?? ""}.preferences.retro`);
  const repair = lines.pop();
  if (repair === undefined) return [];
  const rerun = orchCommand("check", "--assets", written);
  return [...lines, action(`${repair} in ${written} and run ${rerun}`)];
}
