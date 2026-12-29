// Revalidate the admitted policy and checkout before each landing effect.
import { parseYaml } from "../../../core/entry.ts";
import type { YamlMap, YamlValue } from "../../../core/entry.ts";
import { asciiDigits } from "../../../core/yaml.ts";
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

/** The text of each number, by the mapping or list that holds it and its key or index. */
type Numbers = WeakMap<object, Map<string, string>>;

/** Python's loader reads `2` as an int and `2.0` as a float, and `policy_revision` hashes them
 * apart, as it does `0.0` and `-0.0`; an int keeps every digit. */
function numberText(raw: string): string {
  const digits = asciiDigits(raw);
  if (!digits.includes(".")) return `i${BigInt(digits).toString()}`;
  const value = Number(digits);
  return Object.is(value, -0) ? "f-0" : `f${String(value)}`;
}

/** One text per value, equal only for equal values: mappings by sorted key, as `sort_keys`. */
function canonical(value: YamlValue | undefined, numbers: Numbers): string {
  if (value === undefined) return "-";
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  const slots = numbers.get(value);
  const inner = (key: string, item: YamlValue | undefined): string => {
    if (typeof item !== "number") return canonical(item, numbers);
    const text = slots?.get(key);
    if (text === undefined) throw new Error("a number without its literal");
    return text;
  };
  if (Array.isArray(value)) return `[${value.map((item, i) => inner(String(i), item)).join(",")}]`;
  const keys = [...value.keys()].sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${inner(key, value.get(key))}`).join(",")}}`;
}

/** The values of `text`'s assets land-check reads, read as Python's loader reads them; undefined
 * when the text is not a mapping. `policy_revision` drops a top-level null. */
function landingView(text: string): string | undefined {
  const numbers: Numbers = new WeakMap();
  const numberSlot = (parent: object, key: string, raw: string) => {
    const slots = numbers.get(parent) ?? new Map<string, string>();
    slots.set(key, numberText(raw));
    numbers.set(parent, slots);
  };
  try {
    const assets = parseYaml(text, { pythonNumerals: true, numberSlot });
    if (assets !== null && !(assets instanceof Map)) return undefined;
    const policy: YamlMap = new Map();
    if (assets !== null) {
      for (const key of assets.keys()) {
        const value = assets.get(key) ?? null;
        if (key !== "updated" && key !== "followups" && value !== null) policy.set(key, value);
      }
      numbers.set(policy, numbers.get(assets) ?? new Map<string, string>());
    }
    return canonical(policy, numbers);
  } catch {
    return undefined;
  }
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

const matchesView = (view: string | undefined, again: string): boolean =>
  view !== undefined && landingView(again) === view;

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
