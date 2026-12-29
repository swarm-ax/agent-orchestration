// Differential test of reviewedRange against the real reviewed_range of orch_review_inputs.py, on
// real hermetic repositories: valid and non-merge-base ranges, a criss-cross history, trees, tags
// and blobs as either end, every spelling of --delta-from, evidence, dirty state and target tip.
// The port may defer only where the oracle needs the forge, a tree candidate or base discovery.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { test } from "node:test";

import { checkoutGit } from "../../review-pack/hermetic-git.ts";
import { PyValueError } from "../landing/forge/errors.ts";
import { Defer } from "./report-text.ts";
import { reviewedRange } from "./reviewed-range.ts";
import { python } from "./turn-harness.process.test.ts";

const body = String.raw`
import contextlib, io
inputs = mod("orch_review_inputs")

def reviewed(root, args, tip):
    fields = dict(ref="github.com/o/r#1", repo=None, repo_dir=root, resolves=None,
                  rebase_from=None, merge_from=None, text_only=False, from_report=None,
                  result="clean", finding_class=[])
    fields.update(args)
    a = types.SimpleNamespace(**fields)
    if tip is not None:
        a._review_target = types.SimpleNamespace(tip=tip)
    counts = {k: 1 for k in (a.finding_class or ())}
    out = io.StringIO()
    try:
        with contextlib.redirect_stdout(out):
            got = inputs.reviewed_range(core, a, root, a.result, counts)
        return ["ok", got, out.getvalue()]
    except ValueError as exc:
        return ["raises", str(exc), out.getvalue()]

OPS = {"range": reviewed}
`;

type Shas = Record<string, string>;
type Row = Record<string, unknown>;
type Repo = { root: string; shas: Shas; clean: () => void };

function makeRepo(format: "sha1" | "sha256", dirty: boolean): Repo {
  const root = mkdtempSync(`${tmpdir()}/ao-range-`);
  const env = {
    PATH: process.env.PATH ?? "",
    HOME: root,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.invalid",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.invalid",
    GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
    GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
  };
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, env, encoding: "utf8" }).trim();
  const commit = (name: string) => {
    writeFileSync(`${root}/${name}`, `${name}\n`);
    git("add", "-A");
    git("commit", "-q", "-m", name);
    return git("rev-parse", "HEAD");
  };
  git("init", "-q", `--object-format=${format}`, "-b", "main");
  const shas: Shas = {};
  shas.c1 = commit("c1");
  shas.c2 = commit("c2");
  shas.c3 = commit("c3");
  git("checkout", "-q", "-b", "feat", shas.c1);
  shas.f1 = commit("f1");
  shas.f2 = commit("f2");
  git("checkout", "-q", "-b", "x", shas.c2);
  git("checkout", "-q", "-b", "y", shas.f1);
  git("merge", "-q", "--no-ff", "-m", "m2", shas.c2);
  shas.m2 = git("rev-parse", "HEAD");
  git("checkout", "-q", "x");
  git("merge", "-q", "--no-ff", "-m", "m1", shas.f1);
  shas.m1 = git("rev-parse", "HEAD");
  git("checkout", "-q", "feat");
  git("tag", "-a", "-m", "tag", "v1", shas.f2);
  shas.tag = git("rev-parse", "v1");
  shas.tree = git("rev-parse", `${shas.f2}^{tree}`);
  shas.blob = git("rev-parse", `${shas.f2}:f2`);
  if (dirty) writeFileSync(`${root}/f2`, "changed\n");
  return { root, shas, clean: () => rmSync(root, { recursive: true, force: true }) };
}

const up = (text: string) => text.toUpperCase();
const zero = (shas: Shas) => "0".repeat((shas.c1 ?? "").length);

type Input = { args: Row; tip: string | undefined };
const BASE: Row = { delta_from: null, evidence: ["unit:passed"], report: null, dirty: false };

