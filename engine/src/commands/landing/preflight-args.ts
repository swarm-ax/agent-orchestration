// `_prepare_landing`'s argument rules before the live range read (cases P1-P9a), and
// `normalize_canonical_target`. Python mutates the namespace; these return the changed copy.
import { pythonRegex } from "../../parity/regex.ts";
import { Defer } from "../review/report-text.ts";
import { receiptPreflight } from "./args.ts";
import { given, oneCall, optStr } from "./command.ts";
import type { LandArgs } from "./command.ts";
import { isReadError } from "./forge/errors.ts";
import type { JsonObject, PreflightFacts, Prepared, ReadJson } from "./ports.ts";
import { LandingError } from "./stop.ts";

const AUTHORITY = pythonRegex(String.raw`\A[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::[0-9]{1,5})?\Z`);
const PATH = pythonRegex(String.raw`\A[A-Za-z0-9_.~-]+(?:/[A-Za-z0-9_.~-]+)+\Z`);
const ITEM = pythonRegex(String.raw`\A[1-9][0-9]*\Z`);
const DIGITS = pythonRegex(String.raw`\A[0-9]+\Z`);
const ASCII = pythonRegex(String.raw`\A[\x00-\x7f]*\Z`);
const APPROVED = "supply an approved receipt from land-check --write-receipt";

/**
 * `_valid_authority`. A non-ASCII host defers: `str.lower` maps some of them to ASCII. The pattern
 * already refuses an empty name or one ending in a dot.
 */
export function validAuthority(host: string): string | null {
  if (!ASCII.test(host)) throw new Defer("non-ASCII forge host");
  const lowered = host.toLowerCase();
  if (!AUTHORITY.test(lowered) || lowered.includes("..")) return null;
  if (!lowered.includes(".") && !lowered.includes(":") && lowered !== "localhost") return null;
  const colon = lowered.indexOf(":");
  const port = colon < 0 ? "" : lowered.slice(colon + 1);
  if (port !== "" && (port.startsWith("0") || Number(port) > 65535)) return null;
  return lowered;
}

/**
 * `normalize_canonical_target`: the authority and `HOST/PATH#N`, or null. The three patterns refuse
 * what Python's `isprintable`, `@`, `://`, missing `#` and second-`#` checks refuse; non-ASCII text can only pass
 * through the host, which defers.
 */
export function normalizeCanonicalTarget(
  target: unknown,
): { readonly authority: string; readonly canonical: string } | null {
  if (typeof target !== "string") return null;
  const hash = target.indexOf("#");
  const item = target.slice(hash + 1);
  if (!ITEM.test(item)) return null;
  const repo = target.slice(0, hash);
  const slash = repo.indexOf("/");
  if (slash < 0) return null;
  const host = validAuthority(repo.slice(0, slash));
  const spelled = host === null ? null : validPath(repo.slice(slash + 1), host);
  if (host === null || spelled === null) return null;
  return { authority: host, canonical: `${host}/${spelled}#${item}` };
}

/** `_valid_path`: two or more path parts, no `.` or `..` part, no `.git`; GitHub's in lower case. */
export function validPath(path: string, host: string): string | null {
  if (!PATH.test(path) || path.endsWith(".git")) return null;
  if (path.split("/").some((part) => part === "." || part === "..")) return null;
  return host === "github.com" ? path.toLowerCase() : path;
}

/** P2: `not target.rsplit("#", 1)[1].isdecimal()`; a non-ASCII tail defers (Unicode decimals). */
function nonnumeric(target: string): boolean {
  const tail = target.slice(target.lastIndexOf("#") + 1);
  if (!ASCII.test(tail)) throw new Defer("non-ASCII target item");
  return !DIGITS.test(tail);
}

/** `os.path.commonpath((root, path)) == root` for absolute, normalized paths. */
export function inside(root: string, path: string): boolean {
  const parts = (text: string) => text.split("/").filter((part) => part !== "" && part !== ".");
  const [top, below] = [parts(root), parts(path)];
  return top.every((part, at) => part === below[at]);
}

