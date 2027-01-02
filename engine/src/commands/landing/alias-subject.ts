import { presentCommits } from "../review/entry.ts";
import { committedRepoHistory, recordedCommits } from "../review/foreign-rows.ts";
import { aliasRepo, fetchRepositories } from "../review/round-adapters.ts";
import { classify, resolveRoundRef } from "../review/round-claim.ts";
import { asPyRow } from "../review/round-scope.ts";
import { classifySubject, type ScopedEdges } from "../review/subject-identity.ts";
import type { AliasRequest, Subject } from "./alias-request.ts";
import {
  named,
  optStr,
  policyKey,
  type JsonObject,
  type LandArgs,
  type LandingInputs,
  type LandingStop,
} from "./entry.ts";
import { pull } from "./plan-identity.ts";
import type { PlanContext } from "./plan-overlap.ts";

export type Context = Pick<AliasRequest, "a" | "assets" | "owners"> & {
  readonly direct: boolean | undefined;
  /** The arguments as given: with `--plan`, without the range that preflight inferred. */
  readonly replay: LandArgs;
  readonly assetsPath: string;
  readonly targetPolicy: JsonObject;
  readonly planned: () => PlanContext;
  readonly load: () => AliasRequest["entries"];
  readonly emit: (line: string) => void;
};

function sourceOf(a: LandArgs): AliasRequest["source"] {
  if (named(a, "forge_state")) return "saved";
  return named(a, "adapter") ? "live" : "absent";
}

type Conflict = (requested: string) => LandingStop | undefined;
/** `conflict`, and whether a direct landing asked for another project than the checkout's. */
export function noteConflict(
  direct: boolean | undefined,
  conflict: Conflict,
): { asked: () => boolean; conflict: Conflict } {
  let asked = false;
  const noted: Conflict = (requested) => {
    asked = direct === true;
    return conflict(requested);
  };
  return { asked: () => asked, conflict: noted };
}

export function aliasRequest(
  project: string,
  { prepared, localTip }: LandingInputs,
  ctx: Context,
): AliasRequest | undefined {
  const { a, assets, owners, replay } = ctx;
  const raw = optStr(replay, "target") ?? optStr(replay, "ref") ?? "";
  if (!pull.test(raw)) return undefined;
  const { forge } = classify({ ref: raw });
  const typed = { repo: forge?.name ?? "", itemId: forge?.item ?? raw };
  const item = prepared?.item ?? typed;
  if (policyKey(typed) !== policyKey(item)) return undefined;
  const entries = ctx.load();
  // A correction can change what any row proves, and this port does not read them yet.
  if (entries.some(([, row]) => row.get("event") === "identity-correction")) return undefined;
  return {
    ...ctx.planned(),
    a,
    given: a["plan"] === true ? replay : a,
    assets,
    owners,
    raw,
    item,
    project,
    source: sourceOf(a),
    base: optStr(a, "base") ?? "",
    head: optStr(a, "head") ?? "",
    baseTip: prepared ? prepared.state.base : localTip,
    tip: prepared && { branch: prepared.state.base_ref, sha: prepared.state.base },
    links: prepared?.state.linked_issues ?? [],
    entries,
  };
}

export function acquireSubject(request: AliasRequest, linked: ScopedEdges): Subject {
  const { git, aliases, raw, item, project, tip, entries } = request;
  const remotes = git(["remote"]).text.trim().split("\n");
  const fetched = new Set(fetchRepositories(git, remotes).map(([, path]) => path));
  const read = request.source === "live";
  const proof = resolveRoundRef(classify({ ref: raw }), fetched, false) ?? {};
  const ids = new Set(entries.flatMap(([, row]) => recordedCommits(row)));
  const foreign = entries.some(([, row]) => {
    const own = aliasRepo(row.get("repo"), aliases);
    return own !== null && own !== project;
  });
  const past = foreign
    ? committedRepoHistory(request.repoDir, git, request.baseTip, aliases)
    : undefined;
  const at = tip ?? { branch: "", sha: request.base };
  const snapshot = {
    raw,
    requested: project,
    aliases,
    fetched,
    linked,
    identity: asPyRow(proof["kind"] === "local" ? { ...proof, namespace: project } : proof),
    base: { ...at, current: true, name: past?.current ?? null },
    present: ids.size > 0 ? presentCommits(git, ids) : new Set<string>(),
    history: past?.committed ?? [],
    live: read && fetched.has(item.repo),
  };
  return classifySubject(snapshot, entries);
}
