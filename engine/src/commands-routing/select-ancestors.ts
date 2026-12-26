import { lstatSync } from "node:fs";
import { isAbsolute, join } from "node:path";

import { aliasRepo, repoAliases, repoKey } from "../commands/landing/identity.ts";
import { checkoutIdentity } from "../commands/review/checkout-identity.ts";
import { projectRepoName, repoNameAtCommit } from "../commands/review/policy-at-commit.ts";
import type { Git } from "../commands/review/refs.ts";
import { runGit, spawnTextExec } from "../core/entry.ts";
import type { YamlMap } from "../core/yaml.ts";
import type { OtherItemEvidence } from "../host/other-items.ts";
import { deferNow } from "./types.ts";
export { transferTip } from "./select-subject.ts";

function absent(paths: readonly string[]): boolean {
  try {
    return paths.every((path) => lstatSync(path, { throwIfNoEntry: false }) === undefined);
  } catch {
    return false;
  }
}

type SelectAncestors = {
  evidence: OtherItemEvidence;
  unchanged: () => boolean;
  within: (older: string, newer: string) => boolean;
  readObjects: () => boolean;
};

/** Open only if the call needs an ancestor walk. Recheck absence without Git at write time. */
export function selectAncestors(
  where: { cwd: string; env: Readonly<Record<string, string | undefined>> },
  assets: YamlMap,
  tip: () => string | undefined,
): SelectAncestors {
  const gitEnv = {
    ...where.env,
    GIT_NO_LAZY_FETCH: "1",
    GIT_ALLOW_PROTOCOL: "",
    GIT_OPTIONAL_LOCKS: "0",
  };
  const options = { cwd: where.cwd, env: gitEnv, keepEnv: Object.keys(gitEnv) };
  const git: Git = (args) =>
    runGit(
      spawnTextExec,
      [
        "--no-replace-objects",
        "-c",
        "core.fsmonitor=false",
        "-c",
        "core.hooksPath=/dev/null",
        ...args,
      ],
      options,
    );
  let paths: string[] | undefined;
  let readObjects = false;
  const unchanged = () => paths === undefined || absent(paths);
  const guard = () => {
    if (paths === undefined) {
      const { env } = where;
      if (env.GIT_GRAFT_FILE !== undefined || env.GIT_SHALLOW_FILE !== undefined)
        deferNow("alternate graft or shallow file");
      const resolved = git([
        "rev-parse",
        "--path-format=absolute",
        "--git-path",
        "shallow",
        "--git-path",
        "info/grafts",
      ]);
      const files = resolved.stdout.trimEnd().split("\n");
      const common = git(["rev-parse", "--path-format=absolute", "--git-common-dir"]);
      const commonDir = common.stdout.endsWith("\n") ? common.stdout.slice(0, -1) : common.stdout;
      if (
        resolved.code !== 0 ||
        files.length !== 2 ||
        !files.every(isAbsolute) ||
        common.code !== 0 ||
        !isAbsolute(commonDir)
      )
        deferNow("Git ancestry paths are not readable");
      paths = [...files, join(commonDir, "shallow"), join(commonDir, "info", "grafts")];
      const partial = git([
        "config",
        "--get-regexp",
        "^remote\\..*\\.(promisor|partialclonefilter)$|^extensions\\.partialclone$",
      ]);
      if (partial.code !== 1) deferNow("partial or unreadable Git configuration");
    }
    if (!unchanged()) deferNow("shallow or grafted Git ancestry");
  };
  const evidence: OtherItemEvidence = {
    declaredNames: () => {
      const prefix = git(["rev-parse", "--show-prefix"]);
      if (prefix.code !== 0 || prefix.stdout.trimEnd() !== "")
        deferNow("repository name history from a subdirectory needs Python");
      guard();
      const baseTip = tip() ?? null;
      const head = git(["rev-parse", "--verify", "HEAD"]);
      const revision = head.stdout.trim();
      const root = where.cwd;
      const aliases = repoAliases(assets);
      const fold = (name: string) => aliasRepo(repoKey(name), aliases) ?? repoKey(name);
      if (head.code !== 0) {
        const symbolic = git(["symbolic-ref", "-q", "HEAD"]);
        if (
          baseTip !== null ||
          symbolic.code !== 0 ||
          git(["show-ref", "--verify", "--quiet", symbolic.stdout.trim()]).code !== 1
        )
          deferNow("Git ancestry has no readable HEAD");
        const name = projectRepoName(root);
        return name === undefined ? [] : [fold(name)];
      }
      const { names } = checkoutIdentity(root, { aliases, revision, baseTip }, (args) => {
        const result = git(args);
        if (args[0] === "log" && result.code !== 0) deferNow("Git ancestry is not readable");
        return result;
      });
      // Python's locality reader also inspects the endpoint policies, even without a matching diff.
      for (const commit of new Set(baseTip === null ? [revision] : [revision, baseTip])) {
        const name = repoNameAtCommit(root, commit, git);
        if (name !== undefined) names.add(fold(name));
      }
      return [...names];
    },
    hasObject: (oid) => {
      readObjects = true;
      return git(["cat-file", "-e", oid]).code === 0;
    },
  };
  const within = (older: string, newer: string): boolean => {
    guard();
    readObjects = true;
    return git(["merge-base", "--is-ancestor", older, newer]).code === 0;
  };
  return { evidence, unchanged, within, readObjects: (): boolean => readObjects };
}