/**
 * P9: the receipt `--receipt` names, read and shape-checked. A read error is an unreadable receipt,
 * as Python's `except (OSError, ValueError)` makes it; anything else, a `Defer` (a `~name` path, or a
 * `1.0` that Python reads as a float) included, goes through.
 */
function savedReceipt(a: LandArgs, readJson: ReadJson): JsonObject | null {
  if (!given(a, "receipt")) return null;
  let saved: unknown;
  try {
    saved = readJson(String(a["receipt"]));
  } catch (error) {
    if (!isReadError(error)) throw error;
    throw new LandingError(
      "restore a readable landing receipt or rerun land-check --write-receipt",
    );
  }
  if (typeof saved !== "object" || saved === null) throw new LandingError(APPROVED);
  // An array has no `version`, so it is refused below.
  const receipt = saved as JsonObject;
  const decision = receipt["decision"];
  if (receipt["version"] !== 1 || (decision !== "land" && decision !== "queued"))
    throw new LandingError(APPROVED);
  return receipt;
}

export type PreflightArgs = {
  readonly a: LandArgs;
  readonly repoDir: string;
  readonly ledgerRealpath: string;
  readonly readJson: ReadJson;
  readonly facts: PreflightFacts;
};

/** P1-P3: the target, normalized on github.com, and the one-call requirements. */
function checkTarget(input: PreflightArgs, a: Record<string, unknown>, once: boolean): void {
  const parsed = normalizeCanonicalTarget(a["target"]);
  const target = optStr(a, "target") ?? "";
  if (parsed !== null) {
    if (parsed.authority === "github.com") a["target"] = parsed.canonical;
  } else if (target.includes("#") && nonnumeric(target))
    throw new LandingError(
      "unsupported nonnumeric target; pass a canonical HOST/REPO#NUMBER with --target",
    );
  if (!once || (given(a, "adapter") && given(a, "target"))) return;
  const recovery = given(a, "target")
    ? receiptPreflight(a, input.ledgerRealpath, [], input.a)
    : input.facts.missingTarget(a);
  throw new LandingError(
    "one-call landing needs a live adapter and a canonical --target",
    recovery,
  );
}

/** P4-P8: the forge source and receipt flags, and the adapter outside the checkout. */
function checkSource(input: PreflightArgs, a: Record<string, unknown>, once: boolean): void {
  const source = given(a, "adapter") || given(a, "forge_state");
  const receipt = given(a, "write_receipt") || given(a, "receipt");
  const paired = given(a, "receipt") === given(a, "operation");
  if (!once && (!source || !given(a, "target") || !receipt || !paired))
    throw new LandingError(
      "pass --target and --adapter or --forge-state with --write-receipt, or use --adapter with --receipt and --operation",
    );
  if (given(a, "forge_state") && given(a, "receipt"))
    throw new LandingError("use a live --adapter for --receipt and --operation");
  if (given(a, "adapter") && a["adapter"] !== "github") {
    const adapter = input.facts.realpath(String(a["adapter"]));
    if (inside(input.facts.realpath(input.repoDir), adapter))
      throw new LandingError("run a trusted executable adapter outside the candidate checkout");
    a["adapter"] = adapter;
  }
  if (given(a, "merge_method") && a["adapter"] !== "github")
    throw new LandingError("use --merge-method with the github adapter");
  if (optStr(a, "now") !== undefined)
    throw new LandingError("use the adapter's live range and current time for landing");
}

/** `_prepare_landing`: P1-P9a here, then the live range read (P10) behind `facts.prepare`. */
export function prepareLanding(input: PreflightArgs): {
  readonly a: LandArgs;
  readonly prepared: Prepared;
  readonly saved: JsonObject | null;
} {
  const a: Record<string, unknown> = { ...input.a };
  const once = oneCall(a);
  checkTarget(input, a, once);
  checkSource(input, a, once);
  const saved = savedReceipt(a, input.readJson);
  return { ...input.facts.prepare(a, once, saved), saved };
}
