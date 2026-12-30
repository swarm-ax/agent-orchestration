import * as fs from "node:fs";
import { join, resolve } from "node:path";
import process from "node:process";
import { parseArgs } from "node:util";

import * as hashMod from "./engine-source-hash.ts";

export { readGitBlobs } from "./engine-source-hash.ts";

const MARKER_DIR = "skills/agent-orchestration/engine-changes";
const DIR_PARTS = ["skills", "skills/agent-orchestration", MARKER_DIR] as const;
const MARKER_NAME = /^[0-9a-f]{12,64}$/u;
const ZERO_SHA = /^0+$/u;
const FULL_SHA = /^[0-9a-f]{40}$/u;
const EMPTY_BLOB = "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391";
const NO_OBJECT = "0".repeat(40);
// The only raw diff records a seal commit may have: an empty regular file added or removed.
const SEAL_RECORDS = new Set([
  `:000000 100644 ${NO_OBJECT} ${EMPTY_BLOB} A`,
  `:100644 000000 ${EMPTY_BLOB} ${NO_OBJECT} D`,
]);
const { O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW, R_OK } = fs.constants;
const CREATE_FLAGS = O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW;

export type MarkerEvaluation = {
  status: "unchanged" | "ok" | "missing";
  headHash: string;
  headFullHash: string;
  baseHash: string;
  markerPath: string;
  headInputs?: readonly string[];
  message?: string;
};
export type MarkerOptions = {
  baseRef?: string | undefined;
  headRef?: string | undefined;
  check?: boolean | undefined;
  mergeGroup?: boolean | undefined;
};
type MarkerRange = { baseRef: string; headRef: string };
export type MarkerRunResult = { exitCode: number; output: string };

function lstatOpt(path: string): fs.Stats | undefined {
  try {
    return fs.lstatSync(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
}

const isMarkerStat = (st: fs.Stats): boolean =>
  st.isFile() && st.size === 0 && (st.mode & 0o111) === 0 && (st.mode & 0o400) !== 0;

function badMarkerDir(root: string): string | undefined {
  for (const rel of DIR_PARTS) {
    const st = lstatOpt(join(root, rel));
    if (st === undefined) return undefined;
    if (!st.isDirectory()) return rel;
  }
  return undefined;
}

function readMarkers(root: string, rev: string | undefined): Set<string> {
  const markers = new Set<string>();
  if (rev === undefined) {
    const dir = join(root, MARKER_DIR);
    if (badMarkerDir(root) !== undefined || lstatOpt(dir) === undefined) return markers;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, e.name);
      const st = MARKER_NAME.test(e.name) ? lstatOpt(full) : undefined;
      if (st === undefined || !isMarkerStat(st)) continue;
      try {
        fs.accessSync(full, R_OK);
        markers.add(e.name);
      } catch {
        continue;
      }
    }
    return markers;
  }
  for (const entry of hashMod
    .runGit(root, ["ls-tree", "-l", "-z", rev, "--", `${MARKER_DIR}/`])
    .split("\0")) {
    const tab = entry.indexOf("\t");
    if (tab < 0) continue;
    const meta = entry.slice(0, tab).trim().split(/\s+/u);
    const full = entry.slice(tab + 1);
    const name = full.startsWith(`${MARKER_DIR}/`) ? full.slice(MARKER_DIR.length + 1) : "";
    if (meta[0] === "100644" && meta[1] === "blob" && meta[3] === "0" && MARKER_NAME.test(name))
      markers.add(name);
  }
  return markers;
}

function findMergeBase(root: string, base: string | undefined, headRef: string): string {
  const rawBase = base ?? process.env.CANDIDATE_BASE ?? "";
  const baseRef = rawBase === "" || ZERO_SHA.test(rawBase) ? "origin/main" : rawBase;
  return hashMod.runGit(root, ["merge-base", baseRef, headRef]).trim();
}

function isLandingEvent(env: NodeJS.ProcessEnv): boolean {
  const event = env.GITHUB_EVENT_NAME ?? "";
  const calledByLandQueue =
    ["workflow_dispatch", "schedule"].includes(event) && FULL_SHA.test(env.CANDIDATE_BASE ?? "");
  return event === "merge_group" || calledByLandQueue;
}

/**
 * Whether `commit` is a land-queue seal: one parent, and a diff that only adds or removes empty
 * regular marker files.
 */
