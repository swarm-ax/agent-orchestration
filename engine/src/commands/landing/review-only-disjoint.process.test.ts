// `--ref` without `--target` keeps a flattened policy ref. Unrelated host history must not make it
// defer, and no row that Python could read for the subject may be skipped (#617 C1-B4).
import assert from "node:assert/strict";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { landCheckCmd } from "./entry-p9b.ts";
import {
  appendRow,
  cleanRow,
  git,
  makeAdapter,
  makeRepoFixture,
  runPy,
} from "./node-compositor-fixture.test.ts";

const absent = "1".repeat(40);
type Row = Record<string, unknown>;
const WITNESSES = ["base", "head", "old_base", "old_head", "delta_from", "candidate_parent"];

function setup(t: TestContext, path = "org/demo") {
  const fx = makeRepoFixture("## Orchestration\n- Repo-name: demo\n- Merge-queue: on\n");
  t.after(() => rmSync(fx.dir, { recursive: true, force: true }));
  git(fx.repo, ["remote", "set-url", "origin", `https://github.com/${path}.git`]);
  writeFileSync(
    fx.assets,
    "preferences:\n  review:\n    cross_family_high_risk: false\n" +
      "  ledger:\n    repo_aliases:\n      old-demo: demo\n",
  );
  const target = `github.com/${path}#17`;
  const args = ["--ref", target, "--repo-name", "demo", "--repo", fx.repo];
  args.push("--base", fx.base, "--head", fx.head, "--risk", "low", "--assets", fx.assets);
  const local = git(fx.repo, ["commit-tree", fx.base + "^{tree}", "-m", "local witness"]);
  const clean = cleanRow(target, fx.base, fx.head, "review-17");
  return { ...fx, path, target, args, local, clean, options: { cwd: fx.repo, env: fx.env } };
}
type Fixture = ReturnType<typeof setup>;

function other(ref: string, repo?: string, extra: Row = {}): Row {
  const row: Row = { event: "dispatch-check", ref, ts: "2026-12-24T10:00:00Z", ...extra };
  if (repo !== undefined) row["repo"] = repo;
  return row;
}
const review = { event: "review-round", result: "blocking", dirty: false, run_id: "other-1" };

function ledger(fx: Fixture, name: string, rows: readonly Row[]): string {
  const state = join(fx.dir, "state");
  // A merge leaves its marker beside the ledger, and it must not decide the next call.
  for (const file of readdirSync(state))
    if (file !== "assets.yaml") rmSync(join(state, file), { recursive: true });
  const path = join(state, name);
  writeFileSync(path, "");
  for (const row of rows) appendRow(path, row);
  return path;
}

/** The rows a call adds to its ledger, without their time and random key. */
function appended(path: string, skip: number): Row[] {
  const lines = readFileSync(path, "utf8").trim().split("\n").slice(skip);
  return lines.map((line) => ({ ...(JSON.parse(line) as Row), ts: "", idempotency_key: "" }));
}

function matchesPython(fx: Fixture, rows: readonly Row[], flags: readonly string[] = []) {
  const py = ledger(fx, "py.jsonl", rows);
  const expected = runPy([...fx.args, ...flags, "--ledger", py], fx.repo, fx.env);
  const written = appended(py, rows.length);
  const ts = ledger(fx, "ts.jsonl", rows);
  rmSync(join(fx.dir, "receipt.json"), { force: true });
  assert.deepEqual(
    landCheckCmd([...fx.args, ...flags, "--ledger", ts], fx.options),
    { status: "handled", ...expected, stdout: expected.stdout.replaceAll(py, ts) },
    JSON.stringify(rows[0]),
  );
  assert.deepEqual(appended(ts, rows.length), written, JSON.stringify(rows[0]));
  return expected.exitCode;
}

/** A silent delegation: the same ledger bytes and no new file, so no lock and no receipt. */
function defers(fx: Fixture, row: Row, reason: string | string[], flags: readonly string[] = []) {
  for (const rows of [[row], [row, fx.clean]]) {
    const ts = ledger(fx, "ts.jsonl", rows);
    const bytes = readFileSync(ts);
    const names = readdirSync(fx.dir, { recursive: true, encoding: "utf8" }).sort();
    const actual = landCheckCmd([...fx.args, ...flags, "--ledger", ts], fx.options);
    assert.equal(actual.status, "defer", JSON.stringify(row));
    assert.ok([reason].flat().includes(actual.reason), actual.reason + JSON.stringify(row));
    assert.deepEqual(readFileSync(ts), bytes);
    assert.deepEqual(readdirSync(fx.dir, { recursive: true, encoding: "utf8" }).sort(), names);
  }
}

