import { forgeIdentity, forgeRef } from "../ledger/forge-ref.ts";
import { uniqueMergeBase, type Git } from "../review/entry.ts";
import { forge, portedLocalRef } from "../review/node-round-io.ts";
import { defer } from "./complex-ref.ts";
import * as effects from "./git-effects.ts";
import type { RC } from "./node-review-context.ts";
import { receiptFor } from "./review-authors.ts";
type Rows = readonly Record<string, unknown>[];
type Range = { base: string; head: string };

function requireIsolation(report: effects.GitEffectsReport) {
  if (report.isolated) return;
  const first: effects.GitEffectFinding | undefined = report.findings[0];
  const kind: effects.EffectKind = first?.kind ?? "unreadable";
  defer(kind === "merge-driver" ? "non-default merge attribute" : "merge chain");
}

export function checkEffects(rc: RC, rows: Rows, target: Range, commits: string[]): void {
  const read = receiptFor(rc.pol.lp, rc.entries ?? [], () => undefined);
  try {
    for (const row of [...rows, target]) read(row["base"], row["head"]);
  } catch (err) {
    if (!(err instanceof forge.PyValueError)) throw err;
    defer("conflicting scope on a contributing range");
  }
  const env: effects.Env = rc.o.env;
  const git = effects.effectsGit({ cwd: rc.pre.repoDir, env, exec: rc.exec });
  const partial = git([
    "config",
    "--get-regexp",
    "^(extensions\\.partialclone|remote\\..*\\.(promisor|partialclonefilter))$",
  ]);
  if (partial.code !== 1) defer("merge chain");
  const opts = { includeDiffDrivers: false };
  if (commits.length)
    return requireIsolation(effects.detectMergeCommitEffects(git, { ...opts, commits }));
  for (const row of rows) {
    const [from, to] = [String(row.head), target.head];
    if (from === to && row.base === target.base) continue;
    const mergeBase = uniqueMergeBase(rc.git, String(row.base), from);
    const ours = uniqueMergeBase(rc.git, target.base, to);
    if (ours === undefined || mergeBase === undefined) return defer("merge chain");
    requireIsolation(effects.detectDiffEffects(git, { ...opts, from, to }));
    requireIsolation(
      effects.detectReplayEffects(git, { ...opts, mergeBase, ours, theirs: from, target: to }),
    );
  }
}

export function mergeChainIdentity(
  git: Git,
  repo: string | null,
  ref: string,
): Record<string, unknown> | undefined {
  if (repo === null || repo === "" || ref === "") return undefined;
  const parsed = forgeRef(ref);
  if (parsed !== undefined) {
    const rem = git(["remote"]);
    const found = rem.code === 0 ? forge.fetchRepositories(git, [rem.stdout]) : [];
    return forgeIdentity(parsed, new Set(found.map(([, r]) => r)), false);
  }
  const local = portedLocalRef(undefined, ref);
  return local !== undefined
    ? { version: 1, kind: "local", namespace: repo, local_id: local }
    : defer("non-local ref_identity needs Python");
}
