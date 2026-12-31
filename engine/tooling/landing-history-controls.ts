// Disposable histories for the base/head differential. Supply no private data.
import { renameSync, writeFileSync } from "node:fs";

import {
  cleanRow,
  git,
  type makeRepoFixture,
} from "../src/commands/landing/node-compositor-fixture.test.ts";

type Fixture = ReturnType<typeof makeRepoFixture>;
export function controls(fx: Fixture, ref: string): Record<string, unknown>[][] {
  const { repo, base, head } = fx;
  writeFileSync(repo + "/fix", "fix\n");
  git(repo, ["add", "fix"]);
  git(repo, ["commit", "-qm", "fix"]);
  const tip = git(repo, ["rev-parse", "HEAD"]);
  const prior = cleanRow(ref, base, head, "prior");
  const full = cleanRow(ref, base, tip, "full");
  const delta = { ...full, delta_from: head };
  const other = { ...prior, ref: "github.com/org/elsewhere#8", repo: "elsewhere" };
  git(repo, ["tag", "-am", "tag", "not-commit", head]);
  const tag = git(repo, ["rev-parse", "not-commit"]);
  return [
    [prior, full],
    [prior, delta],
    [other, prior, delta],
    [{ ...prior, head: tag }, full],
    [prior, { ...delta, delta_from: tag }],
    [
      { ...prior, result: "findings", finding_classes: { "false-pass": 1 } },
      { ...delta, resolves: ["prior"] },
    ],
    [prior, delta],
    [prior, delta],
  ];
}

export function partial(fx: Fixture, online: boolean): void {
  const { repo, dir } = fx;
  const source = dir + "/source.git";
  if (online) {
    git(dir, ["clone", "--bare", repo, source]);
    git(source, ["config", "uploadpack.allowFilter", "true"]);
    const clone = dir + "/filtered";
    git(dir, ["clone", "--no-checkout", "--filter=blob:none", "file://" + source, clone]);
    // Only the policy blob is available locally. The changed files stay missing.
    git(clone, ["cat-file", "blob", fx.base + ":AGENTS.md"]);
    renameSync(repo + "/.git/objects", dir + "/complete");
    renameSync(clone + "/.git/objects", repo + "/.git/objects");
    git(repo, ["remote", "add", "local", "file://" + source]);
    git(repo, ["config", "remote.local.promisor", "true"]);
    git(repo, ["config", "remote.local.partialclonefilter", "blob:none"]);
  } else renameSync(source, source + ".offline");
}
