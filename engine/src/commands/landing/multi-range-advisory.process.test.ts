import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { test } from "node:test";

import { parseLandCheck } from "../shared/namespace.ts";
import { landCheckCmd as decide } from "./entry-p8.ts";
import { nodeCompositorPorts } from "./entry-p9b.ts";
import { pyJsonLoads, type PyObject } from "./forge/entry.ts";
import { ref, findings, setup } from "./full-range-fixture.process.test.ts";
import { cleanRow } from "./node-compositor-fixture.test.ts";
import { protocolReminder } from "./protocol-advisories.ts";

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

const four = '- Review-options: {"max_rounds":4}\n';
void test("R1 F1 capped clean rounds cannot authorize carried evidence", (t) => {
  const { run, git, first } = setup(t, '- Review-options: {"max_rounds":2}\n');
  git("commit", "--allow-empty", "-qm", "carry");
  const { actual, py } = run([first, { ...first, run_id: "two" }]);
  assert.equal(py.exitCode, 3, py.stdout);
  assert.equal(actual.status, "defer");
});
for (const high of [false, true])
  void test("R1 F2 unqualified full review high=" + String(high), (t) => {
    const { run, first, base, commit, args } = setup(t, four);
    const h = commit("new.ts");
    const wide = cleanRow(ref, base, h, "wide");
    if (high) args[args.indexOf("low")] = "high";
    const { actual, py } = run([
      wide,
      { ...first, ...findings, run_id: "inner" },
      { ...wide, run_id: "late", role: "implementer" },
    ]);
    assert.equal(py.exitCode, 3, py.stdout);
    assert.ok(py.stdout.includes("review findings: inner"), py.stdout);
    if (high) assert.equal(actual.status, "defer");
    else assert.deepEqual(actual, { status: "handled", ...py });
  });
for (const lateral of [false, true])
  void test("R1 F3 merge history lateral=" + String(lateral), (t) => {
    const { run, first, base, git, commit, head } = setup(t);
    git("checkout", "-q", "--detach", lateral ? head : base);
    const tip = commit("side");
    git("checkout", "-q", "feat");
    git("merge", "-q", "--no-ff", tip, "-m", "merged");
    const { actual, py } = run([first], lateral ? base : tip);
    if (!lateral) assert.ok(py.stdout.includes("chained merge"), py.stdout);
    assert.equal(actual.status, "defer");
  });
void test("R1 F4 stale evidence with an intermediate finding", (t) => {
  const { run, first, base, commit } = setup(t);
  const mid = commit("mid");
  commit("new");
  const { actual } = run([{ ...cleanRow(ref, base, mid, "mid"), ...findings }, first]);
  assert.equal(actual.status, "defer");
});
void test("R1 F4 contained finding on another base requires a full review", (t) => {
  const { parity, head, base, commit } = setup(t);
  const mid = commit("mid"),
    tip = commit("new");
  parity(
    [cleanRow(ref, base, tip, "wide"), { ...cleanRow(ref, head, mid, "inner"), ...findings }],
    3,
    base,
    "review findings: inner",
  );
});
void test("R1 F4 intermediate full coverage after a contained finding", (t) => {
  const { run, first, base, commit } = setup(t, four);
  const mid = commit("mid"),
    tip = commit("new");
  assert.equal(
    run([
      cleanRow(ref, base, tip, "wide"),
      { ...first, ...findings },
      cleanRow(ref, base, mid, "middle"),
    ]).actual.status,
    "defer",
  );
});
for (const empty of [true, false])
  void test("R1 F4/F5 invalid cross range empty run=" + String(empty), (t) => {
    const { run, first, base, commit } = setup(t);
    const tip = commit("new");
    const row = empty ? { ...first, run_id: "" } : { ...first, head: base };
    assert.equal(run([row, cleanRow(ref, base, tip, "wide")]).actual.status, "defer");
  });
void test("R1 F4 invalid UTF-8 text change", (t) => {
  const { repo, git, first, run } = setup(
    t,
    '- Review-options: {"text_only_paths":["README.md"]}\n',
  );
  writeFileSync(repo + "/README.md", Buffer.from([255, 10]));
  git("commit", "-qam", "invalid");
  const { actual, py } = run([first]);
  assert.ok(py.stdout.includes("unreadable front matter"), py.stdout);
  assert.equal(actual.status, "defer");
});
void test("R1 F5 protocol reminder reads refreshed entries", (t) => {
  const { run, first, repo, env, args } = setup(t);
  run([first]);
  const lines: string[] = [];
  const ports = nodeCompositorPorts({ cwd: repo, env, out: (l) => void lines.push(l) });
  const read = ports.readReviewEntries;
  const changed = { ...first, ...findings, result: "design-gap" };
  const parsed = parseLandCheck(["land-check", ...args], { cwd: repo, home: env.HOME });
  assert.equal(parsed.status, "ok");
  decide(
    { ...parsed.namespace },
    {
      ...ports,
      readReviewEntries: (path) => [
        ...read(path),
        [10, pyJsonLoads(JSON.stringify(changed)) as PyObject],
      ],
    },
  );
  assert.ok(
    lines.some((l) => l.startsWith("advisory: redesign")),
    lines.join("\n"),
  );
});
void test("R1 F6 inferred local tip with a different reviewed base", (t) => {
  const { run, first, head, commit, args, repo } = setup(t);
  const tip = commit("new");
  args.splice(
    0,
    args.length,
    "--ref",
    "local",
    "--repo-dir",
    repo,
    "--risk",
    "low",
    ...args.slice(10, 14),
  );
  const { actual } = run([
    { ...first, ref: "local", base: head, head: tip },
    { ...first, ref: "local", head: tip, run_id: "later" },
  ]);
  assert.equal(actual.status, "defer");
});
void test("R1 F6 explicit local base resolves to the reviewed merge base", (t) => {
  const { run, first, head, base, git, commit, args, repo } = setup(t);
  git("checkout", "-q", "--detach", base);
  const upstream = commit("upstream");
  git("checkout", "-q", "feat");
  args.splice(
    0,
    args.length,
    "--ref",
    "local",
    "--repo-dir",
    repo,
    "--base",
    upstream,
    "--head",
    head,
    "--risk",
    "low",
    ...args.slice(10, 14),
  );
  const { actual, py } = run([{ ...first, ref: "local" }], upstream);
  assert.equal(py.exitCode, 3, py.stdout + py.stderr);
  assert.ok(py.stdout.includes("target moved since the branch base"), py.stdout);
  assert.equal(actual.status, "defer");
});
