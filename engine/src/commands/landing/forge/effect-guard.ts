// Revalidate the admitted policy and checkout before each landing effect.
import { parseYaml } from "../../../core/entry.ts";
import type { YamlMap, YamlValue } from "../../../core/entry.ts";
import { pythonRegex } from "../../../parity/regex.ts";
import { optStr } from "../command.ts";
import type { LandArgs } from "../command.ts";
import { PyValueError } from "./errors.ts";
import type { PyObject } from "./py-json.ts";

/** The `ValueError` `validate_effect` raises when the range drifted after admission. */
export const IDENTITY_CHANGED =
  "identity evidence changed before admission; repeat the original command";

/** The assets text land-check decided from, and the same file read again before the effect. */
export interface DecidedAssets {
  readonly decided: string;
  /** Reads the file's text as land-check read it; throws when it cannot. */
  readonly read: (a: LandArgs) => string;
}

/** One text per value, equal only for equal values: mappings by sorted key, as `sort_keys`;
 * `numbers` learns whether one was a number. */
function canonical(value: YamlValue | undefined, numbers: { seen: boolean }): string {
  if (value === undefined) return "-";
  if (typeof value === "number") numbers.seen = true;
  if (typeof value === "number") return `n${String(value)}`;
  const inner = (item: YamlValue | undefined) => canonical(item, numbers);
  if (Array.isArray(value)) return `[${value.map(inner).join(",")}]`;
  if (!(value instanceof Map)) return JSON.stringify(value);
  const keys = [...value.keys()].sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${inner(value.get(key))}`).join(",")}}`;
}

/** The values of `text`'s assets land-check reads, read as Python's loader reads them, with
 * whether one is a number; undefined when the text is not a mapping. `policy_revision` drops a
 * top-level null. */
function landingView(text: string): { view: string; numbers: boolean } | undefined {
  let assets: YamlValue;
  try {
    assets = parseYaml(text, { pythonNumerals: true });
  } catch {
    return undefined;
  }
  if (assets !== null && !(assets instanceof Map)) return undefined;
  let map: YamlMap = new Map();
  if (assets instanceof Map) map = assets;
  const numbers = { seen: false };
  const policy: YamlMap = new Map();
  for (const key of map.keys()) {
    const value = map.get(key);
    if (key !== "updated" && key !== "followups" && value !== null && value !== undefined)
      policy.set(key, value);
  }
  const view = canonical(policy, numbers);
  return { view, numbers: numbers.seen };
}

const HEADER = pythonRegex(String.raw`^(?:#[^\r\x85\u2028\u2029]*|version:[ ]*[0-9]+)?\Z`);
const STAMP = pythonRegex(
  String.raw`^updated:[ ]+(?:[0-9][0-9T:.+Z-]*|"[0-9T:.+Z-]+")(?:[ ]+#[^\r\x85\u2028\u2029]*)?\Z`,
);

function withoutStamp(source: string): string {
  const lines = source.split("\n");
  const at = lines.findIndex((line) => !HEADER.test(line));
  return lines.filter((line, index) => index !== at || !STAMP.test(line)).join("\n");
}

export const sameLandingAssets = (decided: string, now: string): boolean =>
  withoutStamp(decided) === withoutStamp(now);

// The engine reads 2 and 2.0 alike. Python's policy revision distinguishes
// them, so equality after parsing alone cannot approve a numeric change.
function matchesView(view: ReturnType<typeof landingView>, again: string): boolean {
  if (view === undefined || view.numbers) return false;
  return landingView(again)?.view === view.view;
}

export function sameLandingPolicy(decided: string, again: string): boolean {
  return sameLandingAssets(decided, again) || matchesView(landingView(decided), again);
}

const text = (a: LandArgs, name: string): string => optStr(a, name) ?? "";

/** `validate_effect(core, live=live)` for the land-check run parsed as `a`, read once as `Change`
 * reads it: `raw` is the target, else the ref, and without one Python returns at once. */
export function effectGuard(a: LandArgs, assets: DecidedAssets): (live: PyObject | null) => void {
  const args = { ...a };
  const target = text(args, "target");
  const raw = target === "" ? text(args, "ref") : target;
  const head = text(args, "head");
  // Read once: a seam whose `decided` reads the file again must not move the decision.
  const decided = assets.decided;
  const view = landingView(decided);
  return (live) => {
    if (raw === "") return;
    // `request.supplied_head and live.get("head") != request.supplied_head`.
    if (head !== "" && live !== null && live.get("head") !== head)
      throw new PyValueError(IDENTITY_CHANGED);
    // `policy != state.effects["policy"]`, for the values land-check decided from.
    let again: string;
    try {
      again = assets.read(args);
    } catch {
      throw new PyValueError(IDENTITY_CHANGED);
    }
    if (again !== decided && !matchesView(view, again)) throw new PyValueError(IDENTITY_CHANGED);
  };
}
