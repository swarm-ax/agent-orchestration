import assert from "node:assert/strict";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { type Checkout, lines, receipt, round, runCases } from "./verdict-harness.process.test.ts";

// What the checkout's policy history says about a name: every version of it any ref reaches, read
// without the user's diff settings and without fetching.
const policy = (name: string): string => `## Orchestration\n\n- Repo-name: ${name}\n`;
/** A row of another name that shares the number. */
const row = (repo: string): string =>
  lines(receipt(), round({ repo, ref: "#12", ref_identity: undefined }));

/** A clone that lacks the blob of the policy that declared `work`, with a remote that has it. */
function partial({ work, git }: Checkout): void {
  const store = join(work, "..", "store.git");
  git("clone", "-q", "--bare", work, store);
  git("-C", store, "config", "uploadpack.allowFilter", "true");
  git("-C", store, "config", "uploadpack.allowAnySHA1InWant", "true");
  git("remote", "add", "store", `file://${store}`);
  git("config", "core.repositoryformatversion", "1");
  git("config", "extensions.partialClone", "store");
  git("config", "remote.store.promisor", "true");
  rmSync(missing({ work, git }));
}

function missing({ work, git }: Pick<Checkout, "work" | "git">): string {
  const id = git("rev-parse", "HEAD~1:AGENTS.md");
  return join(work, ".git", "objects", id.slice(0, 2), id.slice(2));
}

/** Commits the policy to its own file as `r`, and drops the AGENTS.md section without committing
 * that, so that no later commit holds what the earlier one declared. */
function supersede({ work, commit }: Checkout): void {
  commit(".agents/orchestration.md", "- Repo-name: r\n");
  writeFileSync(join(work, "AGENTS.md"), "## Notes\n");
}

/** Removes the object `name` resolves to, as a clone that never fetched it would lack it. */
function drop({ work, git }: Checkout, name: string): void {
  const id = git("rev-parse", name);
  rmSync(join(work, ".git", "objects", id.slice(0, 2), id.slice(2)));
}

await runCases([
  {
    name: "a partial clone without an old policy is not fetched into",
    history: ["work"],
    ledger: row("other"),
    prepare: partial,
    after: ({ work, git }) => {
      // `rev-parse` of the path needs no blob.
      assert.equal(existsSync(missing({ work, git })), false, "the check fetched an object");
    },
    defers: true,
  },
  {
    name: "a clone without an old tree",
    history: ["work"],
    ledger: row("other"),
    prepare: (repo) => drop(repo, "HEAD~1^{tree}"),
    defers: true,
  },
  {
    name: "an earlier name outside ASCII",
    history: ["café"],
    ledger: row("café"),
    defers: true,
    refused: true,
  },
  {
    name: "an earlier name only the root commit declares, with `log.showRoot` off",
    ledger: row("old"),
    prepare: (repo) => {
      const { git, commit } = repo;
      commit("AGENTS.md", policy("old"));
      supersede(repo);
      git("config", "log.showRoot", "false");
    },
    defers: true,
    refused: true,
  },
  {
    name: "a name only a merge resolution declares, with `log.diffMerges` off",
    ledger: row("merged"),
    prepare: (repo) => {
      const { git, commit } = repo;
      commit("AGENTS.md", policy("r"));
      const main = git("rev-parse", "--abbrev-ref", "HEAD");
      git("checkout", "-qb", "side");
      commit("side", "side");
      git("checkout", "-q", main);
      commit("main", "main");
      git("merge", "-q", "--no-commit", "side");
      commit("AGENTS.md", policy("merged"));
      supersede(repo);
      git("config", "log.diffMerges", "off");
    },
    defers: true,
    refused: true,
  },
  // `orch.py` reads the history relative to the call, so it misses these two; the engine does not.
  {
    name: "a call from a subdirectory",
    history: ["work"],
    cwd: "sub",
    ledger: row("work"),
    defers: true,
  },
  {
    name: "a call from a subdirectory, with `diff.relative`",
    history: ["work"],
    cwd: "sub",
    prepare: ({ git }) => void git("config", "diff.relative", "true"),
    ledger: row("work"),
    defers: true,
  },
  {
    name: "a policy marked `-diff`",
    history: ["work"],
    prepare: ({ work, git }) => {
      git("config", "core.attributesFile", join(work, "..", "attributes"));
      writeFileSync(join(work, "..", "attributes"), "AGENTS.md -diff\n");
    },
    ledger: row("work"),
    defers: true,
  },
  {
    name: "an old policy with a NUL byte",
    ledger: row("old"),
    prepare: ({ commit }) => {
      commit("AGENTS.md", `${policy("old")}\0\n`);
      commit("AGENTS.md", policy("r"));
    },
    defers: true,
  },
  {
    name: "a history without the row's name, from a subdirectory",
    history: ["r-old"],
    cwd: "sub",
    ledger: row("other"),
  },
]);
