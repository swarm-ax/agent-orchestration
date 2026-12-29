// Disposable histories for the base/head differential. Supply no private data.
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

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

/** Rebases and merges that only a replay settles for the base engine: file modes, deletions beside a
 * merge attribute, renames, an automatic merge, full reviews
 * over three bases and content that both sides edit. */
export function replays(
  fx: Fixture,
  ref: string,
  configs: Map<Record<string, unknown>[], string>,
): Record<string, unknown>[][] {
  const { repo } = fx;
  type Edit = Record<string, string | null>;
  const at = (sha: string) => git(repo, ["checkout", "-qf", "--detach", sha]);
  const change = (from: string, edit: Edit) => {
    at(from);
    for (const [path, body] of Object.entries(edit)) {
      mkdirSync(dirname(repo + "/" + path), { recursive: true });
      if (body === null) rmSync(repo + "/" + path);
      else writeFileSync(repo + "/" + path, body);
      git(repo, ["add", "-A", path]);
      if (path.endsWith(".sh")) git(repo, ["update-index", "--chmod=+x", path]);
    }
    git(repo, ["commit", "-qm", "change"]);
    const sha = git(repo, ["rev-parse", "HEAD"]);
    git(repo, ["branch", "-f", "keep-" + sha]);
    return sha;
  };
  const text = (name: string, line = -1) =>
    Array.from({ length: 30 }, (_, i) => (i === line ? "new" : name + String(i))).join("\n") + "\n";
  const finding = { result: "findings", finding_classes: { "false-pass": 1 } };
  const full = (base: string, head: string, run: string) => cleanRow(ref, base, head, run);
  const rebase = (setup: Edit, patch: Edit, upstream: Edit, rebased = patch) => {
    const old = change(fx.base, setup);
    const [head, base] = [change(old, patch), change(old, upstream)];
    const [row, exact] = [full(old, head, "old"), full(base, change(base, rebased), "exact")];
    return [
      [row, exact],
      [{ ...row, ...finding }, exact],
    ];
  };
  const union = { ".gitattributes": "LOG merge=union\n", LOG: text("l"), gone: "g\n" };
  const [one, two] = [change(fx.base, { "run.sh": "1\n" }), change(fx.base, { "run.sh": "2\n" })];
  const patches = [fx.base, one, two].map((base) => [base, change(base, { p: "p\n" })] as const);
  const both = text("l", 29).replace("l0\n", "new\n");
  const [edited] = rebase(
    { "run.sh": text("l") },
    { "run.sh": text("l", 29) },
    { "run.sh": text("l", 0) },
    { "run.sh": both },
  );
  const overlap = edited ?? [];
  const head = change(fx.base, { q: "q\n" });
  at(head);
  git(repo, ["merge", "-q", "--no-ff", "-m", "merge", one]);
  const merge = git(repo, ["rev-parse", "HEAD"]);
  // Make the histories before installing any executable configuration. The
  // comparator selects the effective global config just for the relevant pair.
  const driver = '[merge "npm"]\n driver = ../external merge %A\n';
  const filters =
    '[filter "lfs"]\n clean = ../external clean\n smudge = ../external smudge\n required = true\n';
  const renormalize = filters + "[merge]\n renormalize = true\n";
  const setup = { "d.lock": text("l"), "a.bin": text("l") };
  const patch = { p: "p\n" },
    changed = { p: "q\n" },
    upstream = { "a.bin": "ptr2\n" },
    lock = { "d.lock": "new\n" };
  const configured = (config: string, rows: Record<string, unknown>[] | undefined) => {
    if (!rows) throw Error("missing replay fixture");
    configs.set(rows, config);
    return rows;
  };
  const old = change(fx.base, setup);
  const topic = change(old, patch),
    update = change(old, lock);
  at(topic);
  git(repo, ["merge", "-q", "--no-ff", "-m", "driver merge", update]);
  const joined = git(repo, ["rev-parse", "HEAD"]);
  git(repo, ["branch", "keep-" + joined]);
  const scenarios = [
    configured(filters, rebase(setup, patch, upstream)[0]),
    configured(filters, rebase(setup, patch, upstream, changed)[0]),
    configured(renormalize, rebase(setup, patch, upstream)[0]),
    configured(renormalize, rebase(setup, { "p.sh": "p" }, upstream)[0]),
    configured(driver, rebase(setup, patch, lock)[0]),
    configured(driver, rebase(setup, lock, patch)[0]),
    configured(driver, rebase(setup, patch, lock, changed)[0]),
    configured(driver, [full(old, topic, "old"), full(update, joined, "exact")]),
    configured(
      driver,
      rebase(setup, { "d.lock": text("l", 29) }, { "d.lock": text("l", 0) }, { "d.lock": both })[0],
    ),
    configured(
      renormalize,
      rebase(setup, { "a.bin": text("l", 29) }, { "a.bin": text("l", 0) }, { "a.bin": both })[0],
    ),
  ];
  writeFileSync(
    fx.dir + "/external",
    '#!/bin/sh\necho "$1" >> ../invocations\nif test "$1" != merge; then cat; fi\n',
    { mode: 0o700 },
  );
  return [
    ...rebase({ a: "a\n" }, { p: "p\n" }, { "run.sh": "u\n" }),
    ...rebase(union, { LOG: text("l", 29) }, { LOG: text("l", 0), gone: null }, { LOG: both }),
    ...rebase({ "d/a": text("a") }, { "d/new": "n\n" }, { "d/a": null, "e/a": text("a") }),
    ...rebase({ x: text("x") }, { x: null, k: "k\n" }, { x: null, y: text("x") }, { k: "k\n" }),
    [full(fx.base, head, "old"), full(one, merge, "merge")],
    patches.map(([base, tip], i) => full(base, tip, String(i))),
    overlap,
    ...scenarios,
    // The next two run in a partial clone, online and then offline.
    overlap,
    overlap,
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