function deferredOrPython(fx: Fixture, rows: readonly Row[], flags: readonly string[]) {
  const ts = ledger(fx, "ts.jsonl", rows);
  rmSync(join(fx.dir, "receipt.json"), { force: true });
  const actual = landCheckCmd([...fx.args, ...flags, "--ledger", ts], fx.options);
  if (actual.status !== "defer") matchesPython(fx, rows, flags);
}

type Path = Readonly<{ flags: readonly string[]; merge: readonly string[]; merged: number }>;
/**
 * The review-only path, and the same call through an adapter that proves `--target`. `merge` is the
 * path's `--operation merge` call and `merged` its exit code with a clean review: only `--target`
 * can prove a merge. A receipt cannot be written together with an operation.
 */
function paths(fx: Fixture): readonly Path[] {
  const range = { repo: `github.com/${fx.path}`, target: fx.target, base: fx.base, head: fx.head };
  const forge = { ...range, base_ref: "main", draft: false, merge_queue: true };
  const adapter = makeAdapter(
    join(fx.dir, "adapter"),
    `print(json.dumps({"read": json.loads(${JSON.stringify(JSON.stringify(forge))}), ` +
      `"status": {"status": "not admitted"}, ` +
      `"queue": {"status": "pending"}}[req["operation"]]))`,
  );
  const receipt = join(fx.dir, "receipt.json");
  const target = ["--target", fx.target, "--adapter", adapter];
  const operation = ["--operation", "merge"];
  return [
    { flags: [], merge: operation, merged: 3 },
    { flags: [...target, "--write-receipt", receipt], merge: [...target, ...operation], merged: 0 },
  ];
}

// Strata 05 (plain) and 16 (`--operation merge`) of the C1 measurement.
for (const repo of [undefined, "demo"]) {
  void test(`an unrelated row with repo ${repo} stays native`, (t) => {
    const fx = setup(t);
    for (const ref of ["shop-together#1238-dflash2", "github.com-org-demo#18"]) {
      const row = other(ref, repo);
      assert.equal(matchesPython(fx, [row, fx.clean]), 0);
      assert.equal(matchesPython(fx, [row]), 3);
      assert.equal(matchesPython(fx, [row, fx.clean], ["--operation", "merge"]), 3);
    }
  });
}

void test("a missing-repo row and another repository's #17 together stay native", (t) => {
  const fx = setup(t);
  const rows = [other("shop-together#1238-dflash2"), other("swarmready#17", "swarmready")];
  assert.equal(matchesPython(fx, [...rows, fx.clean]), 0);
  assert.equal(matchesPython(fx, [...rows, fx.clean], ["--operation", "merge"]), 3);
});

const FOREIGN = ["#17", "PR-17", "swarmready#17", "github.com/other/swarmready#17"];
for (const ref of FOREIGN) {
  void test(`another repository's ${ref} without local commits stays native`, (t) => {
    const fx = setup(t);
    const ranged = other(ref, "swarmready", { ...review, base: absent, head: absent });
    const unranged = other(ref, "swarmready", review);
    for (const row of [other(ref, "swarmready"), ranged, unranged]) {
      assert.equal(matchesPython(fx, [row, fx.clean]), 0);
      assert.equal(matchesPython(fx, [row]), 3);
    }
  });
}

void test("another repository's same number with a local commit defers", (t) => {
  const fx = setup(t);
  for (const ref of FOREIGN)
    for (const key of WITNESSES)
      defers(fx, other(ref, "swarmready", { [key]: fx.local }), "foreign commit locality");
});

void test("an aliased repository's same number defers", (t) => {
  const fx = setup(t);
  defers(fx, other("#17", "old-demo"), "unverified ref identity");
  defers(fx, other("#17", "old-demo", review), "alt-unbound-dirty");
});

void test("a row without a repository that can name the subject defers", (t) => {
  const fx = setup(t);
  for (const ref of ["#17", "PR-17", fx.target]) defers(fx, other(ref), "missing repo");
  defers(fx, other("github.com-org-demo#17"), "flattened review-only forge ref");
  // `capRefKey` does not read these spellings, but Python's identity comparison does.
  for (const ref of ["17", "PR_17"]) {
    defers(fx, other(ref), "unverified ref identity");
    defers(fx, other(ref, undefined, review), "unverified ref identity");
  }
});

