import { releaseChangelog } from "./changelog.ts";
import { gitAt, isAncestor } from "./git.ts";
import {
  bumped,
  freeVersion,
  releaseCut,
  stableVersion,
  versionFiles,
  withVersion,
  type Release,
} from "./plan.ts";

const PINS = "skills/agent-orchestration/scripts/engine.txt";
const TAG = /^v\d+\.\d+\.\d+$/u;

/** A rollback: the next free patch number on stable, with the tree and engine pins of the release `tag`. */
export type Back = { release: Release; pins: string; from: { tree: string; version: string } };

export function planBack(repo: string, tag: string, stable: string, reason: string): Back {
  const git = gitAt(repo);
  if (!TAG.test(tag)) throw new Error(`back_to takes a tag vX.Y.Z, not ${JSON.stringify(tag)}`);
  if (!/^\S[^\n]*$/u.test(reason)) throw new Error("reason takes one line for the changelog");
  const source = git(["rev-parse", "--verify", `refs/tags/${tag}^{commit}`]).trim();
  if (!isAncestor(repo, source, stable)) throw new Error(`${tag} never reached stable`);
  // Its cut is the cut of `tag`, so the next release lists every fragment after that cut again.
  const cut = releaseCut(git, source);
  if (cut === undefined)
    throw new Error(`${tag} is not a release commit: its subject must name the cut`);
  const entries = versionFiles(git, source);
  const version = freeVersion(git, bumped(stableVersion(git, stable, entries), "patch"));
  const files = withVersion(git, source, entries, version);
  const lines = [`- Returns to the content of ${tag}: ${reason}`];
  Object.assign(files, releaseChangelog(git, stable, source, version, [{ bump: "patch", lines }]));
  const pins = git(["show", `${source}:${PINS}`]);
  const release: Release = {
    kind: "release",
    version,
    bump: "patch",
    cut,
    stable,
    fragments: [],
    files,
  };
  return { release, pins, from: { tree: source, version: pins.split(" ")[0] ?? "" } };
}

/**
 * The cut that `stable` went back from: the cut of the newest release below the rollbacks at its tip.
 * A rollback's cut is its parent's cut or older; a release's cut is always newer.
 */
export function rolledBack(repo: string, stable: string): string | undefined {
  const git = gitAt(repo);
  let bad: string | undefined;
  for (let commit = stable; ;) {
    const [parent = ""] = git(["show", "-s", "--format=%P", commit]).trim().split(" ");
    const now = releaseCut(git, commit);
    const before = parent === "" ? undefined : releaseCut(git, parent);
    if (now === undefined || before === undefined || !isAncestor(repo, now, before)) return bad;
    [bad, commit] = [before, parent];
  }
}
