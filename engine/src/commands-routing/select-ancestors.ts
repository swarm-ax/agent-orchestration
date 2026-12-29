import { aliasRepo, repoAliases, repoKey } from "../commands/landing/identity.ts";
import { checkoutIdentity } from "../commands/review/checkout-identity.ts";
import type { ReadJournal } from "../commands/review/entry-e1.ts";
import { projectRepoName, repoNameAtCommit } from "../commands/review/policy-at-commit.ts";
import type { Git } from "../commands/review/refs.ts";
import { runGit, spawnUtf8Exec } from "../core/entry.ts";
import type { YamlMap } from "../core/yaml.ts";
import type { OtherItemEvidence } from "../host/other-items.ts";
import { ancestryGuard } from "./select-ancestry-paths.ts";
import { deferNow } from "./types.ts";

type SelectAncestors = {
  evidence: OtherItemEvidence;
  readObjects: () => boolean;
  unchanged: () => boolean;
  within: (older: string, newer: string) => boolean;
  setObjectCandidates: (provider: () => readonly string[]) => void;
};

/** Open only if the call needs an ancestor walk. Recheck absence without Git at write time. */
export function selectAncestors(
  where: { cwd: string; env: Readonly<Record<string, string | undefined>> },
  assets: YamlMap,
  tip: () => string | undefined,
  journal?: ReadJournal,
): SelectAncestors {
  const gitEnv = {
    ...where.env,
    GIT_NO_LAZY_FETCH: "1",
    GIT_ALLOW_PROTOCOL: "",
    GIT_OPTIONAL_LOCKS: "0",
  };
  const options = { cwd: where.cwd, env: gitEnv, keepEnv: Object.keys(gitEnv) };
  const git: Git = (args, input) =>
    runGit(
      spawnUtf8Exec,
      [
        "--no-replace-objects",
        "-c",
        "core.fsmonitor=false",
        "-c",
        "core.hooksPath=/dev/null",
        ...args,
      ],
      input ? { ...options, input } : options,
    );
  const { guard, unchanged, hasObject, readObjects, setObjectCandidates } = ancestryGuard(
    git,
    where.env,
    journal,
  );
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
    hasObject,
  };
  const within = (older: string, newer: string): boolean => {
    guard();
    return git(["merge-base", "--is-ancestor", older, newer]).code === 0;
  };
  return { evidence, unchanged, within, readObjects, setObjectCandidates };
}
