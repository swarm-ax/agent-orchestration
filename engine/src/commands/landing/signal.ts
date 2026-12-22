// The review signal land-check verifies and the attestation that proves it (cases L2.1-L2.8).
import { preference } from "../../core/assets.ts";
import type { YamlMap } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { Defer, isAscii } from "../review/report-text.ts";
import { landCheckCommand, optStr } from "./command.ts";
import type { LandArgs } from "./command.ts";
import { forgeRef } from "./forge-item.ts";
import type { ForgeRange, Json, JsonObject, LandingAdapter, Prepared } from "./ports.ts";
import { HOLD, hold, LandingError } from "./stop.ts";
import type { LandingStop } from "./stop.ts";

/** The parsed target policy (`loaded["parsed"]`): typed values by field name. */
export type PolicyFields = { readonly [field: string]: Json };

const STATUS_PREFIX = "status:review/cross-family/";
const STATUS_TEMPLATE = STATUS_PREFIX + "<PR>";
const PRINTABLE = pythonRegex(String.raw`^[\x20-\x7e]+\Z`);
const PR_NUMBER = pythonRegex(String.raw`^[1-9][0-9]*\Z`);

/** `_review_signal`; non-ASCII names defer to Python's `str.isprintable` and `str.strip`. */
export function reviewSignal(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  if (value.startsWith(STATUS_PREFIX) || value.includes("<PR>"))
    return value === STATUS_TEMPLATE ? value : undefined;
  if (value === "none") return value;
  const colon = value.indexOf(":");
  const kind = colon < 0 ? value : value.slice(0, colon);
  const name = colon < 0 ? "" : value.slice(colon + 1);
  if ((kind !== "status" && kind !== "label") || name === "") return undefined;
  if (!isAscii(name)) throw new Defer("non-ASCII signal name");
  return PRINTABLE.test(name) && !name.startsWith(" ") && !name.endsWith(" ") ? value : undefined;
}

export const isStatusSignal = (signal: string): boolean => signal.startsWith(STATUS_PREFIX);

/** `status_refresh`. */
export function statusRefresh(replay: LandArgs): string {
  const given = optStr(replay, "attestation");
  const path = given === undefined || given === "" ? "review-attestation.json" : given;
  const command = landCheckCommand(replay, ["--attestation", path], ["attestation"]);
  return `${HOLD}refresh the live review status and attestation through the trusted process and run ${command}`;
}

const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * `_read_review_attestation`: `readJson` expands `~` and throws when the file is unreadable or not JSON,
 * which reads as no attestation. A `Defer` (a path only Python can expand, or an attestation only Python
 * reads exactly) and a `TypeError` propagate.
 */
export function readReviewAttestation(
  a: LandArgs,
  readJson: (path: string) => unknown,
): JsonObject {
  const path = optStr(a, "attestation");
  if (path === undefined || path === "") return {};
  try {
    const value = readJson(path);
    if (!isObject(value)) return {};
    requireExact(value);
    return value;
  } catch (error) {
    if (error instanceof TypeError || error instanceof Defer) throw error;
    return {};
  }
}

const COORDINATES = [
  "repo",
  "target",
  "base",
  "base_ref",
  "head",
  "merge_queue",
  "linked_issues",
  "draft",
];

const isNumeric = (value: Json): value is boolean | number =>
  typeof value === "boolean" || typeof value === "number";

/** JSON nested deeper than this defers long before the stack runs out. */
const MAX_DEPTH = 100;

/**
 * Defers on a value only Python reads exactly: a number past 2**53 - 1 that `JSON.parse` may have
 * rounded, an infinity or NaN (`json.loads` keeps them all), or nesting past `MAX_DEPTH`.
 */
function requireExact(value: Json, depth = 0): void {
  if (depth > MAX_DEPTH) throw new Defer(`JSON nested more than ${MAX_DEPTH} levels`);
  if (typeof value === "number" && !(Math.abs(value) <= Number.MAX_SAFE_INTEGER))
    throw new Defer("a JSON number JSON.parse may have rounded");
  if (Array.isArray(value))
    for (const entry of value as readonly Json[]) requireExact(entry, depth + 1);
  else if (typeof value === "object" && value !== null) {
    const object = value as JsonObject;
    for (const key of Object.keys(object)) requireExact(object[key] ?? null, depth + 1);
  }
}

/** Python `==` on JSON values: `True == 1 == 1.0`, `False == 0`, and dicts in any key order. */
export function pyEquals(left: Json, right: Json): boolean {
  requireExact(left);
  requireExact(right);
  return equal(left, right);
}

