import { checkoutForgeRemotes } from "../commands/landing/forge/remotes.ts";
import { landingHighRisk } from "../commands/landing/risk.ts";
import { gatherTarget } from "../commands/landing/target-gather.ts";
import { watchPlainGit } from "../commands/review/entry-e1.ts";
import { uniqueMergeBase } from "../commands/review/refs.ts";
import { checkoutGit } from "../core/git-checkout.ts";
import { GIT_TIMEOUT_MS } from "../core/git-exec.ts";
import type { SelectHost } from "./select-host.ts";
import { targetPolicy } from "./select-target-policy.ts";
import { deferNow, type RoutingEnv } from "./types.ts";

export function readTarget(
  call: { ref: string; risk: string },
  range: { base: string; head: string; final: boolean },
  host: SelectHost,
  root: string,
  env: RoutingEnv,
): { target: ReturnType<typeof gatherTarget>; lines: string[]; matched: boolean } {
  if (host.pendingDefer !== undefined) deferNow(host.pendingDefer);
  watchPlainGit(host.journal, root, env.env, {
    mode: "refs",
    requireFullHistory: true,
    scoped: true,
  });
  // gatherTarget turns unavailable facts into an unreadable target, rejected below.
  const unavailable = (): never => deferNow("review target requires external facts");
  // An unbounded timeout becomes a spawn error in the compiled checkout reader.
  const git = checkoutGit({ cwd: root, env: env.env }, () => GIT_TIMEOUT_MS);
  const target = gatherTarget({
    a: { ref: call.ref, base: range.base, head: range.head },
    git,
    root,
    assets: host.assets,
    state: null,
    snapshotTip: unavailable,
    ports: {
      lsRemote: unavailable,
      readState: unavailable,
      forgeRemotes: (repo, names) => checkoutForgeRemotes(git, repo, names),
      tipPolicy: (tip) => targetPolicy(root, tip, git),
    },
  });
  if (
    target.tip === null ||
    target.error ||
    target.rangeError ||
    target.skillHold !== null ||
    target.head === null ||
    target.base === null ||
    (range.base !== "HEAD" && target.base !== range.base.toLowerCase()) ||
    (range.head !== "HEAD" && target.head !== range.head.toLowerCase()) ||
    (!target.fresh && target.kind !== "stale")
  )
    return deferNow("unresolved review target");
  const base = uniqueMergeBase(git, target.base, target.head) ?? deferNow("ambiguous review base");
  const lines = target.warnings.map((w) => "warning: " + w);
  // The target can promote even stale ranges. An already high risk still needs the diff.
  const matched = landingHighRisk({ base, head: target.head }, git, target.policy);
  if (matched && call.risk !== "high")
    lines.push("risk promoted to high by target High risk rules");
  if (range.final && target.fresh && base !== target.base) {
    lines.push("review base: " + target.base + " -> " + base + " (merge-base)");
    range.base = base;
  }
  return { target, lines, matched };
}
