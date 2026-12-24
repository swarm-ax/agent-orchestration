// Callers run `git fetch --tags` first: the next version skips only the tags the repository has.
import { strip } from "../../src/core/yaml.ts";
import { pythonRegex } from "../../src/parity/regex.ts";
import { parseFragment, releaseChangelog, type Bump } from "./changelog.ts";
import { gitAt, isAncestor, type Git } from "./git.ts";

export type Release = {
  kind: "release";
  version: string;
  bump: Bump;
  cut: string;
  stable: string;
  fragments: string[];
  files: Record<string, string>;
};
export type Plan = Release | { kind: "included" | "nothing"; version: string };
type VersionFile = { file: string; pattern: string };

const VERSIONS = "tools/versions.json";
const SEMVER = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u;
const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const TITLE = /^Release v\d+\.\d+\.\d+ \(cut ([0-9a-f]{40}|[0-9a-f]{64})\)(?: \(#[1-9]\d*\))?$/u;
const BUMPS: readonly Bump[] = ["patch", "minor", "major"];

export function releaseCut(git: Git, commit: string): string | undefined {
  const format = "--format=%s%n%(trailers:key=Release-Cut,valueonly)";
  const [subject = "", ...rest] = git(["show", "-s", format, commit]).split("\n");
  const value = strip(rest.join("\n"));
  if (value !== "" && !OID.test(value))
    throw new Error("Release-Cut must contain exactly one full commit SHA");
  const title = TITLE.exec(subject)?.[1];
  if (value !== "" && title !== undefined && value !== title)
    throw new Error("release title and Release-Cut trailer disagree");
  return value !== "" ? value : title;
}

function findVersion(text: string, pattern: string) {
  const regex = pythonRegex(pattern, "mg");
  const matches = [...text.matchAll(new RegExp(regex.source, `${regex.flags}d`))];
  const span = matches[0]?.indices?.[1];
  if (matches.length !== 1 || span === undefined) return undefined;
  return { version: text.slice(...span), start: span[0], end: span[1] };
}

export function versionFiles(git: Git, commit: string): VersionFile[] {
  const parsed: unknown = JSON.parse(git(["show", `${commit}:${VERSIONS}`]));
  const files = (parsed as { files?: unknown }).files;
  const valid = (entry: unknown): entry is VersionFile =>
    typeof (entry as VersionFile | null)?.file === "string" &&
    typeof (entry as VersionFile).pattern === "string";
  if (!Array.isArray(files) || files.length === 0 || !files.every(valid))
    throw new Error(`${VERSIONS}: expected a non-empty "files" list at ${commit}`);
  return files;
}

function versioned(git: Git, commit: string, entry: VersionFile) {
  const text = git(["show", `${commit}:${entry.file}`]);
  const hit = findVersion(text, entry.pattern);
  if (hit === undefined || !SEMVER.test(hit.version))
    throw new Error(`${entry.file}: expected exactly one X.Y.Z version at ${commit}`);
  return { text, ...hit };
}

export function bumped(version: string, bump: Bump): string {
  const [major = 0, minor = 0, patch = 0] = version.split(".").map(Number);
  if (bump === "major") return `${major + 1}.0.0`;
  return bump === "minor" ? `${major}.${minor + 1}.0` : `${major}.${minor}.${patch + 1}`;
}

export function freeVersion(git: Git, version: string): string {
  const tags = new Set(git(["for-each-ref", "--format=%(refname)", "refs/tags/"]).split("\n"));
  let free = version;
  while (tags.has(`refs/tags/v${free}`) || tags.has(`refs/tags/engine-v${free}`))
    free = bumped(free, "patch");
  return free;
}

/** The version of `stable`: its version files, which must agree. A file new at the cut is not read there. */
export function stableVersion(git: Git, stable: string, entries: VersionFile[]): string {
  const paths = entries.map((entry) => entry.file);
  const held = new Set(
    git(["ls-tree", "-r", "-z", "--name-only", stable, "--", ...paths]).split("\0"),
  );
  const current = new Set(
    entries
      .filter((entry) => held.has(entry.file))
      .map((entry) => versioned(git, stable, entry).version),
  );
  const [version = ""] = current;
  if (current.size !== 1) throw new Error(`version files disagree at ${stable}`);
  return version;
}

/** The version files of `commit` with `version` in place of theirs. */
export function withVersion(
  git: Git,
  commit: string,
  entries: VersionFile[],
  version: string,
): Record<string, string> {
  return Object.fromEntries(
    entries.map((entry) => {
      const { text, start, end } = versioned(git, commit, entry);
      return [entry.file, text.slice(0, start) + version + text.slice(end)];
    }),
  );
}

function changes(git: Git, commit: string): Map<string, string> {
  const rows = git(["ls-tree", "-r", "-z", commit, "--", "changes"]).split("\0");
  return new Map(
    rows
      .filter((row) => row !== "")
      .map((row) => [row.slice(row.indexOf("\t") + 1), row.slice(0, row.indexOf(" "))]),
  );
}

export function planRelease(repo: string, cutRef: string, stableRef: string): Plan {
  const git = gitAt(repo);
  const resolve = (ref: string) =>
    git(["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]).trim();
  const [cut, stable] = [resolve(cutRef), resolve(stableRef)];
  const previous = releaseCut(git, stable);
  if (previous === undefined)
    throw new Error(`${stable} is not a release commit: its subject must name the cut`);
  const entries = versionFiles(git, cut);
  const version = stableVersion(git, stable, entries);
  if (isAncestor(repo, cut, previous)) return { kind: "included", version };
  if (!isAncestor(repo, previous, cut))
    throw new Error(`${cut} does not contain ${previous}, the cut of v${version}`);
  const before = changes(git, previous);
  const pending = [...changes(git, cut)]
    .filter(([path]) => !before.has(path))
    .sort(([a], [b]) => (a < b ? -1 : 1));
  if (pending.length === 0) return { kind: "nothing", version };
  const fragments = pending.map(([path, mode]) =>
    parseFragment(path, mode, git(["show", `${cut}:${path}`])),
  );
  const bump = BUMPS[Math.max(...fragments.map((item) => BUMPS.indexOf(item.bump)))] ?? "patch";
  const next = freeVersion(git, bumped(version, bump));
  const files = withVersion(git, cut, entries, next);
  Object.assign(files, releaseChangelog(git, stable, cut, next, fragments));
  return {
    kind: "release",
    version: next,
    bump,
    cut,
    stable,
    fragments: pending.map(([path]) => path),
    files,
  };
}
