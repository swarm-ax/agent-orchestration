import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { join, resolve } from "node:path";
import process from "node:process";
import { parseArgs } from "node:util";

import * as hashMod from "./engine-source-hash.ts";

const MARKER_DIR = "skills/agent-orchestration/engine-changes";
const DIR_PARTS = ["skills", "skills/agent-orchestration", MARKER_DIR] as const;
const MARKER_NAME = /^[0-9a-f]{12,64}$/u;
const ZERO_SHA = /^0+$/u;
const PREFETCH_RE = /^(?:engine\/(?:src|tooling\/(?:guard|cross))\/|(?!engine\/))/u;
const TEST_RE = /\.test\.[^/]+$/u;
const { O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW, R_OK } = fs.constants;
const CREATE_FLAGS = O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW;

export type MarkerEvaluation = {
  status: "unchanged" | "ok" | "missing";
  headHash: string;
  baseHash: string;
  markerPath: string;
  headInputs?: readonly string[];
  message?: string;
};
export type MarkerOptions = {
  baseRef?: string | undefined;
  headRef?: string | undefined;
  check?: boolean | undefined;
};
export type MarkerRunResult = { exitCode: number; output: string };

function runGit(root: string, args: readonly string[]): string {
  const res = spawnSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
  if (res.error !== undefined) throw res.error;
  if (res.status !== 0) throw new Error(`git ${args[0] ?? ""} failed: ${res.stderr.trim()}`);
  return res.stdout;
}

export function readGitBlobs(
  root: string,
  shas: readonly string[],
  cache: Map<string, string>,
): void {
  const missing = [...new Set(shas)].filter((s) => !cache.has(s));
  if (missing.length === 0) return;
  const opts = { cwd: root, input: `${missing.join("\n")}\n`, maxBuffer: 64 * 1024 * 1024 };
  const res = spawnSync("git", ["cat-file", "--batch"], opts);
  if (res.error !== undefined) throw res.error;
  if (res.status !== 0) throw new Error(`git cat-file: ${res.stderr.toString("utf8").trim()}`);
  let off = 0;
  for (const sha of missing) {
    const nl = res.stdout.indexOf(0x0a, off);
    if (nl < 0) throw new Error(`unexpected EOF reading git blob ${sha}`);
    const [, kind, rawLen] = res.stdout.subarray(off, nl).toString("utf8").split(" ");
    off = nl + 1;
    if (kind !== "blob") throw new Error(`missing or non-blob git object ${sha}`);
    const len = Number(rawLen);
    if (!Number.isSafeInteger(len) || len < 0) throw new Error(`invalid blob length: ${sha}`);
    cache.set(sha, res.stdout.subarray(off, off + len).toString("utf8"));
    off += len + 1;
  }
}

function snapshotAtCommit(
  root: string,
  rev: string,
  cache: Map<string, string>,
  specs: readonly string[],
  fixed: ReadonlySet<string>,
): hashMod.RepoSnapshot {
  const tree = new Map<string, string>();
  const shas: string[] = [];
  for (const entry of runGit(root, ["ls-tree", "-r", "-z", rev, "--", ...specs]).split("\0")) {
    const tab = entry.indexOf("\t");
    if (tab < 0) continue;
    const [, kind, sha] = entry.slice(0, tab).split(" ");
    const p = entry.slice(tab + 1);
    if (kind !== "blob" || sha === undefined) continue;
    tree.set(p, sha);
    if (!cache.has(sha) && (fixed.has(p) || (PREFETCH_RE.test(p) && !TEST_RE.test(p))))
      shas.push(sha);
  }
  readGitBlobs(root, shas, cache);
  const files = new Map<string, () => string>();
  for (const [p, sha] of tree) {
    files.set(p, () => {
      if (!cache.has(sha)) readGitBlobs(root, [sha], cache);
      return cache.get(sha) ?? "";
    });
  }
  return { files };
}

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
  for (const entry of runGit(root, ["ls-tree", "-l", "-z", rev, "--", `${MARKER_DIR}/`]).split(
    "\0",
  )) {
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

export function evaluateMarker(root: string, options: MarkerOptions = {}): MarkerEvaluation {
  const headRef = options.headRef ?? "HEAD";
  const rawBase = options.baseRef ?? process.env.CANDIDATE_BASE ?? "";
  const baseRef = rawBase === "" || ZERO_SHA.test(rawBase) ? "origin/main" : rawBase;
  const mergeBase = runGit(root, ["merge-base", baseRef, headRef]).trim();
  const cache = new Map<string, string>();
  const selected = hashMod.sourceInputSelectionPaths();
  const specs = ["engine", ...selected.filter((p) => !p.startsWith("engine/"))];
  const fixed = new Set(selected);
  const hashOf = (rev: string) =>
    hashMod.computeSourceHash(snapshotAtCommit(root, rev, cache, specs, fixed));
  const head = hashOf(headRef);
  const base = hashOf(mergeBase);
  const markerPath = `${MARKER_DIR}/${head.hash}`;
  const headInputs = [...new Set([...head.files, ...selected])];
  const common = { headHash: head.hash, baseHash: base.hash, markerPath, headInputs };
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
  const res = evaluateMarker(root, options);
  if (res.status === "unchanged") {
    const inputs = res.headInputs ?? [];
    const dirty =
      options.check !== true &&
      (options.headRef ?? "HEAD") === "HEAD" &&
      inputs.length > 0 &&
      runGit(root, ["diff", "--name-only", "-z", "HEAD", "--", ...inputs]) !== "";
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
      base: { type: "string" },
      head: { type: "string" },
      root: { type: "string" },
    },
  });
  const root = v.root !== undefined ? resolve(v.root) : resolve(import.meta.dirname, "../..");
  try {
    const r = runEngineMarker(root, { check: v.check, baseRef: v.base, headRef: v.head });
    if (r.output !== "") (r.exitCode === 2 ? console.error : console.log)(r.output);
    process.exitCode = r.exitCode;
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exitCode = 2;
  }
}
