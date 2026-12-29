// A local plan may also be evidence of a project-name conflict. Check that
// independently of plan ancestry, including for rows on another base.
import { itemNamesRow } from "../../host/item-relation.ts";
import type { PyObject } from "../landing/forge/py-json.ts";
import type { Aliases } from "../landing/identity.ts";
import { complete, derive } from "../shared/identity-sources.ts";
import { declaredNames, disjointFrom, recordedCommits, sharedCommit } from "./foreign-rows.ts";
import { inputGit } from "./node-cap-hooks.ts";
import { decodeRow } from "./round-scope.ts";
import type { ScopeRelationContext } from "./scope-related.ts";

export type LocalEvidence = "plan" | "not-plan" | "invalid" | "uncertain";

export function localEvidence(
  target: { repo: string; base?: string | undefined; head?: string | undefined },
  number: string,
  names: (label: string) => boolean,
  aliases: Aliases,
  ctx: ScopeRelationContext,
) {
  const { cwd, env } = ctx.where;
  let history: readonly string[] | undefined;
  const absent = new Set<string>();
  const git = inputGit(cwd, env);
  function independent(entry: PyObject, project: string): boolean {
    const commits = new Set(recordedCommits(entry));
    // Never query Git during a locked rescan. Newly seen evidence goes to Python.
    if (ctx.locked === true || commits.has(target.base ?? "") || commits.has(target.head ?? ""))
      return false;
    if (!disjointFrom(project, target.repo, aliases, () => (history ??= declaredNames(cwd, git))))
      return false;
    // Reuse only proven misses within this scan, including across overlapping ranges.
    for (const id of commits) if (absent.has(id)) commits.delete(id);
    if (sharedCommit(git, commits) !== false) return false;
    for (const id of commits) absent.add(id);
    return true;
  }

  return (
    entry: PyObject,
    plain: Record<string, unknown>,
    project: string,
    collides: boolean,
  ): LocalEvidence => {
    try {
      const decoded = decodeRow(entry);
      const source = derive(entry, () => decoded);
      const status =
        decoded?.[0] !== "local" ? "invalid" : complete(source.derivation) ? "plan" : "not-plan";
      if (project === target.repo) return status;
      // A percent sign asks for discovery, but does not itself name an item.
      const mention = itemNamesRow(plain, names);
      if (mention === false) return status;
      if (!source.keys.includes("item:" + number))
        return mention === "encoded" && collides ? "uncertain" : status;
      return independent(entry, project) ? status : "uncertain";
    } catch {
      return "uncertain";
    }
  };
}
