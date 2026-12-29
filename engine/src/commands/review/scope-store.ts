import { pythonRegex } from "../../parity/regex.ts";
import { appendPreflight, ledgerPath } from "../ledger/store.ts";
import { deferralReason, type CommandResult } from "../shared/result.ts";
import { realPathOf } from "../shared/sandbox.ts";
import { inputGit } from "./node-cap-hooks.ts";
import * as h from "./node-round-helpers.ts";
import { reviewLine, reviewWriter } from "./review-append.ts";
import { ReviewsLockTimeoutError, scopeLocks, type ReviewsLock } from "./reviews-lock.ts";
import * as pre from "./scope-preflight.ts";
import {
  createScopeRelation,
  inputAdvisory,
  prior,
  resolveScopeInput,
  shQuote,
  type CanonRepo,
  type Git,
  type Receipt,
} from "./scope-prior.ts";

export interface RecordScopeOptions {
  readonly admission?: () => string | undefined;
  readonly git?: Git | undefined;
  readonly full?: boolean | undefined;
  readonly canonRepo?: CanonRepo | undefined;
  readonly argv?: readonly string[] | undefined;
  readonly ledgerArg?: string | undefined;
  readonly catalogArg?: string | undefined;
  readonly currentHarness?: string | undefined;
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

export function recordScope(
  path: string,
  config: h.RoundAssets,
  where: { cwd: string; env: h.Env },
  typed: Receipt,
  now: unknown,
  lines: string[],
  locks: ReviewsLock = scopeLocks(where.env),
  options?: RecordScopeOptions,
): CommandResult {
  const raw = typed.ref;
  const full = options?.full === true;
  const resolved = resolveScopeInput(typed.repo, raw, where, options?.git, full);
  if (resolved === undefined) return { status: "defer", reason: "scope remote URL" };
  const argv = options?.argv;
  const allowUnverified = full && (!resolved.verified || resolved.identity.kind === "unknown");
  if (allowUnverified && (argv === undefined || RETRY_NEEDS_PARSER.test(raw)))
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
  const run = (): CommandResult => {
    const real = ledgerPath(realPathOf(path), true);
    const canon = options?.canonRepo;
    const git = inputGit(where.cwd, where.env);
    const ancestry: Git = (args) => {
      const result = git(args);
      if (result.code !== 0 && result.code !== 1) h.defer("scope receipt identity");
      return result;
    };
    const readPrior = (locked = false) => {
      const related = createScopeRelation(row, raw, resolved, {
        locked,
        assets: config.map,
        where,
        git: options?.git,
        currentHarness: options?.currentHarness,
      });
      return pre.scopeRead(real, where.env, () =>
        prior(
          real,
          row,
          raw,
          resolved,
          canon,
          allowUnverified,
          related,
          locked ? undefined : ancestry,
        ),
      );
    };
    const unchanged = pre.scopeRevision(real);
    const early = pre.rereadOnce(readPrior);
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
      const shadow =
        early.unresolved === true
          ? { reader: "scope", current: "same", shadow: "unresolved" }
          : { reader: "scope", current: "distinct", shadow: "same" };
      const out =
        early.advisory === undefined && early.unresolved !== true
          ? event
          : { ...event, ref_shadow: [shadow] };
      const changed = "ledger changed; rerun scope";
      const decide = (): CommandResult | undefined => {
        if (realPathOf(path) !== real) return error(moved);
        let current: ReturnType<typeof prior> | undefined = early;
        if (!unchanged()) {
          const same = pre.scopeRevision(real);
          try {
            current = readPrior(true);
          } catch {
            current = undefined;
          }
          if (realPathOf(path) !== real || !same()) return error(changed);
          if (current === undefined) return { status: "defer", reason: "scope ledger preflight" };
        }
        if (current.state === "plan-overlap") return planHold(current.planRef);
        if (current.state === "identity") return held;
        if (current.state === "inconsistent")
          return error(
            "reconcile conflicting scope author receipts for the current range",
            current.advisory,
          );
        if (current.state === "repeat") return ok(current.advisory);
        if (current.state === "conflict") return error(CONFLICT, current.advisory);
        if (current.advisory !== early.advisory || current.unresolved !== early.unresolved)
          return error(changed);
        const refusal = options?.admission?.();
        return refusal === undefined ? undefined : error(refusal);
      };
      return pre.withScopeLock(real, locks, () => {
        let answer: CommandResult | undefined;
        try {
          write(out, () => {
            answer = decide();
            return answer === undefined ? undefined : "scope decided without writing";
          });
        } catch (cause) {
          if (realPathOf(path) !== real) return error(moved);
          if (timedOut(cause)) throw cause.cause;
          throw cause;
        }
        if (answer !== undefined) return answer;
        const retry =
          allowUnverified && argv !== undefined ? inputAdvisory(resolved, pre.retryArgv(argv)) : "";
        return ok((early.advisory ?? "") + retry);
      });
    } catch (cause) {
      if (deferralReason(cause) !== undefined) throw cause;
      if (cause instanceof ReviewsLockTimeoutError)
        return error(cause.message + "; check active orch processes and rerun scope");
      return error("restore access to the implementation ledger");
    }
  };
  try {
    return pre.withArchiveMemo(run);
  } catch {
    return { status: "defer", reason: "scope ledger preflight" };
  }
}
