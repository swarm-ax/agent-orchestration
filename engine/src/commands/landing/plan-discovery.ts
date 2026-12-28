import type { Git } from "../review/entry.ts";
import { Defer } from "../review/report-text.ts";
import { given, landCheckCommand, named, usesLandingForge, type LandArgs } from "./command.ts";
import { formatReminders, projectLanding } from "./compositor-report.ts";
import type { CompositorPorts } from "./compositor.ts";
import type { LandingInputs } from "./entry.ts";

/** Read-only planning for a clean checkout with an exact reviewed range. */
export function planDiscovery<E extends { ready: readonly unknown[] }, A>(
  raw: LandArgs,
  p: CompositorPorts<E, A>,
  gitAt: (repo: string) => Git,
): number {
  const a = { ...raw };
  const emit = p.out;
  if (["operation", "receipt", "clear_followup", "entry"].some((key) => given(a, key))) {
    emit("action: rerun land-check --plan with preflight arguments");
    return 1;
  }
  if (!named(a, "base") && !usesLandingForge(a))
    throw new Defer("land-check --plan without an explicit range");
  if (usesLandingForge(a) && !given(a, "plan_ref"))
    throw new Defer("land-check --plan forge input");
  return p.withSnapshot(p.defaultLedgerPath(a), () => {
    const pre = p.landingInputs(a, emit);
    if (typeof pre === "number") return 1;
    const policy = p.landingPolicy(a, pre, emit);
    if (typeof policy === "number") return policy === 0 ? 0 : 1;
    const { li, repoDir } = pre as typeof pre & { li: LandingInputs; repoDir: string };
    const git = gitAt(repoDir);
    const status = git([
      "status",
      "--porcelain=v1",
      "--untracked-files=no",
      "--ignore-submodules=none",
    ]);
    const [base, head] = [a["base"], a["head"]];
    if (
      typeof base !== "string" ||
      typeof head !== "string" ||
      status.code !== 0 ||
      status.text.trim() !== "" ||
      (li.targetTip !== null && li.targetTip !== base) ||
      git(["merge-base", "--is-ancestor", base, head]).code !== 0
    )
      throw new Defer("land-check --plan checkout shape");
    const ctx = [a, pre, policy] as const;
    p.precheck?.(ctx);
    const entries = p.readReviewEntries(policy.ledgerPath);
    const cap = p.capLandingRecovery(ctx, entries, () => undefined);
    if (cap.stopped !== null || cap.recovery !== null || cap.final !== null)
      throw new Defer("land-check --plan cap recovery");
    const ev = p.reviewEvidence(ctx, null, emit);
    if (
      typeof ev === "number" ||
      ev.ready.length === 0 ||
      typeof p.reviewApproval(ctx, ev, null, emit) === "number"
    )
      throw new Defer("land-check --plan review recovery");
    formatReminders(
      projectLanding(0),
      [p.protocolReminder(a, policy, entries)],
      "advisory: ",
    ).forEach(emit);
    const retry = landCheckCommand(pre.replay, ["--repo", repoDir], ["repo"]);
    emit(`action: run ${retry} to verify landing`);
    return 0;
  });
}
