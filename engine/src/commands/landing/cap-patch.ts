// The two patches that the end of `patch_hold_detail` (orch_cap_update.py) compares, and its answer.
import { spawnSync } from "node:child_process";

import { gitEnv, GIT_SPAWN_CODE, GIT_TIMEOUT_CODE, GIT_TIMEOUT_MS } from "../../core/entry.ts";
import { pythonRegex } from "../../parity/regex.ts";
import * as rev from "../review/entry.ts";
import { localEnv } from "../review/node-correction-authors.ts";
import { Defer } from "../review/report-text.ts";
import type { CapRange as Range } from "./cap-recovery.ts";
import { detectDiffEffects, detectReplayEffects } from "./git-effects.ts";
import type { RC } from "./node-reviews.ts";
import { surrogateEscapeDecode } from "./remote-name.ts";

type Patch = { id: string; normalized: string; files: Map<string, string> };

/** The one ID of a patch, or an empty string where Python has none. */
function verbatimPatchId(rc: RC, bytes: string): string {
  if (bytes === "") return "";
  // scriptc accepts string stdin. Latin-1 sends each code unit back as its original
  // byte, even for unquoted paths and text that the UTF-8 Git port would reject.
  const result = spawnSync("git", ["--no-replace-objects", "patch-id", "--verbatim"], {
    cwd: rc.pre.repoDir,
    env: gitEnv(rc.o.env, Object.keys(rc.o.env)),
    input: bytes,
    encoding: "latin1",
    timeout: GIT_TIMEOUT_MS,
    killSignal: "SIGKILL",
    maxBuffer: Number.POSITIVE_INFINITY,
  });
  if (result.error) throw new Defer("cap patch-id failed");
  const ids = result.status === 0 ? result.stdout.trim().split(pythonRegex(String.raw`\s+`)) : [];
  return ids.length === 2 ? (ids[0] ?? "") : "";
}

// Python compares the verbatim patch ID and the normalized bytes. Latin-1 keeps one code unit
// per byte, including CR, binary patches and Git's quoted path headers.
const indexLine = pythonRegex(String.raw`^index [0-9a-f]+\.\.[0-9a-f]+(?: [0-7]+)?\n`, "gm");
const hunk = pythonRegex(String.raw`^@@ -[0-9]+(,[0-9]+)? \+[0-9]+(,[0-9]+)? @@`, "gm");
const flags =
  "--no-ext-diff --no-textconv --no-color --no-renames --binary --full-index --src-prefix=a/ --dst-prefix=b/ --unified=3 --submodule=short --ignore-submodules=none";

function shownPath(key: string) {
  let path = "";
  for (const ch of surrogateEscapeDecode(Buffer.from(key, "latin1"))) {
    const code = ch.codePointAt(0) ?? 0;
    path += code >= 0xdc80 && code <= 0xdcff ? "\\x" + (code - 0xdc00).toString(16) : ch;
  }
  return path;
}

/** `_review_patch_id`: a patch without one ID has no identity and names no file. */
function patch(rc: RC, range: Range, replayed: boolean): Patch {
  const files = new Map<string, string>();
  const env = localEnv(rc.o.env);
  const options = { cwd: rc.pre.repoDir, env, keepEnv: Object.keys(env) };
  const git = rev.reviewGit(rc.exec, options);
  const diff = git([
    ...SAFE_GIT.slice(2),
    "diff",
    ...flags.split(" "),
    range.base,
    range.head,
    "--",
  ]);
  if (
    diff.code !== 0 &&
    (!replayed || diff.code === GIT_TIMEOUT_CODE || diff.code === GIT_SPAWN_CODE)
  )
    throw new Defer("cap patch diff");
  const bytes = diff.code === 0 ? Buffer.from(diff.stdoutBytes).toString("latin1") : "";
  const id = verbatimPatchId(rc, bytes);
  if (id === "") return { id, normalized: "", files };
  const normalized = bytes.replace(indexLine, "").replace(hunk, "@@ -0$1 +0$2 @@");
  for (const section of ("\n" + normalized.slice(0, -1)).split("\ndiff --git ").slice(1)) {
    const end = section.indexOf("\n");
    const header = section.slice(0, end);
    const path = header.slice(2, (header.length - 1) / 2);
    const key = header === "a/" + path + " b/" + path ? path : header;
    files.set(key, section.slice(end + 1));
  }
  return { id, normalized, files };
}

const SAFE_GIT =
  "--no-replace-objects --no-lazy-fetch -c core.fsmonitor=false -c core.hooksPath=/dev/null".split(
    " ",
  );

/** Pure pre-effect guard for automatic merge verification (`remergeEmpty`). */
export function requireIsolatedMerge(rc: RC, sha: string): void {
  if (!rev.isCommitSha(sha)) throw new Defer("cap automatic merge");
  const revRes = rc.git([...SAFE_GIT, "rev-list", "--parents", "-n", "1", sha]);
  const parents = revRes.code === 0 ? revRes.text.trim().split(" ").slice(1) : [];
  const [p1 = "", p2 = ""] = parents;
  if (parents.length !== 2) throw new Defer("cap automatic merge");
  const mbRes = rc.git([...SAFE_GIT, "merge-base", "--all", p1, p2]);
  const bases = mbRes.code === 0 ? mbRes.text.trim().split("\n").filter(rev.isCommitSha) : [];
  const mergeBase = bases[0];
  if (bases.length !== 1 || mergeBase === undefined) throw new Defer("cap automatic merge");
  const opts = { mergeBase, ours: p1, theirs: p2, target: sha, includeDiffDrivers: false };
  if (!detectReplayEffects(rc.git, { ...opts, env: rc.o.env }).isolated)
    throw new Defer("cap automatic merge");
}

/** Defer before replay if a supplied-base diff needs missing promisor objects. */
export function requireLocalDiff(git: rev.Git, range: Range, env: RC["o"]["env"]): void {
  const opts = { from: range.base, to: range.head, includeDiffDrivers: false, env };
  const { kinds } = detectDiffEffects(git, opts);
  if (kinds.includes("partial-object") || kinds.includes("unreadable"))
    throw new Defer("cap patch diff");
}

/** The end of `patch_hold_detail`: name the changed files, or refuse an equal but unproven patch. */
export function patchRefusal(
  rc: RC,
  old: Range,
  next: Range,
  close: string,
  replayed: boolean,
): { reason: string; action: string } {
  const before = patch(rc, old, replayed);
  const after = patch(rc, next, replayed);
  if (before.id === after.id && before.normalized === after.normalized)
    return { reason: "post-cap-range-ineligible", action: close };
  const keys = new Set([...before.files.keys(), ...after.files.keys()]);
  const paths = [...keys]
    .filter((k) => before.files.get(k) !== after.files.get(k))
    .sort()
    .map(shownPath)
    .join(", ");
  const prefix = paths ? "the PR patch changed after the cap (" + paths + "), so " : "";
  return { reason: "post-cap-patch-changed", action: prefix + close };
}
