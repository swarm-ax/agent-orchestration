import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { ARCHIVE } from "./changelog.ts";
import { gitAt, type Git } from "./git.ts";
import type { Release } from "./plan.ts";

const PINS = "skills/agent-orchestration/scripts/engine.txt";
const WEIGHTS = "tools/suite-weights.json";
const DIGEST = /^[0-9a-f]{64}$/u;

/** The tree and engine version a release commit starts from: the cut's, or for a rollback an older release's. */
type Source = { tree: string; version: string };

function checkPins(git: Git, from: Source, pins: string): void {
  const rows = (text: string) => (text.endsWith("\n") ? text.slice(0, -1).split("\n") : undefined);
  // The release pins again each target that the cut's engine.txt pins.
  const targets = rows(git(["show", `${from.tree}:${PINS}`]))?.map((row) => row.split(" ")[1]);
  if (targets === undefined)
    throw new Error(`${PINS} at ${from.tree}: the last row has no newline`);
  const given = rows(pins)?.map((row) => {
    const [version, target, digest = "", ...rest] = row.split(" ");
    return version === from.version && DIGEST.test(digest) && rest.length === 0 ? target : "";
  });
  const valid =
    given !== undefined &&
    given.length === targets.length &&
    new Set(given).size === given.length &&
    given.every((target) => targets.includes(target));
  if (!valid)
    throw new Error(
      `${PINS}: expected one "${from.version} <target> <sha256>" row per target of the cut (${targets.join(", ")}), each ending in a newline`,
    );
}

function carried(git: Git, stable: string): string[] {
  const rows = git([
    "ls-tree",
    "-r",
    "-z",
    stable,
    "--",
    WEIGHTS,
    ARCHIVE.slice(0, ARCHIVE.lastIndexOf("/")),
  ]);
  return rows.split("\0").filter((row) => {
    const path = row.slice(row.indexOf("\t") + 1);
    return path === WEIGHTS || (path.startsWith(ARCHIVE) && path.endsWith(".md"));
  });
}

export function releaseCommit(
  repo: string,
  release: Release,
  pins: string,
  from: Source = { tree: release.cut, version: release.version },
): string {
  const git = gitAt(repo);
  checkPins(git, from, pins);
  const directory = mkdtempSync(join(resolve(tmpdir()), "ao-release-"));
  const env = { GIT_INDEX_FILE: join(directory, "index") };
  try {
    git(["read-tree", from.tree], { env });
    const dropped = git(["ls-files", "-s", "-z", "--", ".github", WEIGHTS], { env })
      .split("\0")
      .filter((row) => row !== "")
      .map((row) => `0 ${row.split(" ")[1] ?? ""}\t${row.slice(row.indexOf("\t") + 1)}`);
    const written = Object.entries({ ...release.files, [PINS]: pins }).map(([path, text]) => {
      const oid = git(["hash-object", "-w", "--stdin"], { input: text }).trim();
      return `100644 ${oid}\t${path}`;
    });
    const rows = [...dropped, ...carried(git, release.stable), ...written].map((row) => `${row}\0`);
    git(["update-index", "-z", "--index-info"], { env, input: rows.join("") });
    const tree = git(["write-tree"], { env }).trim();
    const format = ["show", "-s", "--format=%cn%x00%ce%x00%cd", "--date=raw", release.cut];
    const [name = "", email = "", date = ""] = git(format).replace(/\n$/u, "").split("\0");
    const identity = { NAME: name, EMAIL: email, DATE: date };
    const dated = Object.fromEntries(
      Object.entries(identity).flatMap(([key, value]) => [
        [`GIT_AUTHOR_${key}`, value],
        [`GIT_COMMITTER_${key}`, value],
      ]),
    );
    const subject = `Release v${release.version} (cut ${release.cut})`;
    const args = ["-c", "i18n.commitEncoding=UTF-8", "commit-tree", tree];
    return git([...args, "-p", release.stable, "-p", release.cut, "-m", subject], {
      env: dated,
    }).trim();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
