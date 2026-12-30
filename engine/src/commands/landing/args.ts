// Flag combinations land-check refuses before it reads the checkout (cases L0.1, L1.1-L1.4).
import { createHash } from "node:crypto";

import { isMap } from "../review/projection.ts";
import { isCommitSha } from "../review/refs.ts";
import { Defer } from "../review/report-text.ts";
import { given, landCheckCommand, named, oneCall, optStr, type LandArgs } from "./command.ts";
import { floatRepr, PyFloat } from "./forge/py-json.ts";
import { planRefArgumentHold } from "./plan-ref.ts";
import type { Json } from "./ports.ts";
import { HOLD, hold, stop, type LandingStop } from "./stop.ts";

const SHORT: Readonly<Record<string, string>> = {
  '"': '\\"',
  "\\": "\\\\",
  "\b": "\\b",
  "\f": "\\f",
  "\n": "\\n",
  "\r": "\\r",
  "\t": "\\t",
};

/** Sort receipt keys and family names by Unicode scalar value, including prefix keys. */
export function codePointOrder(left: string, right: string): number {
  let i = 0;
  while (i < left.length && i < right.length) {
    const a = left.codePointAt(i) ?? 0;
    const b = right.codePointAt(i) ?? 0;
    if (a !== b) return a - b;
    i += a > 0xffff ? 2 : 1;
  }
  return left.length - right.length;
}

/** A `json.dumps` string with ASCII escapes. */
function dumpString(value: string): string {
  let out = '"';
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (SHORT[char] !== undefined) out += SHORT[char];
    else if (code >= 0x20 && code < 0x7f) out += char;
    else
      for (let at = 0; at < char.length; at++)
        out += "\\u" + char.charCodeAt(at).toString(16).padStart(4, "0");
  }
  return out + '"';
}

/** `json.dumps(value, sort_keys=True, separators=(",", ":"))` with ASCII escapes. */
function dumps(value: unknown): string {
  if (typeof value === "string") return dumpString(value);
  if (value instanceof PyFloat) {
    if (!Number.isFinite(value.value)) throw new Defer("float JSON");
    return floatRepr(value.value);
  }
  if (typeof value === "number") {
    if (Number.isSafeInteger(value)) return JSON.stringify(value);
    if (!Number.isFinite(value) || Number.isInteger(value)) throw new Defer("float JSON");
    return floatRepr(value);
  }
  if (Array.isArray(value)) return `[${value.map((entry: unknown) => dumps(entry)).join(",")}]`;
  if (!isMap(value)) return JSON.stringify(value);
  const keys = Object.keys(value).sort(codePointOrder);
  return `{${keys.map((key) => `${dumpString(key)}:${dumps(value[key] ?? null)}`).join(",")}}`;
}

type FingerprintValue =
  | Json
  | PyFloat
  | readonly FingerprintValue[]
  | { readonly [key: string]: FingerprintValue };

/** `_landing_fingerprint`. */
export const fingerprint = (value: FingerprintValue): string =>
  createHash("sha256").update(dumps(value)).digest("hex");

/** The `_Gate` id and item `_landing_inputs` opens for this invocation. */
export const gateKey = (a: LandArgs): { readonly id: string; readonly ref: unknown } => ({
  id: named(a, "operation") ? `land-check-${String(a["operation"])}` : "land-check",
  ref: named(a, "target") ? a["target"] : a["ref"],
});

/** `a._admission_path` for one-call landing: next to the real ledger path, keyed by the target. */
export const admissionPath = (a: LandArgs, ledgerRealpath: string): string =>
  `${ledgerRealpath}.landing-${fingerprint(optStr(a, "target") ?? null)}.json`;

/** L0.1: `--queue-confirmation` only resumes an executable-adapter merge receipt at a full head. */
export function queueConfirmationStop(a: LandArgs): LandingStop | undefined {
  if (!named(a, "queue_confirmation")) return undefined;
  const adapter = a["adapter"] ?? null;
  const valid =
    given(a, "receipt") &&
    a["operation"] === "merge" &&
    adapter !== null &&
    adapter !== "github" &&
    !given(a, "status") &&
    !given(a, "plan") &&
    isCommitSha(optStr(a, "head") ?? "");
  return valid
    ? undefined
    : stop(
        HOLD +
          "use --queue-confirmation with --adapter EXECUTABLE --receipt FILE --operation merge --head FULL_SHA as printed by queue recovery",
      );
}

/**
 * `receipt_preflight`: the separate preflight a one-call landing asks for. The admission path keeps
 * the target as given (`raw`), as `_landing_inputs` set it before `_prepare_landing` normalized it.
 */
export function receiptPreflight(
  a: LandArgs,
  ledgerRealpath: string,
  options: readonly string[],
  raw: LandArgs = a,
): string {
  const target = optStr(a, "target") ?? "";
  if (!target)
    return landCheckCommand(a, ["--plan"], ["operation", "adapter", "forge_state", "merge_method"]);
  const receipt = admissionPath(raw, ledgerRealpath).slice(0, -".json".length) + ".receipt.json";
  return landCheckCommand(
    a,
    [...options, "--ref", target, "--write-receipt", receipt],
    ["operation", "ref", "head", "base"],
  );
}

/** L1.1-L1.4, in `_landing_inputs` order. */
export function preflightArgumentsStop(
  a: LandArgs,
  ledgerRealpath: string,
  repoIsDirectory: boolean,
): LandingStop | undefined {
  const clear = optStr(a, "clear_followup");
  if (optStr(a, "entry") !== undefined && clear === undefined)
    return hold("followup-arguments", HOLD + "use --entry with --clear-followup");
  const invalidPlan = planRefArgumentHold(a);
  if (invalidPlan !== undefined) return hold("preflight", invalidPlan);
  if (oneCall(a) && clear !== undefined) {
    const entry = optStr(a, "entry") ?? "";
    const options = ["--clear-followup", clear, ...(entry ? ["--entry", entry] : [])];
    const recovery =
      given(a, "adapter") || given(a, "forge_state")
        ? receiptPreflight(a, ledgerRealpath, options)
        : landCheckCommand(a, options, ["operation", "target"]);
    const held = hold("followup-arguments", HOLD + "clear the follow-up in a separate preflight");
    return {
      rc: held.rc,
      action: held.action,
      recorded: held.recorded,
      lastReason: held.lastReason,
      recovery,
    };
  }
  if (clear !== undefined && named(a, "operation"))
    return hold(
      "followup-arguments",
      HOLD + "clear a stale follow-up during preflight before consuming a receipt",
    );
  if (!repoIsDirectory)
    return hold("checkout-unreadable", HOLD + "pass a readable checkout with --repo-dir");
  return undefined;
}
