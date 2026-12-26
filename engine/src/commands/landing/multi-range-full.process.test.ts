import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { test } from "node:test";

import { ref, findings, setup } from "./full-range-fixture.process.test.ts";
import { cleanRow } from "./node-compositor-fixture.test.ts";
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
  parity(
    [
      { ...first, ...findings },
      { ...cleanRow(ref, base, h, "two"), role: "reviewer" },
    ],
    0,
  );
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

for (const full of [false, true])
  void test("equivalent patch evidence cap, full=" + String(full), (t) => {
    const { args, base, git, parity } = setup(t, '- Review-options: {"max_rounds":15}\n');
    if (full) args.push("--full");
    const rows = Array.from({ length: 12 }, (_, i) => {
      const r = cleanRow(ref, base, git("rev-parse", "HEAD"), "run" + String(i));
      git("commit", "--allow-empty", "-qm", "carry");
      return r;
    });
    parity(rows, 0, base, full ? "equivalent patch" : "… 2 more (rerun with --full)");
  });

for (const merge of [false, true])
  void test("R1 indirect recovery after text-only delta, merge=" + String(merge), (t) => {
    const { first, git, commit, base, head, run } = setup(
      t,
      '- Review-options: {"text_only_paths":["README.md"],"chain_automatic_merges":false}\n',
    );
    git("checkout", "-q", "--detach", base);
    const upstream = commit("upstream");
    if (merge) {
      git("checkout", "-q", "feat");
      git("merge", "--no-ff", "-qm", "merge", upstream);
    } else git("cherry-pick", head);
    const middle = cleanRow(ref, upstream, git("rev-parse", "HEAD"), "two");
    commit("README.md");
    const { actual, py } = run([{ ...first, ...findings }, middle], upstream);
    assert.equal(py.exitCode, 3, py.stdout);
    assert.ok(!py.stdout.includes("--resolves one"), py.stdout);
    assert.deepEqual(actual, { status: "defer", reason: "indirect review recovery" });
  });

void test("R1 clean follow-ups on a contained range are not inherited", (t) => {
  const { first, base, commit, parity } = setup(
    t,
    '- Review-options: {"block_followups_before_cap":true}\n',
  );
  parity(
    [cleanRow(ref, base, commit("tip"), "wide"), { ...first, finding_classes: { "follow-up": 1 } }],
    0,
  );
});

void test("R1 unterminated front matter retains the last key on newline change", (t) => {
  const { repo, git, base, parity } = setup(
    t,
    '- Review-options: {"text_only_paths":["README.md"]}\n',
  );
  const edit = (suffix: string) => {
    writeFileSync(repo + "/README.md", "---\ntitle: test" + suffix);
    git("commit", "-qam", "metadata");
    return git("rev-parse", "HEAD");
  };
  const row = cleanRow(ref, base, edit(""), "one");
  edit("\n");
  parity([row], 3, base, "front matter: title");
});
