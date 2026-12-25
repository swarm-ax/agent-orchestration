import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import process from "node:process";
import { parseArgs } from "node:util";

import {
  SOURCE_HASH_INPUTS,
  computeSourceHash,
  sourceInputSelectionPaths,
  type RepoSnapshot,
} from "./engine-source-hash.ts";

const MARKER_DIR = "skills/agent-orchestration/engine-changes";
const MARKER_NAME = /^[0-9a-f]{12,64}$/u;
const ZERO_SHA = /^0+$/u;
const PREFETCH_RE = /^(?:engine\/(?:src|tooling\/(?:guard|cross))\/|(?!engine\/))/u;
const TEST_RE = /\.test\.[^/]+$/u;

export type MarkerEvaluation = {
  readonly status: "unchanged" | "ok" | "missing";
  readonly headHash: string;
  readonly baseHash: string;
  readonly markerPath: string;
  readonly message?: string;
};
export type MarkerOptions = {
  readonly baseRef?: string | undefined;
  readonly headRef?: string | undefined;
  readonly check?: boolean | undefined;
};
export type MarkerRunResult = { readonly exitCode: number; readonly output: string };

function runGit(root: string, args: readonly string[]): string {
  const res = spawnSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
  if (res.error !== undefined) throw res.error;
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr.trim() || String(res.status)}`);
  }
  return res.stdout;
}

function readGitBlobs(root: string, shas: readonly string[], cache: Map<string, string>): void {
  const missing = [...new Set(shas)].filter((sha) => !cache.has(sha));
  if (missing.length === 0) return;
  const res = spawnSync("git", ["cat-file", "--batch"], {
    cwd: root,
    input: `${missing.join("\n")}\n`,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (res.error !== undefined) throw res.error;
  if (res.status !== 0)
    throw new Error(`git cat-file failed: ${res.stderr.toString("utf8").trim()}`);
  let offset = 0;
  for (const sha of missing) {
    const nl = res.stdout.indexOf(0x0a, offset);
    if (nl < 0) throw new Error(`unexpected EOF reading git blob ${sha}`);
    const [, kind, rawLen] = res.stdout.subarray(offset, nl).toString("utf8").split(" ");
    offset = nl + 1;
    if (kind === "missing") continue;
    const len = Number(rawLen);
    if (!Number.isSafeInteger(len) || len < 0) throw new Error(`invalid blob length: ${sha}`);
    cache.set(sha, res.stdout.subarray(offset, offset + len).toString("utf8"));
    offset += len + 1;
  }
}

function snapshotAtCommit(
  root: string,
  rev: string,
  cache: Map<string, string>,
  pathspecs: readonly string[],
  fixed: ReadonlySet<string>,
): RepoSnapshot {
  const tree = new Map<string, string>();
  const shas: string[] = [];
  for (const entry of runGit(root, ["ls-tree", "-r", "-z", rev, "--", ...pathspecs]).split("\0")) {
    const tab = entry.indexOf("\t");
    if (tab < 0) continue;
    const [, kind, sha] = entry.slice(0, tab).split(" ");
    const path = entry.slice(tab + 1);
    if (kind !== "blob" || sha === undefined) continue;
    tree.set(path, sha);
    if (!cache.has(sha) && (fixed.has(path) || (PREFETCH_RE.test(path) && !TEST_RE.test(path)))) {
      shas.push(sha);
    }
  }
  readGitBlobs(root, shas, cache);
  const files = new Map<string, () => string>();
  for (const [path, sha] of tree) {
    files.set(path, () => {
      if (!cache.has(sha)) readGitBlobs(root, [sha], cache);
      return cache.get(sha) ?? "";
    });
  }
  return { files };
}

function readMarkers(root: string, rev: string | undefined): Set<string> {
  const markers = new Set<string>();
  if (rev === undefined) {
    const dir = join(root, MARKER_DIR);
    if (!existsSync(dir)) return markers;
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.isFile() && MARKER_NAME.test(e.name) && statSync(join(dir, e.name)).size === 0)
        markers.add(e.name);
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
    if (meta[1] === "blob" && meta[3] === "0" && MARKER_NAME.test(name)) markers.add(name);
  }
  return markers;
}

export function evaluateMarker(root: string, options: MarkerOptions = {}): MarkerEvaluation {
  const headRef = options.headRef ?? "HEAD";
  const rawBase = options.baseRef ?? process.env.CANDIDATE_BASE;
  const baseRef =
    rawBase === undefined || rawBase === "" || ZERO_SHA.test(rawBase) ? "origin/main" : rawBase;
  const mergeBase = runGit(root, ["merge-base", baseRef, headRef]).trim();
  const cache = new Map<string, string>();
  const selected = sourceInputSelectionPaths(SOURCE_HASH_INPUTS);
  const fixed = new Set(selected);
  const pathspecs = ["engine", ...selected.filter((p) => !p.startsWith("engine/"))];
  const hashCommit = (rev: string): string =>
    computeSourceHash(snapshotAtCommit(root, rev, cache, pathspecs, fixed)).hash;
  const headHash = hashCommit(headRef);
  const baseHash = hashCommit(mergeBase);
  const markerPath = `${MARKER_DIR}/${headHash}`;
  if (headHash === baseHash) return { status: "unchanged", headHash, baseHash, markerPath };

  const baseMarkers = readMarkers(root, mergeBase);
  const headMarkers = readMarkers(root, headRef === "HEAD" ? undefined : headRef);
  const added = [...headMarkers].some((name) => !baseMarkers.has(name));
  const reverted = [...baseMarkers]
    .filter((name) => !headMarkers.has(name))
    .some((name) => {
      const parent =
        runGit(root, [
          "log",
          "-n",
          "1",
          "--diff-filter=A",
          "--format=%P",
          mergeBase,
          "--",
          `${MARKER_DIR}/${name}`,
        ])
          .trim()
          .split(/\s+/u)[0] ?? "";
      return parent !== "" && hashCommit(parent) === headHash;
    });
  if (added || reverted) return { status: "ok", headHash, baseHash, markerPath };
  return {
    status: "missing",
    headHash,
    baseHash,
    markerPath,
    message: `add ${markerPath}: run pnpm -C engine engine:marker`,
  };
}

export function runEngineMarker(root: string, options: MarkerOptions = {}): MarkerRunResult {
  const res = evaluateMarker(root, options);
  if (res.status !== "missing") return { exitCode: 0, output: "" };
  if (options.check === true) return { exitCode: 1, output: res.message ?? "" };
  const fullPath = join(root, res.markerPath);
  if (!existsSync(fullPath)) {
    mkdirSync(join(root, MARKER_DIR), { recursive: true });
    writeFileSync(fullPath, "");
  }
  return { exitCode: 0, output: res.markerPath };
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      check: { type: "boolean", default: false },
      base: { type: "string" },
      head: { type: "string" },
      root: { type: "string" },
    },
  });
  const root =
    values.root !== undefined ? resolve(values.root) : resolve(import.meta.dirname, "../..");
  try {
    const { exitCode, output } = runEngineMarker(root, {
      check: values.check,
      baseRef: values.base,
      headRef: values.head,
    });
    if (output !== "") console.log(output);
    process.exitCode = exitCode;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
  }
}
