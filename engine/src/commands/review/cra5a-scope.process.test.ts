import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { makeBox, makeRepo, NOW, pinUuid, runPython } from "./cra5a-fixtures.process.test.ts";
import { runReviewRoundCommand } from "./review-round-cli.ts";

const forge = "github.com/acme/widget#1";
const self = ["--self", "--run-id", "s1"];
const json = (value: object) => JSON.stringify(value) + "\n";
function setup() {
  const { cwd, git, base, head } = makeRepo();
  const { tsLedger, assets, env, gitCalls } = makeBox();
  const flags = ["--repo-dir", cwd, "--assets", assets, "--ledger", tsLedger, "--now", NOW];
  const seed = (ref: string) => {
    const py = runPython(cwd, ["--ref", ref, "--self", "--run-id", "p1", ...flags], env);
    assert.equal(py.rc, 0, py.stdout);
  };
  function compare(ref: string, args: string[], reason?: string, allowGit = false) {
    const argv = ["--ref", ref, ...args, ...flags];
    const before = readFileSync(tsLedger);
    const py = runPython(cwd, argv, env);
    const expected = readFileSync(tsLedger);
    writeFileSync(tsLedger, before);
    const calls = gitCalls().length;
    const result = runReviewRoundCommand(argv, { cwd, env });
    if (reason !== undefined) {
      assert.deepEqual(
        result,
        { status: "defer", reason },
        py.stdout + " " + JSON.stringify(result),
      );
      assert.deepEqual(readFileSync(tsLedger), before);
      if (!allowGit) assert.equal(gitCalls().length, calls);
    } else if (ref === "PR-1" && py.rc === 0 && args.includes("--self")) {
      // #3391: non-overlapping PR-1 --self holds before writing rather than recording an unverified row.
      assert.equal(result.status, "handled", JSON.stringify(result));
      assert.equal(result.exitCode, 3);
      assert.equal(result.stderr, "");
      assert.ok(result.stdout.includes("names no verified repository"), result.stdout);
      assert.deepEqual(readFileSync(tsLedger), before);
    } else {
      const held = args.includes("--cap") || py.stdout.includes("local plan plan-x overlaps");
      assert.equal(py.rc, held ? 3 : 0, py.stdout);
      assert.equal(result.status, "handled", JSON.stringify(result));
      assert.equal(result.exitCode, py.rc);
      assert.equal(result.stdout, py.stdout);
      assert.deepEqual(readFileSync(tsLedger), expected);
    }
    return py;
  }
  return { cwd, git, base, head, seed, compare, tsLedger };
}
const prior = {
  event: "self-review",
  repo: "other",
  run_id: "p1",
  ref: "github.com/acme/other#1",
  ref_identity: {
    version: 1,
    kind: "pr",
    authority: "github.com",
    repo_path: "acme/other",
    item_id: "1",
    proof: { fetch: "github.com/acme/other" },
  },
};
for (const witness of [true, false]) {
  for (const args of [self, ["--cap"]]) {
    void test(
      (witness ? "ID14a commit witness " : "ID14b unrelated self-review ") + args[0],
      (t) => {
        pinUuid(t);
        const { compare, tsLedger, head } = setup();
        writeFileSync(tsLedger, json(witness ? { ...prior, head } : prior));
        const py = compare(
          forge,
          args,
          witness ? "cross-project ref requires Python admission" : undefined,
          witness,
        );
        if (witness) assert.equal(py.rc, 3, py.stdout);
      },
    );
  }
}
for (const kind of ["fork", "rename"]) {
  void test("ID14c same-project history in " + kind, (t) => {
    pinUuid(t);
    const { cwd, git, seed, compare } = setup();
    if (kind === "fork") {
      git("remote", "set-url", "origin", "https://github.com/user/widget.git");
      git("remote", "add", "upstream", "https://github.com/acme/widget.git");
    } else {
      for (const name of ["other", "widget"]) {
        writeFileSync(join(cwd, "AGENTS.md"), "## Orchestration\n- Repo-name: " + name + "\n");
        git("commit", "-am", "Rename to " + name);
        git("remote", "set-url", "origin", "https://github.com/acme/" + name + ".git");
      }
    }
    seed(forge);
    const py = compare(forge, self);
    assert.ok(
      py.stdout.includes("self-review: 2/2") && !py.stdout.includes("advisory:"),
      py.stdout,
    );
  });
}
for (const mode of ["self", "cap", "range", "unrelated", "PR-1", "#1", "1"]) {
  void test("ID15 local plan " + mode, (t) => {
    pinUuid(t);
    const { git, base, head, tsLedger, compare } = setup();
    git("update-ref", "refs/remotes/origin/main", base);
    git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    git("commit", "--allow-empty", "-m", "extend plan");
    const tip = git("rev-parse", "HEAD");
    const control = mode === "unrelated";
    const ref = control ? "plan-old" : "plan-x";
    const common = {
      repo: "widget",
      ref,
      base: control ? head : base,
      head: control ? tip : head,
      ref_identity: { version: 1, kind: "local", namespace: "widget", local_id: ref },
    };
    writeFileSync(
      tsLedger + (control ? ".archive-0000000000000001" : ""),
      json({ ...common, event: "implementation", run_id: "i1" }) +
        json({ ...common, event: "review-round", run_id: "r1", result: "clean" }),
    );
    if (["PR-1", "#1", "1"].includes(mode)) {
      for (const flags of [self, ["--cap"]]) {
        const py = compare(mode, flags);
        assert.equal(py.rc, 3, py.stdout);
        assert.ok(py.stdout.includes("local plan plan-x overlaps"), py.stdout);
      }
      return;
    }
    const args =
      mode === "range"
        ? ["--cap", "--base", base, "--head", tip]
        : mode === "cap"
          ? ["--cap"]
          : self;
    const py = compare(forge, args);
    if (!control) {
      assert.equal(py.rc, 3, py.stdout);
      assert.ok(py.stdout.includes("local plan plan-x overlaps"), py.stdout);
    }
  });
}
for (const ref of ["PR 1", "PR-1", "#1", "1"]) {
  void test("ID16 numbered local history " + ref, () => {
    const { seed, compare } = setup();
    seed(ref);
    const py = compare(ref === "PR 1" ? "PR-1" : ref, self, "local ref collision");
    if (ref === "PR 1") assert.ok(py.stdout.includes("shadow=unresolved"), py.stdout);
  });
}
void test("ID16 numbered local history without identity", () => {
  const { tsLedger, compare } = setup();
  writeFileSync(
    tsLedger,
    json({ event: "self-review", repo: "widget", ref: "PR-1", run_id: "p1" }),
  );
  compare("PR-1", self, "local ref collision");
});
for (const kind of [
  "namespace",
  "external",
  "extra",
  "version",
  "kind",
  "local_id",
  "null",
  "valid",
  "legacy",
]) {
  void test("ID16 local identity " + kind, (t) => {
    pinUuid(t);
    const { tsLedger, seed, compare } = setup();
    const ref = "feat-x";
    seed(ref);
    const id = { version: 1, kind: "local", namespace: "widget", local_id: ref };
    const row = JSON.parse(readFileSync(tsLedger, "utf8")) as Record<string, unknown>;
    assert.deepEqual(row.ref_identity, id);
    if (kind === "legacy") delete row.ref_identity;
    else if (kind !== "valid")
      row.ref_identity =
        kind === "null" ? null : { ...id, [kind]: kind === "external" ? "unverified" : "other" };
    writeFileSync(tsLedger, json(row));
    if (kind === "valid" || kind === "legacy" || kind === "namespace") {
      const py = compare(ref, self);
      if (kind === "namespace") assert.ok(py.stdout.includes("shadow=distinct"), py.stdout);
      else assert.ok(py.stdout.includes("self-review: 2/2"), py.stdout);
      compare(ref, ["--cap"]);
    } else {
      compare(ref, self, "local ref collision");
    }
  });
}
for (const label of ["pr_1", "PR 001", "pr#1", "item"]) {
  void test("ID17a short form or padded item " + label, (t) => {
    pinUuid(t);
    const { tsLedger, compare } = setup();
    writeFileSync(
      tsLedger,
      json({
        ...prior,
        ref: label,
        ref_identity: label === "item" ? { ...prior.ref_identity, item_id: "001" } : undefined,
      }),
    );
    compare(forge, self);
  });
}
void test("ID17b identity without a ref", () => {
  const { tsLedger, compare } = setup();
  writeFileSync(
    tsLedger,
    json({
      ...prior,
      ref: undefined,
      ref_identity: {
        ...prior.ref_identity,
        repo_path: "acme/widget",
        proof: { fetch: "github.com/acme/widget" },
      },
    }),
  );
  assert.equal(compare(forge, self, "cross-project ref requires Python admission", true).rc, 3);
});

