// Tail invalidation predicate and lightweight side-file fingerprints for E3 dispatch-check.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

import type { PyObject } from "../commands/landing/forge/py-json.ts";
import { repoAliases } from "../commands/landing/identity.ts";
import {
  captureLedgerRevision,
  createInvalidates,
  unaffectedTail,
  type LedgerRevision,
  type TailInvalidates,
} from "../commands/review/entry-e1.ts";
import { preference, type YamlMap } from "../core/entry.ts";

export type SideStamps = readonly string[];
export type { LedgerRevision, TailInvalidates };

function fp(path: string): string {
  const s = statSync(path, { bigint: true, throwIfNoEntry: false });
  if (s === undefined) return "absent";
  const tag = `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
  if (!s.isFile() || s.size > 65_536n) return `s:${tag}`;
  try {
    return `d:${readFileSync(path, "latin1")}`;
  } catch {
    return `e:${tag}`;
  }
}

function gitHeadFp(root: string): string {
  const dot = join(root, ".git");
  const raw = fp(dot);
  const dir = raw.startsWith("d:gitdir:")
    ? resolve(root, raw.slice(9).trim())
    : raw.startsWith("s:")
      ? dot
      : undefined;
  if (dir === undefined) return "nogit";
  const head = fp(join(dir, "HEAD"));
  const ref = head.startsWith("d:ref:") ? fp(join(dir, head.slice(6).trim())) : "";
  return `${head}|${ref}|${fp(join(dir, "packed-refs"))}`;
}

function plansFp(dir: string): string {
  try {
    return readdirSync(dir)
      .filter((n) => n.endsWith(".md"))
      .sort()
      .map((n) => `${n}=${fp(join(dir, n))}`)
      .join("\0");
  } catch {
    return "absent";
  }
}

export const captureSideStamps = (
  a: string,
  root: string,
  real: string | undefined,
  plans: string,
): SideStamps => [
  fp(a),
  fp(join(root, "AGENTS.md")),
  fp(join(root, ".agents", "orchestration.md")),
  gitHeadFp(root),
  real === undefined ? "absent" : fp(`${real}.gates.json`),
  plansFp(plans),
];

export function buildDispatchInvalidates(
  assets: YamlMap,
  row: Readonly<Record<string, unknown>>,
  t: {
    repo: string;
    ref: string;
    run: string;
    boundWorkerRun?: string;
    rounds: readonly PyObject[];
  },
): TailInvalidates {
  const runs = new Set<string>();
  const add = (v: unknown) => {
    if (typeof v === "string" && v !== "") runs.add(v);
  };
  add(row.run_id);
  add(t.run);
  add(t.boundWorkerRun);
  for (const r of t.rounds) add(r.get("run_id"));
  const linked = Array.isArray(row.linked_issues)
    ? row.linked_issues.filter((x): x is string => typeof x === "string")
    : [];
  return createInvalidates({
    targetRepos: [t.repo],
    aliases: repoAliases(assets),
    targetRefs: [t.ref],
    ...(linked.length > 0 ? { linkedIssues: linked } : {}),
    targetRunIds: [...runs],
    repoTransfers: preference(assets, "review.repo_transfers"),
    legacyItemRefs: preference(assets, "review.legacy_item_refs"),
  });
}

export function checkDispatchTail(
  real: string,
  beforeRev: LedgerRevision,
  invalidates: TailInvalidates,
  side?: { before: SideStamps; assetsPath: string; repoRoot: string; plansDir: string },
): LedgerRevision | null {
  if (side !== undefined) {
    const now = captureSideStamps(side.assetsPath, side.repoRoot, real, side.plansDir);
    if (now.length !== side.before.length || !now.every((v, i) => v === side.before[i]))
      return null;
  }
  const afterRev = captureLedgerRevision(real);
  return unaffectedTail(beforeRev, afterRev, real, invalidates) ? afterRev : null;
}
