import { pyStrip } from "../../commands-dispatch/pycompat.ts";
import type { AliasRequest, Subject } from "./alias-request.ts";
import { claim } from "./plan-identity.ts";

type PlanEdge = {
  /** The subject, with the rows of each tied plan unresolved. */
  readonly subject: Subject;
  /** The hold of the plan that overlaps the request. */
  readonly action: string | null;
};

const sha = (value: unknown) => (typeof value === "string" ? pyStrip(value).toLowerCase() : "");

/** What the reviewed local plans say about the request. `undefined` keeps main's answer. */
export function planEdge(request: AliasRequest, subject: Subject): PlanEdge | undefined {
  const worked = new Set<unknown>();
  for (const [, row] of request.entries) {
    const ref = row.get("ref");
    if (typeof ref !== "string" || claim(ref) || sha(row.get("base")) !== sha(request.base))
      continue;
    if (row.get("event") === "implementation") worked.add(ref);
    else if (row.get("event") === "review-round" && worked.has(ref)) return undefined;
  }
  return { subject, action: null };
}

/** Whether a row without a proven authority may be another project's. `undefined` keeps main's answer. */
export const uncertainExternal = (raw: string): boolean | undefined =>
  raw.includes("/") ? true : undefined;
