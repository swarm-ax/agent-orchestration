import { pythonRegex } from "../../parity/regex.ts";
import { appendPreflight, ledgerPath } from "../ledger/store.ts";
import { deferralReason, type CommandResult } from "../shared/result.ts";
import { realPathOf } from "../shared/sandbox.ts";
import * as h from "./node-round-helpers.ts";
import type { Git } from "./refs.ts";
import { reviewLine, reviewWriter } from "./review-append.ts";
import { reviewsLockBudget, ReviewsLockTimeoutError, type ReviewsLock } from "./reviews-lock.ts";
import * as pre from "./scope-preflight.ts";
import {
  inputAdvisory,
  prior,
  resolveScopeInput,
  shQuote,
  type CanonRepo,
  type Receipt,
} from "./scope-prior.ts";

export interface RecordScopeOptions {
  readonly git?: Git | undefined;
  readonly full?: boolean | undefined;
  readonly canonRepo?: CanonRepo | undefined;
  readonly argv?: readonly string[] | undefined;
  readonly ledgerArg?: string | undefined;
  readonly catalogArg?: string | undefined;
}

const handled = (exitCode: number, stdout: string): CommandResult => ({
  status: "handled",
  exitCode,
  stdout,
  stderr: "",
});
const CONFLICT = "use the original effective author for this range or reconcile its scope receipt";

// Python inspects flattened URLs, route segments and repeated .git suffixes separately
// when deriving --full retry candidates. Leave those spellings to its claim parser.
const RETRY_NEEDS_PARSER = pythonRegex(
  String.raw`^https?:-|(?:^|/)(?:issues|pulls?|pull-requests|merge_requests)/|\.git\.git#`,
  "i",
);

export function recordScope(...args: Parameters<typeof record>): CommandResult {
  return pre.withArchiveMemo(() => record(...args));
}

function record(
  path: string,
  config: h.RoundAssets,
  where: { cwd: string; env: h.Env },
  typed: Receipt,
  now: unknown,
  lines: string[],
  locks: ReviewsLock = reviewsLockBudget(where.env),
  options?: RecordScopeOptions,
): CommandResult {
  const raw = typed.ref;
  const full = options?.full === true;
  if (full && RETRY_NEEDS_PARSER.test(raw))
    return { status: "defer", reason: "scope receipt identity" };
  const resolved = resolveScopeInput(typed.repo, raw, where, options?.git, full);
  if (resolved === undefined) return { status: "defer", reason: "scope remote URL" };
  const argv = options?.argv;
  const allowUnverified = full && (!resolved.verified || resolved.identity.kind === "unknown");
  if (allowUnverified && argv === undefined)
    return { status: "defer", reason: "scope receipt identity" };
  const row = { ...typed, ref: resolved.label };
  const ok = (prefix = "") =>
    handled(
      0,
      `${prefix}implementation receipt: ${row.ref} ${row.base}..${row.head}; ${row.role} ${row.family}\n${lines.join("\n")}\n`,
    );
  const error = (message: string, prefix = "") => handled(1, `${prefix}action: ${message}\n`);
  const planHold = (planRef: string) =>
    handled(
      3,
      `action: hold review; local plan ${shQuote(planRef)} overlaps ${shQuote(raw)}; run orch.py review-round --cap --repo-dir ${shQuote(where.cwd)} --repo-name "$CANONICAL_PROJECT" --ref ${shQuote(planRef)} --base ${row.base} --head ${row.head} --ledger ${shQuote(options?.ledgerArg ?? path)} --catalog ${shQuote(options?.catalogArg ?? "catalog.yaml")}\n`,
    );
  const held: CommandResult = {
    status: "defer",
    reason: "scope receipt identity",
  };
  try {
    const real = ledgerPath(realPathOf(path), true);
    const canon = options?.canonRepo;
    const readPrior = () =>
      pre.scopeRead(real, where.env, () => prior(real, row, raw, resolved, canon, allowUnverified));
    const early = readPrior();
    if (early.state === "plan-overlap") return planHold(early.planRef);
    if (early.state === "identity") return held;
    const python = pre.newLabelDefer(real, where);
    if (python !== undefined) return { status: "defer", reason: python };
    let version: string;
    try {
      version = h.installedVersion(where.env);
    } catch {
      // Match Python's installed_skill_version(): unreadable or unversioned SKILL.md is "unknown".
      version = "unknown";
    }
    const write = reviewWriter(real, config, { env: where.env, locks, skillVersion: version });
    const event = { ...row, ts: h.nowIso(now), ref_identity: resolved.identity };
    write.check();
    appendPreflight(real);
    pre.checkLocks(real);
    reviewLine(event, { host: "dry", key: "0".repeat(32), version });
    try {
      const moved = "ledger path changed; rerun scope";
      const timedOut = (e: unknown): e is Error =>
        e instanceof Error && e.cause instanceof ReviewsLockTimeoutError;
      const decide = (retry: boolean): CommandResult => {
        if (realPathOf(path) !== real) return error(moved);
        const same = pre.scopeRevision(real);
        const check = () => {
          if (realPathOf(path) !== real) return moved;
          return same() ? undefined : "ledger changed; rerun scope";
        };
        const changed = (why: string) => (retry && why !== moved ? decide(false) : error(why));
        const unread: CommandResult = { status: "defer", reason: "scope ledger preflight" };
        let current: ReturnType<typeof prior>;
        try {
          current = readPrior();
        } catch {
          const why = check();
          return why === undefined ? unread : changed(why);
        }
        const why = check();
        if (why !== undefined) return changed(why);
        if (current.state === "plan-overlap") return planHold(current.planRef);
        if (current.state === "identity") return held;
        if (current.state === "inconsistent")
          return error(
            "reconcile conflicting scope author receipts for the current range",
            current.advisory,
          );
        if (current.state === "repeat") return ok(current.advisory);
        if (current.state === "conflict") return error(CONFLICT, current.advisory);
        const shadow =
          current.unresolved === true
            ? { reader: "scope", current: "same", shadow: "unresolved" }
            : { reader: "scope", current: "distinct", shadow: "same" };
        const out = current.advisory === undefined ? event : { ...event, ref_shadow: [shadow] };
        try {
          const reason = write(out, check);
          if (reason !== undefined) return changed(reason);
        } catch (cause) {
          if (realPathOf(path) !== real) return error(moved);
          if (timedOut(cause)) throw cause.cause;
          if (deferralReason(cause) === undefined) throw cause;
          return unread;
        }
        return ok(
          (current.advisory ?? "") +
            (allowUnverified && argv !== undefined ? inputAdvisory(resolved, argv) : ""),
        );
      };
      return pre.withScopeLock(real, locks, () => decide(true));
    } catch (cause) {
      if (cause instanceof ReviewsLockTimeoutError)
        return error(cause.message + "; check active orch processes and rerun scope");
      return error("restore access to the implementation ledger");
    }
  } catch {
    return { status: "defer", reason: "scope ledger preflight" };
  }
}
