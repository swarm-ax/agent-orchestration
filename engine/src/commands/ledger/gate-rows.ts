// Pure half of `orch_gate_state.py`: labels, digests, validation and rows; defers where unsure.
import { strip } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { cleanRef } from "../../projection/clean-ref.ts";
import { parseInstant } from "../../supervision/text.ts";
import { fingerprint } from "../landing/args.ts";
import { parseForgeItem } from "../landing/forge-item.ts";
import { isDict, isList, PyFloat } from "../landing/forge/py-json.ts";
import type { PyJson, PyObject } from "../landing/forge/py-json.ts";
import { deferNow } from "../shared/result.ts";
import { cleanNote } from "./note.ts";

export type Append = (row: Record<string, string>, companion?: Record<string, string>) => void;
const COMPONENT = "skill:agent-orchestration";
const PART = String.raw`[A-Za-z0-9_.~-]+`;
const QUALIFIED = pythonRegex(
  String.raw`^${PART}/${PART}(?:/${PART})*#([A-Za-z0-9][A-Za-z0-9_.:-]*)\Z`,
);
const PRINTABLE = pythonRegex(String.raw`^[ -~]*\Z`);
const NUMBER = pythonRegex(String.raw`^[1-9][0-9]*\Z`);
const SHORT_REF = pythonRegex(String.raw`^(?:PR-|#)[1-9][0-9]*\Z`, "i");
const SECRETISH = pythonRegex(
  String.raw`\b(?:gh[pousr]_|github_pat_|sk-|xox[abpr]-|AKIA)[A-Za-z0-9_-]{8,}|\b[A-Za-z0-9+/_=-]{40,}`,
);
const REPO_LABEL = pythonRegex(String.raw`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}\Z`);
const NAME = pythonRegex(String.raw`^[a-z][a-z0-9_-]*\Z`);
const ITEM_HASH = pythonRegex(String.raw`^item-[0-9a-f]{24}\Z`);
const DIGEST = pythonRegex(String.raw`^[0-9a-f]{64}\Z`);
const TOKEN = pythonRegex(String.raw`^[a-z0-9](?:[a-z0-9._/-]{0,158}[a-z0-9])?\Z`);

export function gateLabel(label: string | null): string {
  const value = strip(label ?? "");
  const item = parseForgeItem(value)?.itemId ?? QUALIFIED.exec(value)?.[1];
  const safe = item === undefined ? SHORT_REF.test(value) : NUMBER.test(item);
  if (safe && value.length <= 160 && !SECRETISH.test(value)) return value;
  return value === "" ? "unreferenced" : `item-${fingerprint(value).slice(0, 24)}`;
}

export const gateRepoLabel = (value: string): string =>
  REPO_LABEL.test(value) && !SECRETISH.test(value) ? value : gateLabel(value);

/** For `fingerprint`; a float defers, and without `numbers` any number (YAML folds `2.0` into 2). */
function plain(value: PyJson, numbers = true): unknown {
  if (value instanceof PyFloat || (!numbers && typeof value === "number"))
    return deferNow("gate digest of a number");
  if (isList(value)) return value.map((item) => plain(item, numbers));
  if (!isDict(value)) return value;
  return Object.fromEntries(
    Array.from(value.entries()).map(([key, item]) => [key, plain(item, numbers)]),
  );
}

export const gateDigest = (value: PyJson): string =>
  fingerprint(plain(value) as Parameters<typeof fingerprint>[0]);

export function gateFollowup(entry: PyObject): string {
  const keys = ["ref", "kind", "needs", "after", "on_recovery", "fail_on_low"];
  const fields = new Map(keys.map((key): [string, PyJson] => [key, entry.get(key) ?? null]));
  plain(fields, false);
  return gateDigest(fields);
}

