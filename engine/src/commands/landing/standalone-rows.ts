/** Landing rows the engine passes over when it answers without Python (#618 LA-2). */
import * as rev from "../review/entry.ts";
import * as ld from "./entry.ts";

/** A named project's own plain claim, skipped as a forge item's is. */
export function benignOwn(r: rev.Row, p: ld.LandingPolicy): boolean {
  const claims = r.event === "implementation" || r.event === "select";
  if (!claims || !p.fixedRepo || r.ref !== p.ref || ld.aliasRepo(r.repo, p.aliases) !== p.repo)
    return false;
  const blocked = [r.blocking, r.disputed_authorship, r.author_conflict, r.findings, r.result];
  return !blocked.some((value) => rev.truthy(value));
}
