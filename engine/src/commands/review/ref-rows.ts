// #617 P4b: `orch_repo_identity.ref_rows` over `reviewEntries` and `reviewGit`.
import { Buffer } from "node:buffer";

import { spawnExec } from "../../core/entry.ts";
import type { PyObject } from "../landing/forge/py-json.ts";
import { repoKey } from "../landing/identity.ts";
import { ledgerRefKey } from "./ledger-fields.ts";
import { reviewEntries, type Entry } from "./ledger-read.ts";
import { isCommitSha, reviewGit, type Git } from "./refs.ts";

type RowMap = Readonly<Record<string, unknown>>;
export type ReaderShadowMatch = (r: RowMap, ok: boolean, reader: string, repo?: unknown) => boolean;
export type RefRowsOptions = {
  events?: readonly string[] | null;
  strict?: boolean;
  shadowMatch?: ReaderShadowMatch;
  git?: Git;
};
const FIELDS = ["base", "head", "delta_from", "old_base", "old_head"];
const shas = (row: PyObject): string[] =>
  FIELDS.flatMap((f) => {
    const v = row.get(f);
    return typeof v === "string" && isCommitSha(v) ? [v] : [];
  });

export function refRows(
  path: string,
  ref: unknown,
  names: Set<string>,
  dir: string,
  o: RefRowsOptions = {},
): Entry[] {
  const { events = null, strict = false, shadowMatch = (_r, ok) => ok } = o;
  const env = {
    ...process.env,
    GIT_NO_LAZY_FETCH: "1",
    GIT_ALLOW_PROTOCOL: "",
    GIT_OPTIONAL_LOCKS: "0",
  };
  const git = o.git ?? reviewGit(spawnExec, { cwd: dir, env, keepEnv: Object.keys(env) });
  const [rk, rows, ids] = [ledgerRefKey(ref), [] as Entry[], new Set<string>()];
  for (const [pos, row] of reviewEntries(path, events ? { events, strict } : { strict })) {
    const found = shas(row);
    const [repo, rf, event] = [row.get("repo"), row.get("ref"), row.get("event")];
    const ok =
      found.length > 0 &&
      shadowMatch({ repo, ref: rf, event }, ledgerRefKey(rf) === rk, "checkout", repo);
    if (!ok) continue;
    rows.push([pos, row]);
    for (const s of found) ids.add(s);
  }
  if (!ids.size) return rows;
  const out = git(
    ["cat-file", "--batch-check=%(objectname) %(objecttype)"],
    Buffer.from(`${[...ids].join("\n")}\n`),
  );
  const live = new Set(
    out.stdout
      .split("\n")
      .filter((l) => l.endsWith(" commit"))
      .map((l) => l.split(" ")[0]),
  );
  for (const [, r] of rows)
    if (typeof r.get("repo") === "string" && shas(r).some((s) => live.has(s)))
      names.add(repoKey(r.get("repo") as string));
  return rows;
}