export function validEntry(key: string, entry: PyJson): entry is PyObject {
  if (!isDict(entry)) return false;
  const [gate, ref, reason] = ["gate", "ref", "reason"].map((name) => entry.get(name));
  if (typeof gate !== "string" || typeof ref !== "string" || typeof reason !== "string")
    return false;
  const slash = ref.indexOf("/");
  const repo = slash < 0 ? ref : ref.slice(0, slash);
  const item = slash < 0 ? "" : ref.slice(slash + 1);
  const inputs = entry.get("inputs") ?? null;
  const followups = entry.get("followups");
  return (
    key === `${gate}:${ref}` &&
    NAME.test(gate) &&
    gateRepoLabel(repo) === repo &&
    (item === "unreferenced" || ITEM_HASH.test(item) || gateLabel(item) === item) &&
    NAME.test(reason) &&
    (inputs === null || typeof inputs === "string") &&
    isDict(entry.get("grants")) &&
    isList(followups) &&
    followups.every((value) => typeof value === "string" && DIGEST.test(value))
  );
}

const EXPECTED = pythonRegex(
  String.raw`^(?:review-(?:required|findings|followup-(?:ready|reset))|checks-pending|stale-base|target-tip-unknown)\Z`,
);

function frictionKind(gate: string, reason: string): string | undefined {
  if (gate === "review-round" && reason === "redesign") return "stop-and-redesign";
  if (gate === "review-round") return reason === "dirty-range" ? "rejection" : undefined;
  if (gate !== "land-check" && !gate.startsWith("land-check-")) return undefined;
  return EXPECTED.test(reason) ? undefined : "hold";
}

type Decision = { gate: string; ref: string; reason: string; ts: string };
/** `_append_gate`: the gate row and, for a tracked hold (`detail` given), its friction signal. */
export function appendGate(
  append: Append,
  decision: Decision,
  detail?: string,
  checkoutRef?: string,
): void {
  const { gate, ref, reason, ts } = decision;
  const row = { event: "gate", gate, ref, reason, ts, component: COMPONENT };
  const kind = detail === undefined ? undefined : frictionKind(gate, reason);
  if (kind === undefined) return append(row);
  if (!TOKEN.test(gate) || !TOKEN.test(reason)) deferNow("friction signature token");
  const signature = `${kind}:${gate}:${reason}`;
  const slash = ref.indexOf("/");
  const item = slash < 0 ? "" : ref.slice(slash + 1);
  const companion = {
    event: "friction",
    signature,
    source: gate,
    ts,
    repo: (slash < 0 ? ref : ref.slice(0, slash)) || "unknown",
    ref: item === checkoutRef ? item : (cleanRef(item) ?? gate),
    category: "unknown",
    severity: "P3",
    component: COMPONENT,
    note: signature,
  };
  if (detail !== undefined && detail !== "") {
    companion.note = `${signature}: ${detail}`;
    if (!PRINTABLE.test(companion.note)) deferNow("gate detail needs _clean_note");
    companion.note = cleanNote(companion.note).note;
  }
  append(row, companion);
}

export function holdDetail(gate: string, reason: string, action = ""): string {
  const told = reason === "preflight" || reason === "receipt-or-forge";
  if (!gate.startsWith("land-check") || !told) return "";
  const rest = action.startsWith("hold landing; ") ? action.slice(14) : action;
  return rest.split("; rerun with ")[0] ?? "";
}

const FRACTIONAL_OFFSET = pythonRegex(String.raw`[+-][0-9:]*[.,][0-9]*Z?\Z`);
export function instant(value: unknown): { micros: number; offset: boolean } | undefined {
  if (typeof value !== "string") return undefined;
  if (value.includes("W")) return deferNow("ISO week date");
  if (value.startsWith("0000")) return undefined;
  // Only the time holds an offset: the separator after the date may be a sign.
  const time = value.slice(value[4] === "-" ? 11 : 9);
  if (FRACTIONAL_OFFSET.test(time)) return deferNow("fractional offset");
  const parsed = parseInstant(value.replaceAll("Z", "+00:00"));
  // Past 2**53 microseconds (the year 2255) a wait would differ from Python's.
  if (parsed && !Number.isSafeInteger(parsed.micros)) return deferNow("instant past 2**53");
  return parsed;
}
