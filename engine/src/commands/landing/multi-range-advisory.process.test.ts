import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { landCheckCmd } from "./entry-p9b.ts";
import { cleanRow, makeRepoFixture, runPy } from "./node-compositor-fixture.test.ts";

const ref = "github.com/org/demo#7";
type Row = Record<string, unknown>;
const findings = { result: "findings", finding_classes: { "false-pass": 1 } };
function setup(t: TestContext, options = "") {
  const fx = makeRepoFixture(
    "## Orchestration\n- Repo-name: demo\n- Land: squash merge\n" + options,
  );
  const { repo, dir, env, assets, base, head } = fx;
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.org", ...args], {
      cwd: repo,
      env,
      encoding: "utf8",
    }).trim();
  const commit = (file: string) => {
    writeFileSync(join(repo, file), "new content\n");
    git("add", file);
    git("commit", "-qm", "change");
    return git("rev-parse", "HEAD");
  };
  const ledger = join(dir, "ledger.jsonl"),
    receipt = join(dir, "receipt"),
    state = join(dir, "forge");
  const args = [
    "--target",
    ref,
    "--ref",
    ref,
    "--repo-dir",
    repo,
    "--risk",
    "low",
    "--forge-state",
    state,
    "--ledger",
    ledger,
    "--assets",
    assets,
    "--write-receipt",
    receipt,
  ];
  function run(rows: Row[], b = base) {
    writeFileSync(
      state,
      JSON.stringify({
        repo: "github.com/org/demo",
        target: ref,
        base: b,
        head: git("rev-parse", "HEAD"),
        base_ref: "main",
        draft: false,
        merge_queue: false,
      }),
    );
    const before = rows.map((r) => JSON.stringify(r) + "\n").join("");
    writeFileSync(ledger, before);
    const files = readdirSync(dir);
    const actual = landCheckCmd(args, { cwd: repo, env });
    if (actual.status === "defer") {
      assert.deepEqual(Object.keys(actual).sort(), ["reason", "status"]);
      assert.deepEqual(readdirSync(dir), files);
      assert.equal(readFileSync(ledger, "utf8"), before);
    }
    const read = () =>
      existsSync(receipt) ? (JSON.parse(readFileSync(receipt, "utf8")) as Row) : null;
    const saved = read();
    rmSync(receipt, { force: true });
    writeFileSync(ledger, before);
    const py = runPy(args, repo, env);
    return { actual, py, saved, expected: read() };
  }
  function parity(rows: Row[], code: number, b = base, pattern?: RegExp) {
    const { actual, py, saved, expected } = run(rows, b);
    assert.equal(py.exitCode, code, py.stdout + py.stderr);
    if (pattern) assert.match(py.stdout, pattern);
    assert.deepEqual(actual, { status: "handled", ...py });
    if (!code) {
      assert.ok(expected);
      assert.deepEqual(saved, expected);
    }
  }
  return { run, parity, git, commit, base, head, first: cleanRow(ref, base, head, "one") };
}
for (const rebase of [false, true])
  for (const blocked of [false, true]) {
    void test(`full review rebase=${rebase} prior findings=${blocked}`, (t) => {
      const { first, git, commit, base, head, parity } = setup(t);
      if (rebase) git("checkout", "-q", "--detach", base);
      const b = rebase ? commit("upstream") : base;
      if (rebase) git("cherry-pick", head);
      const h = commit("more.ts");
      parity(
        [{ ...first, ...(blocked ? findings : {}) }, cleanRow(ref, b, h, "two")],
        blocked ? 3 : 0,
        b,
      );
    });
  }
void test("prior reviewed head gives a delta command", (t) => {
  const { commit, parity, first, base } = setup(t);
  commit("more.ts");
  parity([first], 3, base, /--delta-from/);
});
void test("text-only delta carries a full review", (t) => {
  const { commit, parity, first, base } = setup(
    t,
    '- Review-options: {"text_only_paths":["README.md"]}\n',
  );
  commit("README.md");
  parity([first], 0, base, /text-only delta/);
});
void test("a replayed patch carries its review", (t) => {
  const { commit, git, parity, first, base, head } = setup(t);
  git("checkout", "-q", "--detach", base);
  const b = commit("upstream");
  git("cherry-pick", head);
  parity([first], 0, b, /equivalent patch/);
});
for (const note of [false, true])
  void test("redesign friction note=" + String(note), (t) => {
    const { first, parity, base } = setup(t);
    const rows = [{ ...first, ...findings, result: "design-gap" }];
    parity(
      note
        ? [...rows, { event: "friction", ref, repo: "demo", run_id: "one", note: "redesign: cut" }]
        : rows,
      3,
      base,
      note ? undefined : /advisory: redesign/,
    );
  });
void test("blocking findings reach the escalation threshold", (t) => {
  const { first, parity, base } = setup(t);
  parity(
    [{ ...first, result: "findings", implementer: "worker", finding_classes: { "false-pass": 3 } }],
    3,
    base,
    /advisory: .*escalate/,
  );
});
void test("overrun still defers before locking", (t) => {
  const { first, run } = setup(t, '- Review-options: {"max_rounds":2}\n');
  const { actual, py } = run(["one", "two", "three"].map((run_id) => ({ ...first, run_id })));
  assert.match(py.stdout, /advisory: .*review rounds exceed cap 2/);
  assert.equal(actual.status, "defer");
});
for (const key of [
  "review-cap",
  "delta_from",
  "resolves",
  "scope",
  "old_base",
  "old_head",
  "adjudication_ids",
  "unexecuted",
  "candidate_sha256",
  "candidate_manifest_sha256",
]) {
  void test("defer before locking: " + key, (t) => {
    const { run, first, head, commit, base } = setup(t);
    const row = cleanRow(ref, base, commit("more.ts"), "two");
    const extra =
      key === "review-cap"
        ? { event: key, decision: "final-review" }
        : {
            [key]:
              key === "scope"
                ? "range-diff"
                : key === "resolves" || key === "adjudication_ids"
                  ? ["one"]
                  : head,
          };
    assert.equal(run([{ ...first, ...extra }, row]).actual.status, "defer");
  });
}
