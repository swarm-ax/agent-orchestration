// The range an admission probe takes for the live one, so that what the ledger, the receipt and the
// checkout decide defers before the forge is asked (#617).
import { orLikely } from "../../slice-router/wrote.ts";
import type { Entry } from "../review/ledger-read.ts";
import { Defer } from "../review/report-text.ts";
import { optStr } from "./command.ts";
import type { LandArgs } from "./command.ts";
import { forgeRef, parseForgeItem } from "./forge-item.ts";
import { get, isDict } from "./forge/py-json.ts";
import type { PyJson, PyObject } from "./forge/py-json.ts";
import type { RangeReadPorts } from "./forge/range-read.ts";
import type { StateFiles } from "./forge/state-files.ts";

/** The range `a` names for its target: the stored result's, else its receipt's, its own, or the one
 * the newest review of its ref read. `undefined` where nothing names one. */
export function likelyRange(
  a: LandArgs,
  files: StateFiles,
  entries: () => readonly Entry[],
): PyObject | undefined {
  const approved = a["_approved_range"] as PyJson | undefined;
  // A stored range spells a field the forge left out as null.
  if (approved !== undefined && isDict(approved))
    return new Map([...approved].filter(([, value]) => value !== null));
  const item = parseForgeItem(optStr(a, "target") ?? "");
  if (item === undefined) return undefined;
  const target = forgeRef(item);
  const of = (base: unknown, head: unknown, branch: PyJson = "main"): PyObject | undefined =>
    typeof base === "string" && typeof head === "string"
      ? new Map<string, PyJson>([
          ["repo", item.repo],
          ["target", target],
          ["base", base],
          ["base_ref", branch],
          ["head", head],
          ["draft", false],
        ])
      : undefined;
  const path = optStr(a, "receipt");
  if (path !== undefined) {
    let saved: PyJson;
    try {
      saved = files.readJson(path);
    } catch (error) {
      if (error instanceof Defer) throw error;
      return undefined;
    }
    if (!isDict(saved)) return undefined;
    return of(get(saved, "base_tip"), get(saved, "head"), get(saved, "base_ref"));
  }
  const ref = optStr(a, "plan_ref") ?? target;
  const row = entries().findLast(
    ([, seen]) => seen.get("event") === "review-round" && seen.get("ref") === ref,
  );
  return of(optStr(a, "base"), optStr(a, "head")) ?? of(row?.[1].get("base"), row?.[1].get("head"));
}

/** `ports`, whose calls after the read a landing's admission probe answers from the likely range. */
export function probedRange(
  ports: RangeReadPorts,
  likely: () => PyObject | undefined,
): RangeReadPorts {
  return {
    hasForgeRepo: (root, repo) => ports.hasForgeRepo(root, repo),
    read: (x) => ports.read(x),
    oneCallState: (x) =>
      orLikely(
        () => ports.oneCallState(x),
        () => {
          const seen = likely();
          const issues: PyJson[] = [];
          return seen && [seen.get("head") ?? null, seen.get("base_ref") ?? null, issues];
        },
      ),
    adapterAdmission: (x, current) =>
      orLikely(
        () => ports.adapterAdmission(x, current),
        () => null,
      ),
    closingIssues: (ref, head, branch) =>
      orLikely(
        () => ports.closingIssues(ref, head, branch),
        () => [],
      ),
  };
}