/** Every spelling of both ends against several target tips. */
function ends(shas: Shas, small: boolean): Input[] {
  const s = (key: string) => shas[key] ?? "";
  const bases = [
    ...["c1", "c2", "c3", "f1", "m1", "tree", "tag"].map(s),
    up(s("c1")),
    zero(shas),
    "abc",
    "",
  ];
  const heads = [
    ...["f2", "f1", "c3", "m1", "m2", "tree", "tag"].map(s),
    up(s("f2")),
    zero(shas),
    "",
    null,
  ];
  const tips = small ? [undefined, s("c3")] : [undefined, s("c3"), s("c1"), s("f2"), s("m1")];
  const found: Input[] = [];
  for (const base of bases)
    for (const head of heads)
      for (const tip of tips) found.push({ args: { ...BASE, base, head }, tip });
  return found;
}

/** A valid range with every spelling of --delta-from, the evidence, the report and the dirty flag. */
function variants(shas: Shas, small: boolean): Input[] {
  const s = (key: string) => shas[key] ?? "";
  const deltas = small
    ? [null, s("f1"), s("f2"), "HEAD"]
    : [null, "", s("f1"), s("f2"), up(s("f1")), "abc", "HEAD"];
  const evidence = small
    ? [["unit:passed"], []]
    : [
        [],
        ["unit:passed"],
        ["unit:passed", "unit:passed", "u2"],
        ["bad value"],
        ["ci", "ci", " https://name:secret@example.org/path?token#fragment"],
        ["//a#fragment?not-query"],
        ["ftp://host/x"],
        ["résumé OK"],
        ["..."],
        ["https://a.b/c"],
        ["https://a.b/c?x"],
        ["https://a.b"],
        ["a/b"],
        ["_x"],
      ];
  const pairs: (readonly [string, string | undefined])[] = [
    [s("f2"), s("c3")],
    [s("f1"), undefined],
  ];
  const found: Input[] = [];
  for (const [head, tip] of pairs)
    for (const delta_from of deltas)
      for (const ev of evidence)
        for (const report of small ? [null, "r"] : [null, "", "r"])
          for (const dirty of [false, true])
            found.push({
              args: { base: s("c1"), head, delta_from, evidence: ev, report, dirty },
              tip,
            });
  return found;
}

/** No case on a plain local repository should defer anymore. */
function deferrable(_want: readonly unknown[]): boolean {
  return false;
}

function local(repo: Repo, input: Input): readonly unknown[] {
  const git = checkoutGit({
    cwd: repo.root,
    env: { PATH: process.env.PATH ?? "", HOME: repo.root, GIT_CONFIG_NOSYSTEM: "1" },
  });
  const printed: string[] = [];
  const args: Row = {
    ref: "github.com/o/r#1",
    repo: null,
    repo_dir: repo.root,
    resolves: null,
    rebase_from: null,
    merge_from: null,
    text_only: false,
    result: "clean",
    ...input.args,
  };
  try {
    const row = reviewedRange(git, args, input.tip, (line) => printed.push(line));
    return ["ok", row, printed.map((line) => `${line}\n`).join("")];
  } catch (error) {
    if (error instanceof PyValueError)
      return ["raises", error.message, printed.map((line) => `${line}\n`).join("")];
    if (error instanceof Defer) return ["defer"];
    throw error;
  }
}

function check(repo: Repo, inputs: readonly Input[]): { deferred: number; seen: Set<string> } {
  const ops = inputs.map((input) => ["range", repo.root, input.args, input.tip ?? null] as const);
  const expected = python(body, ops) as readonly (readonly unknown[])[];
  let deferred = 0;
  const seen = new Set<string>();
  for (const [index, input] of inputs.entries()) {
    const raw = expected[index] ?? [];
    assert.equal(raw[0], "ok", `${JSON.stringify(input)}: the oracle crashed (${String(raw[1])})`);
    const want = raw[1] as readonly unknown[];
    const got = local(repo, input);
    if (got[0] === "defer") {
      assert.ok(
        deferrable(want),
        `${JSON.stringify(input)} deferred; Python: ${JSON.stringify(want)}`,
      );
      deferred++;
      continue;
    }
    const wanted = JSON.stringify(want.slice(0, 3));
    assert.equal(JSON.stringify(got), wanted, JSON.stringify(input));
    if (want[0] === "ok" && String(want[2]).includes("review base:")) seen.add("moved");
    seen.add(want[0] === "ok" ? "ok" : String(want[1]));
  }
  return { deferred, seen };
}