function equal(left: Json, right: Json): boolean {
  if (isNumeric(left)) return isNumeric(right) && Number(left) === Number(right);
  if (typeof left !== "object" || left === null || typeof right !== "object" || right === null)
    return left === right;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right)) return false;
    const [xs, ys] = [left as readonly Json[], right as readonly Json[]];
    return xs.length === ys.length && xs.every((value, index) => equal(value, ys[index] ?? null));
  }
  const [mine, theirs] = [left as JsonObject, right as JsonObject];
  const keys = Object.keys(mine);
  if (keys.length !== Object.keys(theirs).length) return false;
  return keys.every(
    (key) => Object.hasOwn(theirs, key) && equal(mine[key] ?? null, theirs[key] ?? null),
  );
}

/** `_same_forge_range`: the range and the queue, issue and draft facts an effect depends on. */
export const sameForgeRange = (left: ForgeRange, right: ForgeRange): boolean =>
  COORDINATES.every((key) =>
    pyEquals(left[key as keyof ForgeRange] ?? null, right[key as keyof ForgeRange] ?? null),
  );

export type SignalInput = {
  readonly a: LandArgs;
  readonly replay: LandArgs;
  readonly assets: YamlMap;
  readonly policy: PolicyFields;
  readonly prepared: Prepared | null;
  readonly adapter: LandingAdapter | null;
  readonly readJson: (path: string) => unknown;
};
export type Signal = {
  readonly signal: string;
  readonly attestation: JsonObject;
  readonly adapterAttestation: JsonObject | null;
};

function attested(
  input: SignalInput,
  signal: string,
  attestation: JsonObject,
): LandingStop | undefined {
  if (attestation["signal"] !== signal)
    return hold(
      "adapter-attestation",
      HOLD +
        "supply a current review attestation for the configured signal to the trusted executable adapter",
    );
  try {
    const target = optStr(input.a, "target") ?? "";
    const state = (input.adapter as LandingAdapter).read(target, attestation);
    if (!sameForgeRange(state, (input.prepared as Prepared).state))
      throw new LandingError(
        "forge range changed while verifying the live review attestation; rerun land-check",
      );
  } catch (error) {
    if (!(error instanceof LandingError)) throw error;
    return isStatusSignal(signal)
      ? hold("signal-status", statusRefresh(input.replay))
      : hold("forge-attestation", HOLD + error.message);
  }
  return undefined;
}

/** L2.1-L2.2: the configured signal, with the status template's PR number filled in. */
function configuredSignal(input: SignalInput): string | LandingStop {
  const configured = preference(input.assets, "review.signal");
  const preferred = reviewSignal(configured === undefined ? "none" : configured);
  if (preferred === undefined)
    return hold("signal-policy", HOLD + "repair preferences.review.signal in assets.yaml");
  const declared = input.policy["Review-signal"];
  const signal = declared === undefined ? preferred : declared;
  if (typeof signal !== "string") throw new TypeError("the policy reader validates Review-signal");
  if (signal !== STATUS_TEMPLATE) return signal;
  const item = input.prepared?.item;
  if (item === undefined || !PR_NUMBER.test(item.itemId))
    return hold(
      "signal-target",
      HOLD +
        "pass --target HOST/REPO#NUMBER with a trusted --adapter or --forge-state and --write-receipt FILE",
    );
  return signal.replace("<PR>", item.itemId);
}

/** A status signal's attestation names it, the prepared head and the forge item. */
function attestsStatus(input: SignalInput, signal: string, attestation: JsonObject): boolean {
  const prepared = input.prepared as Prepared;
  return (
    attestation["signal"] === signal &&
    attestation["head"] === prepared.state.head &&
    attestation["target"] === forgeRef(prepared.item)
  );
}

/** `_live_signal`. */
export function liveSignal(input: SignalInput): Signal | LandingStop {
  const signal = configuredSignal(input);
  if (typeof signal !== "string") return signal;
  const adapter = optStr(input.a, "adapter");
  if (adapter === "github" && signal !== "none")
    return hold(
      "adapter-signal",
      HOLD +
        "use a trusted executable adapter or --forge-state process to verify the live review signal",
    );
  const attestation = signal === "none" ? {} : readReviewAttestation(input.a, input.readJson);
  if (isStatusSignal(signal) && !attestsStatus(input, signal, attestation))
    return hold("signal-status", statusRefresh(input.replay));
  const adapterAttestation =
    adapter !== undefined && adapter !== "" && signal !== "none" ? attestation : null;
  const held =
    adapterAttestation === null ? undefined : attested(input, signal, adapterAttestation);
  return held ?? { signal, attestation, adapterAttestation };
}