const ELSEWHERE = [
  "https://gitlab.com/other/swarmready/-/merge_requests/17",
  "https://codeberg.org/other/swarmready/pulls/17",
  "https://github.com/other/swarmready/issues/17",
  "https://github.com/other/swarmready/pull/17",
  // Longer than the 64 characters a short ref label may have.
  "https://github.com/other/swarmready/pull/17#issuecomment-1234567890",
];
const EVENTS = ["implementation", "review-round", "complete", "review-cap", "dispatch-check"];

for (const ref of ELSEWHERE) {
  void test(`another repository's ${ref} without local commits stays native`, (t) => {
    const fx = setup(t);
    const ranged = { base: absent, head: absent };
    for (const { flags, merge, merged } of paths(fx))
      for (const extra of [{ ...review, ...ranged }, { event: "implementation", ...ranged }, {}]) {
        const row = other(ref, "swarmready", extra);
        assert.equal(matchesPython(fx, [row, fx.clean], flags), 0);
        assert.equal(matchesPython(fx, [row, fx.clean], merge), merged);
        // Holding on the missing review shows that the merge call reads the ledger.
        assert.equal(matchesPython(fx, [row], merge), 3);
      }
  });
}

void test("another repository's URL with any local commit defers", (t) => {
  const fx = setup(t);
  for (const { flags } of paths(fx))
    for (const ref of ELSEWHERE)
      for (const key of WITNESSES) {
        const extra = { base: absent, head: absent, [key]: fx.local };
        defers(fx, other(ref, "swarmready", extra), "foreign commit locality", flags);
      }
});

void test("another repository's PR URL with a local base defers for every event", (t) => {
  const fx = setup(t);
  const ref = "https://github.com/other/swarmready/pull/17";
  for (const { flags } of paths(fx))
    for (const event of EVENTS) {
      const extra = { event, base: fx.base, head: absent };
      defers(fx, other(ref, "swarmready", extra), "foreign commit locality", flags);
      // An abbreviated witness cannot be proved absent: delegate, or answer exactly as Python.
      const short = { event, base: fx.base.slice(0, 12), head: absent };
      deferredOrPython(fx, [other(ref, "swarmready", short), fx.clean], flags);
    }
});

void test("another repository's row carrying the subject's own URL defers", (t) => {
  const fx = setup(t);
  for (const { flags } of paths(fx))
    for (const route of ["pull/17", "pull/17/files", "issues/17"])
      for (const event of ["implementation", "dispatch-check"]) {
        const row = other(`https://github.com/org/demo/${route}`, "swarmready", { event });
        const py = ledger(fx, "py.jsonl", [row, fx.clean]);
        assert.equal(runPy([...fx.args, ...flags, "--ledger", py], fx.repo, fx.env).exitCode, 3);
        // With `--target`, the legacy owner check reads implementation rows before this filter.
        const owner = route === "issues/17" ? "legacy URL identity" : "legacy project identity";
        const early = flags.length > 0 && event === "implementation";
        defers(fx, row, early ? owner : "unverified ref identity", flags);
      }
});

// Only a plain host name proves which forge a URL names.
const OPAQUE = ["unverified ref identity", "legacy URL identity", "legacy project identity"];
const AUTHORITIES = [
  "github.com:0",
  "github.com:443",
  "github.com:8443",
  "github.com:",
  "gitlab.com:443",
  "user@github.com",
  "user:secret@github.com",
  "github.com@gitlab.com",
  "[::1]",
  "github%2Ecom",
  "gitlab.com\\@github.com",
  "",
];
for (const authority of AUTHORITIES) {
  void test(`a URL on the authority "${authority}" is never proved foreign`, (t) => {
    const fx = setup(t);
    const ranged = { base: absent, head: absent };
    for (const { flags, merge } of paths(fx))
      for (const tail of ["", "#issuecomment-12345678901234567890"])
        for (const extra of [
          { ...review, ...ranged },
          { event: "implementation", ...ranged },
          { event: "implementation" },
          {},
        ])
          for (const call of [flags, merge]) {
            const ref = `https://${authority}/org/demo/pull/17${tail}`;
            defers(fx, other(ref, "swarmready", extra), OPAQUE, call);
          }
  });
}

void test("a repository named like the PR number is not the PR number", (t) => {
  const fx = setup(t, "org/17");
  const ranged = { base: absent, head: absent };
  for (const { flags } of paths(fx))
    for (const route of ["pull/18", "issues/18"])
      for (const extra of [
        { ...review, ...ranged },
        { event: "implementation", ...ranged },
      ]) {
        const row = other(`https://github.com/org/17/${route}`, "swarmready", extra);
        assert.equal(matchesPython(fx, [row, fx.clean], flags), 0);
      }
});
