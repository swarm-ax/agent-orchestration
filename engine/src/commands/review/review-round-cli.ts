// #617 B7a P10a: CLI adapter for `orch.py review-round` wired through Slice B (under `ts` only).
import { landCheckNamespace, precheckLandBeforeWrite } from "../landing/entry-p9b.ts";
import { helpText, reviewRoundReplayHelp } from "../shared/help.ts";
import { parseReviewRound } from "../shared/namespace.ts";
import {
  blocksPostRecord,
  deferCapFlags,
  deferralReason,
  expandAvailable,
  metered,
  nodeRoundCapPorts,
  reviewsLockBudget,
  ReviewShortRefHold,
  reviewShortRefHold,
  ReviewsLockTimeoutError,
  withArchiveMemo,
  type LockMeter,
} from "./node-cap-ports.ts";
import { anchorRepoDir, Defer } from "./report-text.ts";
import { runReviewRoundBrief } from "./review-round-brief.ts";
import {
  isReviewRoundForgeStateRefusal,
  runReviewRoundForgeStateRefusal,
} from "./review-round-forge-state.ts";
import { runReviewRound } from "./review-round.ts";
import { admitRound, stripUrlCredentials, unresolvedRetry } from "./round-admission.ts";
import type { ScopeCommandContext, ScopeCommandResult } from "./scope-cli.ts";

function effectiveWrittenIdentity(
  row: Readonly<Record<string, unknown>>,
  fallback: Readonly<Record<string, unknown>> | undefined,
): { readonly kind: unknown; readonly external: unknown } | undefined {
  const id =
    Object.hasOwn(row, "ref_identity") && row.ref_identity !== undefined
      ? row.ref_identity
      : fallback;
  if (id instanceof Map) return { kind: id.get("kind"), external: id.get("external") };
  if (id !== null && typeof id === "object" && !Array.isArray(id)) {
    const rec = id as Record<string, unknown>;
    return { kind: rec.kind, external: rec.external };
  }
  return undefined;
}

const isUnverifiedIdentity = (
  id: { readonly kind: unknown; readonly external: unknown } | undefined,
): boolean => id !== undefined && (id.kind === "unverified" || id.external === "unverified");