export function isSealCommit(root: string, commit: string): boolean {
  const parents = hashMod.runGit(root, ["show", "-s", "--format=%P", commit]).trim().split(" ");
  if (parents.length !== 1) return false;
  const diff = ["diff-tree", "-r", "--no-renames", "--raw", "--no-abbrev", "-z"];
  const fields = hashMod.runGit(root, [...diff, parents[0] ?? "", commit]).split("\0");
  fields.pop();
  return (
    fields.length > 0 &&
    fields.every((field, i) =>
      i % 2 === 0
        ? SEAL_RECORDS.has(field)
        : field.startsWith(`${MARKER_DIR}/`) &&
          MARKER_NAME.test(field.slice(MARKER_DIR.length + 1)),
    )
  );
}

/** The leading merges of a batch, and the one-parent commits that follow the last of them. */
function batchChain(root: string, options: MarkerOptions) {
  const headRef = options.headRef ?? "HEAD";
  let previous = findMergeBase(root, options.baseRef, headRef);
  const args = ["rev-list", "--first-parent", "--reverse", "--parents", `${previous}..${headRef}`];
  const rows = hashMod.runGit(root, args).split("\n").filter(Boolean);
  const merges: MarkerRange[] = [];
  const tails: string[] = [];
  for (const row of rows) {
    const [commit = "", first, ...others] = row.split(" ");
    if (first === previous && others.length === 1 && tails.length === 0)
      merges.push({ baseRef: previous, headRef: commit });
    else if (first === previous && others.length === 0 && merges.length > 0) tails.push(commit);
    else return { merges: [], tails: [] };
    previous = commit;
  }
  return { merges, tails };
}

/** A sealed batch holds exactly the marker of its own engine sources. */
function checkSeal(root: string, options: MarkerOptions, allowNewRules = false): MarkerRunResult {
  const headRef = options.headRef ?? "HEAD";
  const { headFullHash } = evaluateMarker(root, options);
  const listed = hashMod.runGit(root, ["ls-tree", "-z", headRef, "--", `${MARKER_DIR}/`]);
  const markers = [...readMarkers(root, headRef)];
  const [name = ""] = markers;
  // The queue hashes with main's rules and this check with the batch's own, so a batch that changes
  // the rules may hold any new 64-hex name; the next batch is sealed by the new rules.
  const rules = "engine/tooling/engine-source-hash.ts";
  const newRules = () => {
    if (!allowNewRules || name.length !== 64) return false;
    const mergeBase = findMergeBase(root, options.baseRef, headRef);
    return (
      hashMod.runGit(root, ["diff", "--name-only", mergeBase, headRef, "--", rules]) !== "" &&
      !readMarkers(root, mergeBase).has(name)
    );
  };
  const single = listed.split("\0").filter(Boolean).length === 1 && markers.length === 1;
  if (single && (name === headFullHash || newRules())) return { exitCode: 0, output: "" };
  return {
    exitCode: 1,
    output: `the sealed batch must hold only ${MARKER_DIR}/${headFullHash}, as an empty file: rebuild the batch`,
  };
}

/** The verdict of a batch as a whole, or undefined when the single-range rule applies. */
function checkBatch(root: string, options: MarkerOptions): MarkerRunResult | undefined {
  const { merges, tails } = batchChain(root, options);
  const [tail] = tails;
  if (tail !== undefined) {
    if (tails.length === 1 && isSealCommit(root, tail)) return checkSeal(root, options, true);
    const touches = (commit: string) =>
      hashMod.runGit(root, ["diff", "--name-only", `${commit}^`, commit, "--", MARKER_DIR]) !== "";
    if (!tails.some(touches)) return undefined;
    const output =
      tails.length > 1
        ? `malformed batch tail: ${tails.length} one-parent commits follow the merges and they change markers, where only one seal may: rebuild the batch`
        : `commit ${tail.slice(0, 12)} is not a seal: it may only add or remove empty files in ${MARKER_DIR}/; rebuild the batch`;
    return { exitCode: 1, output };
  }
  if (merges.length < 2) return undefined;
  // A batch can already have the exact seal tree, so the planner skips an empty tail.
  if (checkSeal(root, options).exitCode === 0) return { exitCode: 0, output: "" };
  const missing = merges.filter((range) => evaluateMarker(root, range).status === "missing");
  const lines = missing.map(
    ({ headRef }) =>
      `merge ${headRef.slice(0, 12)} changes the engine without its own marker: run pnpm -C engine engine:marker in that PR`,
  );
  return { exitCode: missing.length > 0 ? 1 : 0, output: lines.join("\n") };
}

