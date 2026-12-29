// Check evidence for a GitHub PR head (orch_landing `_CHECK_STATUS`, `_normalize_checks`,
// `github_check_evidence`): one status per check name, the worst kept when a name repeats.
import { strip } from "../../../core/yaml.ts";
import { pythonRegex } from "../../../parity/regex.ts";
import {
  CalledProcessError,
  PyKeyError,
  PyOSError,
  PyTypeError,
  PyValueError,
  TimeoutExpired,
  UnknownRequiredChecks,
} from "./errors.ts";
import { isPrintableText } from "./forge-text.ts";
import { capped, run } from "./gh.ts";
import type { GhContext, Seconds } from "./gh.ts";
import { isDict, isList, pyJsonLoads } from "./py-json.ts";
import type { PyJson } from "./py-json.ts";
import { at, byCodePoint, keyRepr, pyTruthy } from "./py-value.ts";

export type CheckStatus = "passed" | "skipped" | "pending" | "failed";
export interface Check {
  name: string;
  status: CheckStatus;
  required?: boolean;
}

// `_CHECK_STATUS`; `None` reads as pending too.
const CHECK_STATUS = new Map<string, CheckStatus>([
  ["", "pending"],
  ...(
    [
      ["passed", "SUCCESS"],
      ["skipped", "NEUTRAL SKIPPED"],
      ["pending", "EXPECTED PENDING"],
      ["failed", "ACTION_REQUIRED CANCELLED ERROR FAILURE STALE STARTUP_FAILURE TIMED_OUT"],
    ] as const
  ).flatMap(([status, keys]) => keys.split(" ").map((key) => [key, status] as const)),
]);
const PRIORITY: Record<CheckStatus, number> = { passed: 0, skipped: 1, pending: 2, failed: 3 };
const HEAD = pythonRegex(String.raw`^(?:[0-9a-f]{40}|[0-9a-f]{64})\Z`);

/** `_CHECK_STATUS[value]`: `None` is pending; an unknown key raises `KeyError`. */
function statusOf(value: PyJson | undefined): CheckStatus {
  if (value === undefined || value === null) return "pending";
  if (isList(value) || isDict(value)) throw new PyTypeError("unhashable type");
  const status = typeof value === "string" ? CHECK_STATUS.get(value) : undefined;
  if (status === undefined) throw new PyKeyError(keyRepr(value));
  return status;
}

/** `_normalize_checks`: the checks sorted by name. */
export function normalizeChecks(runs: PyJson | undefined, requireIsRequired = false): Check[] {
  if (!isList(runs)) throw new PyTypeError("expected a GitHub check list");
  const checks = new Map<string, Check>();
  for (const entry of runs) {
    if (!isDict(entry)) throw new PyValueError("invalid check entry");
    const named = pyTruthy(entry.get("name"));
    const name = named ? entry.get("name") : entry.get("context");
    if (typeof name !== "string" || strip(name) === "" || !isPrintableText(name))
      throw new PyValueError("invalid check name");
    const status = statusOf(entry.get(named ? "conclusion" : "state"));
    let required = entry.get("isRequired");
    if (requireIsRequired && typeof required !== "boolean")
      throw new UnknownRequiredChecks(
        "GitHub required checks are unknown: check is missing boolean isRequired",
      );
    const check: Check = { name, status };
    const previous = checks.get(name);
    if (previous) {
      if (PRIORITY[previous.status] > PRIORITY[status]) check.status = previous.status;
      const prior = previous.required;
      required =
        prior === true || required === true
          ? true
          : prior === false && required === false
            ? false
            : null;
    }
    if (typeof required === "boolean") check.required = required;
    checks.set(name, check);
  }
  return [...checks.keys()].sort(byCodePoint).map((name) => checks.get(name) as Check);
}

/** The PR a check read names: `gh pr view ITEM --repo REPO`. */
export interface CheckItem {
  itemId: string;
  repo: string;
}

/** `github_check_evidence`: the head's checks, or no checks and the reason they are unknown. */
export function githubCheckEvidence(
  ctx: GhContext,
  item: CheckItem,
  head: string,
  deadline?: number,
): [Check[], string | null] {
  try {
    let timeout: Seconds = 15;
    if (deadline !== undefined) {
      const left = deadline - ctx.clock.monotonic();
      if (left <= 0) return [[], "gh timed out after 0 seconds"];
      timeout = capped(left, 15);
    }
    const args = ["pr", "view", item.itemId, "--repo", item.repo];
    const env = { ...ctx.env, GH_PROMPT_DISABLED: "1" };
    const stdout = run(ctx, [...args, "--json", "headRefOid,statusCheckRollup"], timeout, env);
    const data = pyJsonLoads(stdout, true, true);
    const actual = at(data, "headRefOid");
    if (typeof actual !== "string" || !HEAD.test(actual)) return [[], "invalid PR head"];
    if (actual !== head) return [[], `stale head ${actual}`];
    return [normalizeChecks(at(data, "statusCheckRollup")), null];
  } catch (error) {
    if (error instanceof CalledProcessError) return [[], `gh exit ${error.returncode}`];
    if (error instanceof TimeoutExpired)
      return [[], `gh timed out after ${String(error.timeout)} seconds`];
    if (error instanceof PyOSError) return [[], `cannot run gh: ${error.strerror ?? "None"}`];
    // Python also catches AttributeError and RecursionError; no step here raises either.
    if (
      error instanceof PyValueError ||
      error instanceof PyKeyError ||
      error instanceof PyTypeError
    )
      return [[], "invalid gh check response"];
    throw error;
  }
}

/** `_passed_github_checks`: the sorted names of passed checks on `head`, or an unavailable reason. */
export function passedGithubChecks(
  ctx: GhContext,
  item: CheckItem,
  head: string,
  deadline?: number,
): [string[], string | null] {
  const [checks, unavailable] = githubCheckEvidence(ctx, item, head, deadline);
  return [
    checks.filter((check) => check.status === "passed").map((check) => check.name),
    unavailable,
  ];
}