for (const [shape, format, overlaps] of [
  ["plain", (s: string) => s, true],
  ["spaces", (s: string) => " " + s + " ", true],
  ["tabs and newlines", (s: string) => "\t" + s + "\n", true],
  ["uppercase", (s: string) => s.toUpperCase(), true],
  ["Unicode spaces", (s: string) => "\u00a0" + s + "\u3000", true],
  ["Python separators", (s: string) => "\u001c" + s + "\u001f", true],
  ["internal space", (s: string) => s.slice(0, 8) + " " + s.slice(8), false],
  ["empty", () => "", false],
  ["blank", () => " \t", false],
  ["BOM", (s: string) => "\ufeff" + s, false],
] as const) {
  for (const [ref, args] of [
    ["github.com/acme/widget#42", self],
    ["github.com/acme/widget#42", ["--cap"]],
    ["PR-1", self],
  ] as const) {
    void test("ID15 plan SHA " + shape + " " + ref + " " + args[0], (t) => {
      pinUuid(t);
      const { git, base, head, tsLedger, compare } = setup();
      git("update-ref", "refs/remotes/origin/main", base);
      git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
      git("commit", "--allow-empty", "-m", "extend plan");
      const plan = {
        repo: "widget",
        ref: "plan-x",
        base: format(base),
        head: format(head),
        ref_identity: { version: 1, kind: "local", namespace: "widget", local_id: "plan-x" },
      };
      writeFileSync(
        tsLedger,
        json({ ...plan, event: "implementation", run_id: "i1" }) +
          json({ ...plan, event: "review-round", run_id: "r0", result: "clean" }),
      );
      const py = compare(ref, [...args]);
      if (overlaps) {
        assert.equal(py.rc, 3, py.stdout);
        assert.ok(py.stdout.includes("local plan plan-x overlaps"), py.stdout);
      }
    });
  }
}
