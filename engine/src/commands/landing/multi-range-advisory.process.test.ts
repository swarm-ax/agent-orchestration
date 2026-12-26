import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { landCheckCmd } from "./entry-p9b.ts";
import { pyJsonLoads, type PyObject } from "./forge/entry.ts";
import { cleanRow, makeRepoFixture, runPy } from "./node-compositor-fixture.test.ts";
import { protocolReminder } from "./protocol-advisories.ts";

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
    git("update-ref", "refs/remotes/origin/main", b);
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
  function parity(rows: Row[], code: number, b = base, pattern?: string) {
    const { actual, py, saved, expected } = run(rows, b);
    assert.equal(py.exitCode, code, py.stdout + py.stderr);
    if (pattern !== undefined) assert.ok(py.stdout.includes(pattern), py.stdout);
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
      if (blocked && !rebase) git("commit", "--allow-empty", "-qm", "same tree");
      const h = blocked ? git("rev-parse", "HEAD") : commit("more.ts");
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
  parity([first], 3, base, "--delta-from");
});
void test("text-only delta carries a full review", (t) => {
  const { commit, parity, first, base } = setup(
    t,
    '- Review-options: {"text_only_paths":["README.md"]}\n',
  );
  commit("README.md");
  parity([first], 0, base, "text-only delta");
});
void test("a replayed patch carries its review", (t) => {
  const { commit, git, parity, first, base, head } = setup(t);
  git("checkout", "-q", "--detach", base);
  const b = commit("upstream");
  git("cherry-pick", head);
  parity([first], 0, b, "equivalent patch");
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
      note ? undefined : "advisory: redesign",
    );
  });
void test("blocking findings reach the escalation threshold", (t) => {
  const { first, parity, base } = setup(t);
  parity(
    [{ ...first, result: "findings", implementer: "worker", finding_classes: { security: 3 } }],
    3,
    base,
    "orch.py escalate",
  );
});
void test("overrun still defers before locking", (t) => {
  const { first, run } = setup(t, '- Review-options: {"max_rounds":2}\n');
  const rows = ["one", "two", "three"].map((run_id) => ({ ...first, run_id }));
  const { actual, py } = run(rows);
  const entries = rows.map((r, i) => [i, pyJsonLoads(JSON.stringify(r)) as PyObject] as const);
  const lp = {
    ref,
    repo: "demo",
    aliases: new Map(),
    options: { max_rounds: 2 },
  } as unknown as Parameters<typeof protocolReminder>[1]["lp"];
  const lines = protocolReminder(
    {},
    { lp, repo: lp.repo, assets: new Map(), ledgerPath: "ledger" },
    entries,
  )();
  assert.equal("advisory: " + lines.join("\nadvisory: "), py.stdout.split("\n")[0]);
  assert.ok(py.stdout.includes("advisory: PR-7: 3 review rounds exceed cap 2"), py.stdout);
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

void test("a later finding inside the reviewed range is inherited", (t) => {
  const { first, commit, base, parity } = setup(t);
  const h = commit("more.ts");
  parity(
    [cleanRow(ref, base, h, "wide"), { ...first, ...findings }],
    3,
    base,
    "review findings: one on",
  );
});
void test("a new full review supersedes findings on a changed patch", (t) => {
  const { first, commit, base, parity } = setup(t);
  const h = commit("more.ts");
  parity([{ ...first, ...findings }, cleanRow(ref, base, h, "two")], 0);
});
void test("a prior review with findings names the runs to resolve", (t) => {
  const { first, commit, base, parity } = setup(t);
  commit("more.ts");
  parity([{ ...first, ...findings }], 3, base, "--resolves one");
});
void test("a stale changed base without a matching review defers before locking", (t) => {
  const { run, first, git, base, commit, head } = setup(t);
  git("checkout", "-q", "--detach", base);
  const b = commit("upstream");
  git("cherry-pick", head);
  commit("more.ts");
  assert.equal(run([first], b).actual.status, "defer");
});
for (const reset of [false, true]) {
  void test(
    "escalation uses the selected rung and resets after escalation=" + String(reset),
    (t) => {
      const { first, base, parity } = setup(t);
      const select = {
        event: "select",
        ref,
        repo: "demo",
        effective: "pool:worker@high",
        role: "implementer",
        risk: "medium",
        complexity: "complex",
      };
      const row = {
        ...first,
        result: "findings",
        implementer: "worker",
        finding_classes: { security: 3 },
      };
      const escalated = { event: "escalate", ref, repo: "demo", role: "implementer" };
      parity(
        reset ? [select, row, escalated] : [select, row],
        3,
        base,
        reset ? undefined : "--current pool:worker@high",
      );
    },
  );
}
void test("changes outside text paths include the offending path in recovery", (t) => {
  const { first, base, commit, parity } = setup(
    t,
    '- Review-options: {"text_only_paths":["README.md"]}\n',
  );
  commit("more.ts");
  parity([first], 3, base, "'more.ts' outside the text-only allowance");
});
void test("open findings on two matching heads get distinct recovery commands", (t) => {
  const { first, git, base, parity } = setup(t);
  git("commit", "--allow-empty", "-qm", "same tree");
  const later = cleanRow(ref, base, git("rev-parse", "HEAD"), "two");
  parity(
    [
      { ...first, ...findings },
      { ...later, ...findings },
    ],
    3,
    base,
    "; then orch.py review-round",
  );
});