export function evaluateMarker(root: string, options: MarkerOptions = {}): MarkerEvaluation {
  const headRef = options.headRef ?? "HEAD";
  const mergeBase = findMergeBase(root, options.baseRef, headRef);
  const cache = new Map<string, string>();
  const selected = hashMod.sourceInputSelectionPaths();
  const specs = ["engine", ...selected.filter((p) => !p.startsWith("engine/"))];
  const fixed = new Set(selected);
  const hashOf = (rev: string) =>
    hashMod.computeSourceHash(hashMod.snapshotAtCommit(root, rev, cache, specs, fixed));
  const head = hashOf(headRef);
  const base = hashOf(mergeBase);
  const markerPath = `${MARKER_DIR}/${head.hash}`;
  const headInputs = [...new Set([...head.files, ...selected])];
  const hashes = { headHash: head.hash, headFullHash: head.fullHash, baseHash: base.hash };
  const common = { ...hashes, markerPath, headInputs };
  if (head.hash === base.hash) return { ...common, status: "unchanged" };
  const baseM = readMarkers(root, mergeBase);
  const headM = readMarkers(root, headRef === "HEAD" ? undefined : headRef);
  // Names only need to be added or removed against merge-base because merge_group S(HEAD) combines queued PRs.
  if ([...headM].some((n) => !baseM.has(n)) || [...baseM].some((n) => !headM.has(n)))
    return { ...common, status: "ok" };
  return {
    ...common,
    status: "missing",
    message: `add ${markerPath}: run pnpm -C engine engine:marker`,
  };
}

export function runEngineMarker(root: string, options: MarkerOptions = {}): MarkerRunResult {
  const batch =
    options.check === true && options.mergeGroup === true ? checkBatch(root, options) : undefined;
  if (batch !== undefined) return batch;
  const res = evaluateMarker(root, options);
  if (res.status === "unchanged") {
    const inputs = res.headInputs ?? [];
    const dirty =
      options.check !== true &&
      (options.headRef ?? "HEAD") === "HEAD" &&
      inputs.length > 0 &&
      hashMod.runGit(root, ["diff", "--name-only", "-z", "HEAD", "--", ...inputs]) !== "";
    const msg = dirty ? "commit first, then run pnpm -C engine engine:marker again" : "";
    return { exitCode: 0, output: msg };
  }
  if (res.status !== "missing") return { exitCode: 0, output: "" };
  if (options.check === true) return { exitCode: 1, output: res.message ?? "" };
  const badDir = badMarkerDir(root);
  if (badDir !== undefined) return { exitCode: 2, output: `remove ${badDir}: expected directory` };
  const fullPath = join(root, res.markerPath);
  const st = lstatOpt(fullPath);
  if (st !== undefined) {
    const msg = isMarkerStat(st)
      ? `marker ${res.headHash} already exists in the base: remove a superseded marker or add a change that gives a new S`
      : `remove ${res.markerPath}: not an empty regular file`;
    return { exitCode: 2, output: msg };
  }
  fs.mkdirSync(join(root, MARKER_DIR), { recursive: true });
  fs.closeSync(fs.openSync(fullPath, CREATE_FLAGS, 0o644));
  return { exitCode: 0, output: res.markerPath };
}

if (import.meta.main) {
  const { values: v } = parseArgs({
    options: {
      check: { type: "boolean", default: false },
      "merge-group": { type: "boolean", default: false },
      base: { type: "string" },
      head: { type: "string" },
      root: { type: "string" },
    },
  });
  const root = v.root !== undefined ? resolve(v.root) : resolve(import.meta.dirname, "../..");
  try {
    const r = runEngineMarker(root, {
      check: v.check,
      mergeGroup: v["merge-group"] || isLandingEvent(process.env),
      baseRef: v.base,
      headRef: v.head,
    });
    if (r.output !== "") (r.exitCode === 2 ? console.error : console.log)(r.output);
    process.exitCode = r.exitCode;
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exitCode = 2;
  }
}
