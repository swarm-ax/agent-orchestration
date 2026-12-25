// #617 P4b: `orch_repo_identity.ref_rows` over `reviewEntries` and `reviewGit`.
import { Buffer } from "node:buffer";

import { spawnExec } from "../../core/entry.ts";
import type { PyObject } from "../landing/forge/py-json.ts";
import { repoKey } from "../landing/identity.ts";
import { ledgerRefKey } from "./ledger-fields.ts";
import { reviewEntries, type Entry } from "./ledger-read.ts";
import { isCommitSha, reviewGit, type Git } from "./refs.ts";

export type ReaderShadowMatch = (
  row: Readonly<Record<string, unknown>>,
  admitted: boolean,
  reader: string,
  repo?: unknown,
) => boolean;
export type RefRowsOptions = {
  readonly events?: readonly string[] | null;
  readonly strict?: boolean;
  readonly shadowMatch?: ReaderShadowMatch;
  readonly git?: Git;
};

const FIELDS = ["base", "head", "delta_from", "old_base", "old_head"] as const;
const shasOf = (row: PyObject): string[] =>
  FIELDS.flatMap((f) => {
    const v = row.get(f);
    return typeof v === "string" && isCommitSha(v) ? [v] : [];
  });
const GIT_PIN = { GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "", GIT_OPTIONAL_LOCKS: "0" };

/** `orch_repo_identity.ref_rows`: matches rows whose full commit SHAs exist in `repoDir`. */
export function refRows(
  path: string,
  ref: unknown,
  names: Set<string>,
  repoDir: string,
  options: RefRowsOptions = {},
): Entry[] {
  const { events = null, strict = false, shadowMatch = (_r, ok) => ok } = options;
  const env = { ...process.env, ...GIT_PIN };
  const git = options.git ?? reviewGit(spawnExec, { cwd: repoDir, env, keepEnv: Object.keys(env) });
  const refKey = ledgerRefKey(ref);
  const rows: Entry[] = [];
  const commits = new Set<string>();
  for (const [pos, row] of reviewEntries(path, events === null ? { strict } : { events, strict })) {
    const shas = shasOf(row);
    if (shas.length === 0) continue;
    const [repo, rref, event] = [row.get("repo"), row.get("ref"), row.get("event")];
    if (!shadowMatch({ repo, ref: rref, event }, ledgerRefKey(rref) === refKey, "checkout", repo))
      continue;
    rows.push([pos, row]);
    for (const sha of shas) commits.add(sha);
  }
  if (commits.size === 0) return rows;
  const batch = Buffer.from([...commits].map((sha) => `${sha}\n`).join(""));
  const out = git(["cat-file", "--batch-check=%(objectname) %(objecttype)"], batch).stdout;
  const present = new Set(
    out
      .split("\n")
      .filter((l) => l.endsWith(" commit"))
      .map((l) => l.split(" ")[0] ?? ""),
  );
  for (const [, row] of rows) {
    const repo = row.get("repo");
    if (typeof repo === "string" && shasOf(row).some((sha) => present.has(sha)))
      names.add(repoKey(repo));
  }
  return rows;
}
