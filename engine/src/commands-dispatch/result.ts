import type { LockMeter, ReviewsLockBudget } from "../commands/review/reviews-lock.ts";
import { Deferral as CommandDeferral, deferralReason } from "../commands/shared/result.ts";
import { preference, type YamlMap } from "../core/entry.ts";
import { isPrintable, pyStrip } from "./pycompat.ts";

/** Optional instrumentation hooks for tests (no CLI flags or user-facing behavior). */
export type DispatchHooks = {
  beforeGateLock?: () => void;
  beforeLock?: (attempt: number) => void;
  insideLock?: (attempt: number) => void;
  onReload?: (attempt: number, serialized: boolean) => void;
  onLedgerRead?: (insideLock: boolean) => void;
};

/** Inputs the caller resolves once; nothing here reads the process environment. */
export { Defer } from "../commands/review/report-text.ts";
export type DispatchEnv = {
  /** Callers collecting lockWaitMs can supply the command's budget. */
  lockBudget?: ReviewsLockBudget | undefined;
  cwd: string;
  /** assets.yaml (`$AGENT_ORCHESTRATION_ASSETS` or the per-user default). */
  assetsPath: string;
  /** Git top level of `cwd`, or `cwd` itself outside a repository. */
  repoRoot: string;
  /** The caller's variables; without them a verdict, which records, defers. */
  env?: Readonly<Record<string, string | undefined>> | undefined;
  lockMeter?: LockMeter | undefined;
};

// The stored identity kinds Python never reads as local, even after an identity correction.
const NOT_LOCAL = new Set<unknown>(["pr", "issue", "unknown", "unverified"]);

/** The row's event, when Python could read the row as part of a local plan. */
export function localPlanEvent(row: unknown): "implementation" | "review-round" | undefined {
  const { event, repo, ref_identity } = (row ?? {}) as Record<string, unknown>;
  if (event !== "implementation" && event !== "review-round") return undefined;
  const kind = (ref_identity as { kind?: unknown } | null | undefined)?.kind;
  // Python can read a row without a project as local from its label.
  return typeof repo === "string" && NOT_LOCAL.has(kind) ? undefined : event;
}

/** Python's identity admission can hold a call on a forge change for a local plan that reviewed the
 * same range. Such a plan needs an `implementation` and a `review-round` row; which rows form one
 * is not modelled, so a ledger with both is left to Python. */
export function requireNoLocalPlan(entries: readonly { readonly row: unknown }[]): void {
  const has = (event: string): boolean => entries.some(({ row }) => localPlanEvent(row) === event);
  if (has("implementation") && has("review-round")) deferNow("local plan");
}

/** `defer` means: run the Python oracle (fail closed, never a guess). */
export type DispatchResult =
  | { status: "handled"; exitCode: number; stdout: string; stderr: string }
  | { status: "defer"; reason: string };

class Deferral extends CommandDeferral {}

export const isDeferral = (error: unknown): error is CommandDeferral =>
  error instanceof CommandDeferral;

export function deferNow(reason: string): never {
  throw new Deferral(reason);
}

/** Defers with the reason of a deferral thrown here or by a shared module, else `fallback`. */
export function deferKeepingReason(error: unknown, fallback: string): never {
  if (error instanceof Deferral) throw error;
  return deferNow(deferralReason(error) ?? fallback);
}

export function guarded(run: () => DispatchResult): DispatchResult {
  try {
    return run();
  } catch (error) {
    if (isDeferral(error)) return { status: "defer", reason: error.message };
    throw error;
  }
}

export const handled = (
  exitCode: number,
  stdout: readonly string[],
  stderr: readonly string[] = [],
): DispatchResult => ({
  status: "handled",
  exitCode,
  stdout: stdout.map((line) => line + "\n").join(""),
  stderr: stderr.map((line) => line + "\n").join(""),
});

export const action = (text: string): string => "action: " + text;

type Parsed = { flags: Map<string, string | true>; positionals: string[] };

/**
 * Strict reader for `--flag value`, `--flag=value` and switches. Anything argparse could treat
 * differently defers: unknown or abbreviated flags, repeats, `--`, values or positionals with a
 * leading `-` (but `--observed -`, standard input), and a missing value.
 */
export function readArgs(
  argv: readonly string[],
  valued: readonly string[],
  switches: readonly string[],
): Parsed {
  const flags = new Map<string, string | true>();
  const positionals: string[] = [];
  for (let at = 0; at < argv.length; at++) {
    const token = argv[at] ?? "";
    if (!token.startsWith("-")) {
      positionals.push(token);
      continue;
    }
    const cut = token.indexOf("=");
    const name = cut < 0 ? token : token.slice(0, cut);
    if (flags.has(name)) deferNow("repeated flag");
    if (switches.includes(name) && cut < 0) {
      flags.set(name, true);
    } else if (valued.includes(name)) {
      const value = cut < 0 ? argv[++at] : token.slice(cut + 1);
      const stdin = value === "-" && name === "--observed";
      if (value === undefined || (value.startsWith("-") && !stdin)) deferNow("flag value");
      flags.set(name, value);
    } else deferNow("flag needs argparse");
  }
  return { flags, positionals };
}

/** The value of a valued flag, if it was passed. */
export const flagValue = (parsed: Parsed, name: string): string | undefined => {
  const value = parsed.flags.get(name);
  return typeof value === "string" ? value : undefined;
};
export { transfersSet, withoutPython } from "../commands/shared/standalone.ts";
export { effectiveAssets } from "../host/harness-view.ts";

/** The names under `models.avoid`, in a shape Python takes as read. */
export function requirePlainAvoid(assets: YamlMap): unknown[] {
  const models = assets.get("preferences");
  const namespace = models instanceof Map ? models.get("models") : undefined;
  if (namespace !== undefined && !(namespace instanceof Map)) deferNow("model preferences");
  const value: unknown = preference(assets, "models.avoid");
  const listed = value === undefined ? [] : value;
  const plain = (name: unknown): boolean =>
    typeof name === "string" && pyStrip(name) !== "" && isPrintable(name);
  if (!Array.isArray(listed) || !listed.every(plain)) deferNow("models.avoid needs Python");
  return listed as unknown[];
}

/** `preferences.dispatch.verify: off`. An avoided model makes Python check anyway. A value
 * that is neither `check` nor `off`, null included, is Python's to refuse. */
export function verificationOff(assets: YamlMap): boolean {
  const mode = preference(assets, "dispatch.verify");
  if (mode === undefined || mode === "check") return false;
  if (mode !== "off") deferNow("dispatch verification is not check");
  if (requirePlainAvoid(assets).length > 0)
    deferNow("dispatch verification is off with avoided models");
  return true;
}