for (const [format, dirty] of [
  ["sha1", false],
  ["sha1", true],
  ["sha256", false],
] as const)
  void test(`reviewedRange matches Python on a ${format} repository${dirty ? " with a dirty worktree" : ""}`, () => {
    const repo = makeRepo(format, dirty);
    try {
      const small = dirty || format === "sha256";
      const inputs = [...(dirty ? [] : ends(repo.shas, small)), ...variants(repo.shas, small)];
      const { deferred, seen } = check(repo, inputs);
      assert.ok(deferred < inputs.length / 2, `${deferred} of ${inputs.length} deferred`);
      const parts = dirty
        ? ["ok"]
        : [
            "commit unavailable",
            "pass a distinct reviewed commit SHA",
            "--evidence",
            "full reviewed base SHA",
            "full reviewed commit SHA",
            "moved",
            "ok",
          ];
      for (const part of parts)
        assert.ok(
          [...seen].some((text) => text.includes(part)),
          part,
        );
    } finally {
      repo.clean();
    }
  });

void test("reviewedRange matches Python on text-only/repo/delta unverified bases, shallow repos, and tree disqualifiers", () => {
  const repo = makeRepo("sha1", false);
  const shallow = mkdtempSync(`${tmpdir()}/ao-range-shallow-`);
  try {
    const { c1 = "", c3 = "", f1 = "", f2 = "", m1 = "", m2 = "", tree = "" } = repo.shas;
    const extra: Input[] = [
      { args: { ...BASE, base: c3, head: f2, text_only: true, repo: "widget" }, tip: c1 },
      {
        args: { ...BASE, base: c3, head: f2, text_only: true, repo: "widget", delta_from: f1 },
        tip: undefined,
      },
      { args: { ...BASE, base: m1, head: m2, repo: "widget", delta_from: f1 }, tip: c3 },
      { args: { ...BASE, base: m1, head: m2, text_only: true }, tip: undefined },
      { args: { ...BASE, base: c1, head: tree, result: "findings" }, tip: undefined },
      { args: { ...BASE, base: c1, head: tree, result: null }, tip: undefined },
      { args: { ...BASE, base: c1, head: tree, finding_class: ["follow-up"] }, tip: undefined },
      { args: { ...BASE, base: c1, head: tree, delta_from: "" }, tip: undefined },
      { args: { ...BASE, base: c1, head: tree, resolves: ["r1"] }, tip: undefined },
      { args: { ...BASE, base: c1, head: tree, rebase_from: `${c1}..${f1}` }, tip: undefined },
      { args: { ...BASE, base: c1, head: tree, merge_from: `${c1}..${f1}` }, tip: undefined },
    ];
    const { deferred } = check(repo, extra);
    assert.equal(deferred, 0);

    // Shallow clone with two unrelated root commits -> --unshallow fetch advice matches Python.
    const env = {
      PATH: process.env.PATH ?? "",
      HOME: shallow,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.invalid",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.invalid",
    };
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: shallow, env, encoding: "utf8" }).trim();
    execFileSync("git", ["clone", "-q", "--depth=1", `file://${repo.root}`, shallow], {
      env,
      encoding: "utf8",
    });
    const head = git("rev-parse", "HEAD");
    git("checkout", "-q", "--orphan", "other");
    writeFileSync(`${shallow}/other`, "other\n");
    git("add", "other");
    git("commit", "-q", "-m", "other");
    const other = git("rev-parse", "HEAD");
    const shallowRepo: Repo = { root: shallow, shas: { head, other }, clean: () => undefined };
    const { deferred: shallowDeferred, seen } = check(shallowRepo, [
      { args: { ...BASE, base: other, head }, tip: undefined },
    ]);
    assert.equal(shallowDeferred, 0);
    assert.ok([...seen].some((text) => text.includes("fetch --unshallow")));
  } finally {
    repo.clean();
    rmSync(shallow, { recursive: true, force: true });
  }
});
