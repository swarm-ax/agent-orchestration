import { lstatSync } from "node:fs";
import { isAbsolute, join } from "node:path";

import type { ReadJournal } from "../commands/review/entry-e1.ts";
import type { Git } from "../commands/review/refs.ts";
import { objectProbe } from "./select-objects.ts";
import { deferNow } from "./types.ts";

function absent(paths: readonly string[]): boolean {
  try {
    return paths.every((path) => lstatSync(path, { throwIfNoEntry: false }) === undefined);
  } catch {
    return false;
  }
}

function ancestryPaths(files: string[], commonDir: string, journal?: ReadJournal): string[] {
  if (!journal) {
    return [...files, join(commonDir, "shallow"), join(commonDir, "info", "grafts")];
  }
  const [shallow, gitDir, grafts] = files;
  if (shallow === undefined || gitDir === undefined || grafts === undefined)
    deferNow("missing Git ancestry paths");
  const paths = [grafts, join(gitDir, "info", "grafts"), join(commonDir, "info", "grafts")];
  for (const path of new Set([shallow, join(commonDir, "shallow")])) {
    const file = journal.readFile(path);
    if (file.kind === "dangling" || (file.kind === "file" && file.symlink))
      deferNow("symbolic Git shallow file");
  }
  return paths;
}

export function ancestryGuard(
  git: Git,
  env: Readonly<Record<string, string | undefined>>,
  journal?: ReadJournal,
): {
  guard: () => void;
  unchanged: () => boolean;
  hasObject: (oid: string) => boolean;
  readObjects: () => boolean;
  setObjectCandidates: (provider: () => readonly string[]) => void;
} {
  let paths: string[] | undefined;
  const unchanged = () => paths === undefined || absent(paths);
  const guard = () => {
    if (paths === undefined) {
      if (env.GIT_GRAFT_FILE !== undefined || env.GIT_SHALLOW_FILE !== undefined)
        deferNow("alternate graft or shallow file");
      const resolved = git([
        "rev-parse",
        "--path-format=absolute",
        "--git-path",
        "shallow",
        ...(journal ? ["--absolute-git-dir"] : []),
        "--git-path",
        "info/grafts",
      ]);
      const files = resolved.stdout.trimEnd().split("\n");
      const common = git(["rev-parse", "--path-format=absolute", "--git-common-dir"]);
      const commonDir = common.stdout.endsWith("\n") ? common.stdout.slice(0, -1) : common.stdout;
      if (
        resolved.code !== 0 ||
        files.length !== (journal ? 3 : 2) ||
        !files.every(isAbsolute) ||
        common.code !== 0 ||
        !isAbsolute(commonDir)
      )
        deferNow("Git ancestry paths are not readable");
      paths = ancestryPaths(files, commonDir, journal);
      const partial = git([
        "config",
        "--get-regexp",
        "^remote\\..*\\.(promisor|partialclonefilter)$|^extensions\\.partialclone$",
      ]);
      if (partial.code !== 1) deferNow("partial or unreadable Git configuration");
    }
    if (!unchanged()) deferNow("shallow or grafted Git ancestry");
  };
  // Dispatch has no selection journal and retains its unconditional object-read defer.
  let readObjects = false;
  let probe: ((oid: string) => boolean) | undefined;
  let candidates: (() => readonly string[]) | undefined;
  const hasObject = (oid: string): boolean => {
    readObjects = true;
    if (!journal) return git(["cat-file", "-e", oid]).code === 0;
    guard();
    probe ??= objectProbe(git, env, journal, candidates);
    return probe(oid);
  };
  return {
    guard,
    unchanged,
    hasObject,
    readObjects: () => readObjects,
    setObjectCandidates: (provider) => {
      candidates = provider;
    },
  };
}