/** Runs `review-round` over real P4c/P5 Node ports, deferring unported routes silently. */
export function runReviewRoundCommand(
  argv: readonly string[],
  ctx: Pick<ScopeCommandContext, "cwd" | "env" | "home"> & {
    lockMeter?: LockMeter | undefined;
  },
): ScopeCommandResult {
  const help = helpText("review-round", argv, ctx.env) ?? reviewRoundReplayHelp(argv, ctx.env);
  if (help !== undefined) return { status: "handled", exitCode: 0, stdout: help, stderr: "" };
  if (isReviewRoundForgeStateRefusal(argv)) return runReviewRoundForgeStateRefusal(ctx);
  let safe;
  try {
    safe = argv.map((arg, i) => {
      if (argv[i - 1] === "--ref") return stripUrlCredentials(arg);
      return arg.startsWith("--ref=") ? "--ref=" + stripUrlCredentials(arg.slice(6)) : arg;
    });
  } catch (error) {
    if (error instanceof Defer) return { status: "defer", reason: error.message };
    throw error;
  }
  const parsed = parseReviewRound(["review-round", ...safe], {
    cwd: ctx.cwd,
    home: ctx.home ?? ctx.env.HOME,
  });
  const withRefAdvisory = (result: ScopeCommandResult): ScopeCommandResult => {
    if (result.status !== "handled" || safe.every((arg, i) => arg === argv[i])) return result;
    return {
      status: "handled",
      exitCode: result.exitCode,
      stdout: result.stdout,
      stderr:
        "advisory: removed URL credentials or forge query/fragment from --ref\n" + result.stderr,
    };
  };
  if (parsed.status !== "ok") return withRefAdvisory(parsed);
  const [out, err] = [[] as string[], [] as string[]];
  const lockBudget = reviewsLockBudget(ctx.env);
  // The admission, the dry pass and the record read the same archive summaries: parse them once.
  const run = (): ScopeCommandResult => {
    try {
      if (parsed.namespace.brief === true && parsed.namespace.land !== true)
        return runReviewRoundBrief(parsed.namespace, ctx);
      // The brief resolves its own root and names the directory as typed.
      const typedDir = parsed.namespace.repo_dir;
      anchorRepoDir(parsed.namespace, ctx.cwd, ctx.home ?? ctx.env.HOME);
      const offered = expandAvailable(parsed.namespace, "review-round", {
        cwd: ctx.cwd,
        env: ctx.env,
      });
      if ("status" in offered) return offered;
      const { env } = offered;
      deferCapFlags(parsed.namespace, true);
      let admission;
      try {
        admission = admitRound(parsed.namespace, ctx.cwd, env, typedDir);
      } catch (error) {
        if (deferralReason(error) !== undefined) throw error;
        return { status: "defer", reason: "unsupported review inputs" };
      }
      const optStr = (value: unknown): string | undefined =>
        typeof value === "string" && value !== "" ? value : undefined;
      const exitCode = runReviewRound(parsed.namespace, (active) =>
        nodeRoundCapPorts(active, {
          admission,
          beforeRecordWrite: (row) => {
            if (parsed.namespace.land === true || blocksPostRecord(row)) return;
            if (!isUnverifiedIdentity(effectiveWrittenIdentity(row, admission.identity))) return;
            const hold = reviewShortRefHold(safe, {
              cwd: ctx.cwd,
              root: admission.root,
              env,
              home: ctx.home ?? env.HOME,
              repo: optStr(parsed.namespace.repo) ?? "",
              hasRepoDir: typedDir !== undefined && typedDir !== null,
              assetsArg: optStr(parsed.namespace.assets),
              ledgerArg: optStr(parsed.namespace.ledger),
            });
            if (hold !== undefined) throw new ReviewShortRefHold(hold);
          },
          onReviewWrite: (repo) => {
            if (parsed.namespace.full !== true) return;
            const retry = unresolvedRetry(
              admission.identity,
              admission.retryRemotes(repo),
              admission.retryClaim,
              repo,
              safe,
            );
            if (retry !== undefined) out.push(retry);
          },
          lockBudget,
          env,
          cwd: ctx.cwd,
          print: (l) => void out.push(l),
          warn: (l) => void err.push(l),
          precheckLand: (landCtx) => precheckLandBeforeWrite(landCtx, { env }),
          landCheck: (landArgs, print) =>
            landCheckNamespace(
              landArgs,
              { cwd: ctx.cwd, env, ...(ctx.home === undefined ? {} : { home: ctx.home }) },
              print,
              { meter: ctx.lockMeter },
            ),
        }),
      );
      return {
        status: "handled",
        exitCode,
        stdout: out.map((l) => `${l}\n`).join(""),
        stderr: err.map((l) => `${l}\n`).join(""),
      };
    } catch (error) {
      if (error instanceof ReviewShortRefHold) throw error;
      // Python would queue on the same lock: fail closed instead.
      if (error instanceof ReviewsLockTimeoutError)
        return {
          status: "handled",
          exitCode: 1,
          stdout: `action: ${error.message}; check active orch processes and rerun review-round\n`,
          stderr: "",
        };
      const why = error instanceof Defer ? error.message : deferralReason(error);
      if (why !== undefined) return { status: "defer", reason: why };
      throw error;
    }
  };
  try {
    return withRefAdvisory(withArchiveMemo(() => metered(lockBudget, ctx.lockMeter, run)));
  } catch (error) {
    if (error instanceof ReviewShortRefHold)
      return { status: "handled", exitCode: 3, stdout: `action: ${error.message}\n`, stderr: "" };
    throw error;
  }
}
