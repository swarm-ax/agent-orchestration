// Watched Git fetch-remote tracker for review-round admission. Ensures any caller consulting
// fetched() registers watchPlainGit so journal.verify() catches remote changes without re-spawning git.
import { fetchRepositories } from "../landing/forge/remotes.ts";
import { remoteNames } from "../landing/target-facts.ts";
import { watchPlainGit } from "./git-watch.ts";
import type { ReadJournal } from "./read-journal.ts";
import type { Git } from "./refs.ts";

const ROUND_GIT = { mode: "refs", requireFullHistory: true, semanticConfig: true } as const;

export type RemoteTracker = {
  readonly git: Git;
  readonly fetched: Set<string>;
  readonly watch: () => void;
  readonly load: () => Set<string>;
};

export function createRemoteTracker(
  journal: ReadJournal,
  topOf: () => string | undefined,
  read: Git,
  env: Readonly<Record<string, string | undefined>>,
  held: boolean,
): RemoteTracker {
  let listing: ReturnType<Git> | undefined;
  let [fetchedDone, watched] = [false, false];
  const fetched = new Set<string>();
  const git: Git = (args) =>
    args.length === 1 && args[0] === "remote" ? (listing ??= read(args)) : read(args);
  const watch = (): void => {
    if (watched || held) return;
    const top = topOf();
    if (top === undefined) return;
    watched = true;
    watchPlainGit(journal, top, env, ROUND_GIT);
  };
  const load = (): Set<string> => {
    if (!fetchedDone) {
      watch();
      fetchedDone = true;
      for (const [, repo] of fetchRepositories(git, remoteNames(git))) fetched.add(repo);
    }
    return fetched;
  };
  return { git, fetched, watch, load };
}
