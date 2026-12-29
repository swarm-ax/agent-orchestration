import { invalidateUnavailableDiscovery } from "../../host/discovery-invalidate.ts";
import { cleanRef } from "../../projection/clean-ref.ts";
import { ledgerAt, ledgerBeside } from "../ledger/common.ts";
import { failureAssets, namedLedger } from "../ledger/log-assets.ts";
import { reviewCheckoutRepo } from "../ledger/log-repo.ts";
import * as res from "../shared/result.ts";
import * as fa from "./failure-args.ts";
import * as fl from "./failure-ledger.ts";
import * as fp from "./failure-policy.ts";
import { handleRefusalFailure, ledgerChangedAction } from "./failure-refusal.ts";

const skipOf = (p: fa.Parsed, e: fa.FailureEnv): string | undefined =>
  !p.dryRun &&
  (p.now ?? "") !== "" &&
  `${p.ledger ?? ""}${p.assets ?? ""}${e.env.AGENT_ORCHESTRATION_ASSETS ?? ""}` === ""
    ? fp.SKIP_NOW_NOTE
    : undefined;
const checkPaths = (argv: readonly string[]): fa.Parsed => {
  const p = fa.parseArgs(argv);
  if ((p.ledger ?? "x").trim() === "" || (p.repo ?? "x").trim() === "")
    res.deferNow("empty path is an argparse error");
  return p;
};
const resolveId = (
  env: fa.FailureEnv,
  repoDir: string,
  view: ReturnType<typeof failureAssets>,
  capped: boolean,
  role: string | undefined,
  ledgerReal: string,
  nowMs: number,
  ref: string,
): { repo: string; role: string } | res.CommandResult => {
  const repo = reviewCheckoutRepo({ cwd: repoDir, env: env.env }, view.aliases, repoDir);
  if (repo === undefined || repo === "" || repo === "unknown")
    return res.handled(1, [
      "action: set Repo-name in repo policy or pass --repo <item checkout> with a known name, then rerun failure",
    ]);
  const resolvedRole =
    capped && role === undefined ? fp.activeRole(ledgerReal, view.repoKey, nowMs, repo, ref) : role;
  return resolvedRole === undefined
    ? res.handled(1, [
        "action: rerun failure with --role set to the role recorded on the selection receipt",
      ])
    : { repo, role: resolvedRole };
};

const writeRow = (
  env: fa.FailureEnv,
  target: { real: string; rotateAt: number },
  row: Record<string, unknown>,
  lines: string[],
  skipNote: string | undefined,
  argv: readonly string[],
  message: string,
): res.CommandResult => {
  fl.preflightAppend(target.real, env);
  const lock = { held: false };
  try {
    fl.appendRow(target.real, row, env, target.rotateAt, true, () => {
      lock.held = true;
    });
    invalidateUnavailableDiscovery(message, env.env, env.cwd);
  } catch (e) {
    // Before the guard nothing was made, so the defer stands; past it, this run answers for itself.
    if (res.deferralReason(e) !== undefined) {
      if (!lock.held) throw e;
      return res.handled(1, [ledgerChangedAction(target.real, argv)]);
    }
    lines.splice(skipNote !== undefined ? 1 : 0, 0, fp.WRITE_FAIL_NOTE);
  }
  return res.handled(0, lines);
};

const prependSkip = (out: res.CommandResult, s: string | undefined): res.CommandResult =>
  out.status === "handled" && s !== undefined
    ? res.handled(out.exitCode, [s, ...out.stdout.split("\n").slice(0, -1)], out.stderr)
    : out;

export function runFailureCommand(argv: readonly string[], env: fa.FailureEnv): res.CommandResult {
  return res.guarded(() => {
    const p = checkPaths(argv);
    const [now, text, ref] = [
      fa.nowOf(p.now, env),
      p.message.split(fp.WS_RE).filter(Boolean).join(" "),
      cleanRef(p.ref ?? "") ?? "item",
    ];
    const [dispAssets, assetsPath] = [
      p.assets ?? env.assetsPath,
      p.assets === undefined ? env.assetsPath : fa.resolveFrom(env.cwd, p.assets),
    ];
    const repoDir = fa.resolveRepoDir(env.cwd, p.repo, env.env);
    if ((p.ref ?? "") === "")
      return res.handled(1, [
        "error: --ref <item> is required (a short label, no paths)",
        "action: rerun failure with --ref <item>",
      ]);
    const loaded = fp.loadPolicyKnown(
      p.known,
      p.repo,
      repoDir,
      fa.resolveRepoDir(repoDir, undefined, env.env),
    );
    if (!Array.isArray(loaded)) return loaded;
    const [known, notes, repoRefusal, repoLedger] = loaded;
    fa.checkLocalCat(assetsPath);
    const rawView = failureAssets(env.cwd, assetsPath, env.env, p.provider);
    const view = { ...rawView, assets: fp.withHarnessPrefs(env, rawView) };
    const named = namedLedger(p.ledger ?? "", env.cwd);
    const target = named === undefined ? ledgerBeside(view, true) : ledgerAt(view, named);
    const pool = fp.providerConfig(view.assets, view.pool, p.provider);
    const ctx: fp.Ctx = {
      env,
      view,
      p,
      pool,
      now,
      file: assetsPath,
      disp: dispAssets,
      text,
      ref,
      ...(p.catalog === undefined ? {} : { catalog: fa.catalogFrom(env.cwd, p.catalog) }),
    };
    const [clsRes, family] = fp.classify(ctx, known);
    const [evidence, capped] = [
      fa.failureEvidence(p.message, text),
      fp.configuredCaps(view.assets),
    ];
    const id = resolveId(env, repoDir, view, capped, p.role, target.real, now.ms, ref);
    if ("status" in id) return id;
    const skipNote = skipOf(p, env);
    const write = !p.dryRun && skipNote === undefined;
    const bad = fp.unreadableProvider(pool);
    if (
      clsRes.cls === "refusal" ||
      fl.refusalRecorded(target.real, id.repo, ref, id.role, p.runId)
    ) {
      const { readOriginalSelect } = p;
      return prependSkip(
        handleRefusalFailure({
          ledgerReal: target.real,
          ledgerLimit: target.rotateAt,
          env,
          argv: ["failure", ...argv],
          nowIso: now.ts,
          repo: id.repo,
          ref,
          role: id.role,
          provider: p.provider,
          model: p.model,
          runId: p.runId,
          family,
          evidence,
          writeFriction: write,
          capped,
          ...fp.refusalOpts(view.assets, repoRefusal),
          longRunning: p.longRunning,
          full: p.full,
          unreadable: bad,
          assetsPath: dispAssets,
          ...(readOriginalSelect === undefined
            ? {}
            : { readOriginalSelect: () => readOriginalSelect(env.env) }),
        }),
        skipNote,
      );
    }
    const seen =
      clsRes.cls === "rate-limit"
        ? []
        : fl.priorFailures(target.real, ref, id.repo, id.role, capped, view.repoKey);
    const n =
      clsRes.cls === "rate-limit"
        ? fl.priorRateLimits(target.real, id.repo, ref, id.role, view.repoKey)
        : seen.length;
    const lines = [
      ...(skipNote !== undefined ? [skipNote] : []),
      ...fp.actionLines(ctx, [id.repo, id.role, clsRes, notes, capped, bad, seen, n]),
    ];
    return write
      ? writeRow(
          env,
          target,
          fp.frictionRow(ctx, id.repo, clsRes.cls, evidence, repoLedger),
          lines,
          skipNote,
          ["failure", ...argv],
          text,
        )
      : res.handled(0, lines);
  });
}
