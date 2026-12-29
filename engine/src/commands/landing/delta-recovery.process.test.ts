import assert from "node:assert/strict";
import { appendFileSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { test, type TestContext } from "node:test";

import { spawnUtf8Exec, type Exec } from "../../core/entry.ts";
import { landCheckCmd } from "./entry-p9b.ts";
import { findings, ref, setup } from "./full-range-fixture.process.test.ts";
import { cleanRow } from "./node-compositor-fixture.test.ts";

const policy = '- Review-options: {"max_rounds":20,"chain_automatic_merges":false}\n';
// Base already passes changed, otherwise defers with cross-base delta. A contained finding requires a full review.
// A patch equivalent to a predecessor keeps its own recovery range.
// A changed patch can pass. No hold may publish a receipt.
for (const [kind, code] of [
  ["contained", 3],
  ["equivalent", 3],
  ["grouped", 3],
  ["changed", 0],
  ["early", 0],
  ["blocked", 3],
] as const)
  void test("cross-base recovery " + kind, (t) => {
    const fx = setup(t, policy);
    const { git, base, head, commit } = fx;
    const old = commit("old");
    git("checkout", "-q", "--detach", base);
    const up = commit("up");
    git("cherry-pick", head, old);
    const prior = kind === "changed" ? commit("corrected") : git("rev-parse", "HEAD");
    const inner = commit("inner");
    const tip = commit("tip");
    const first = cleanRow(ref, up, prior, "start");
    const innerRange = kind === "contained" || kind === "early";
    const bad = {
      ...cleanRow(ref, innerRange ? prior : base, innerRange ? inner : old, "bad"),
      ...findings,
    };
    const last = {
      ...cleanRow(ref, up, tip, "last"),
      delta_from: prior,
      ...(kind === "blocked" ? findings : {}),
    };
    const rows = kind === "early" ? [bad, first, last] : [first, bad, last];
    if (kind === "grouped") rows.splice(2, 0, { ...bad, run_id: "another" });
    const { actual, py, saved, expected } = fx.run(rows, up);
    assert.equal(py.exitCode, code, py.stdout);
    assert.equal(py.stdout.includes("review findings: bad"), code === 3, py.stdout);
    assert.deepEqual(actual, { status: "handled", ...py });
    assert.deepEqual(saved, expected);
  });

// Base defers with cross-base delta. Only an independent full
// review can supersede the late contained finding. The enclosing author is
// used only when the intermediate range has no receipt of its own.
for (const [kind, held] of [
  ["independent", false],
  ["unidentified", true],
  ["enclosing", true],
  ["own receipt", false],
  ["author", true],
] as const)
  void test("scoped full review " + kind, (t) => {
    const fx = setup(t, policy);
    const { base, head, commit } = fx;
    const prior = commit("prior");
    const tip = commit("tip");
    const path = fx.repo + "/../catalog.yaml";
    writeFileSync(
      path,
      "models:\n  - { id: alpha, family: a, provider: pool-a, rating: 30 }\n  - { id: beta, family: b, provider: pool-b, rating: 52 }\n",
    );
    fx.args.push("--catalog", path);
    const scope = {
      event: "implementation",
      repo: "demo",
      ref,
      base,
      role: "implementer",
      model: "alpha",
      family: "a",
      effort: "high",
      provider: "pool-a",
    };
    const review = {
      role: "reviewer",
      model: "beta",
      provider: "pool-b",
      effort: "high",
      family: "b",
      implementer: "alpha",
      author_family: "a",
    };
    const rows = [
      ...(kind === "enclosing" || kind === "own receipt"
        ? [{ ...scope, head: tip, model: "other" }]
        : []),
      ...(kind === "enclosing" ? [] : [{ ...scope, head: prior }]),
      { ...cleanRow(ref, base, head, "start") },
      { ...cleanRow(ref, base, tip, "last"), ...review, delta_from: head },
      { ...cleanRow(ref, head, prior, "bad"), ...findings },
      {
        ...cleanRow(ref, base, prior, "full"),
        ...(kind === "unidentified" ? {} : review),
        ...(kind === "author" ? { role: "implementer" } : {}),
      },
    ];
    const { actual, py, saved, expected } = fx.run(rows);
    assert.equal(py.stdout.includes("review findings: bad"), held, py.stdout);
    assert.equal(py.exitCode, held ? 3 : 0, py.stdout);
    assert.deepEqual(actual, { status: "handled", ...py });
    assert.deepEqual(saved, expected);
  });

function rebasedGraph(t: TestContext, merge = false) {
  const fx = setup(t, policy);
  const { git, base, head, commit } = fx;
  const old = commit("old");
  git("checkout", "-q", "--detach", base);
  let up = commit("up");
  if (merge) {
    git("checkout", "-q", "--detach", base);
    const side = commit("side");
    git("checkout", "-q", "--detach", up);
    git("merge", "-q", "--no-ff", side, "-m", "m");
    up = git("rev-parse", "HEAD");
  }
  git("cherry-pick", head, old);
  const prior = git("rev-parse", "HEAD");
  const inner = commit("inner");
  const tip = commit("tip");
  return { fx, old, up, prior, inner, tip, base, head };
}

// F1: a clean delta superseded by a later full review does not drag predecessor findings,
// while clean predecessors and deltas after the cutoff still do, and `first` stays unchanged.
for (const [kind, code] of [
  ["superseded pass", 0],
  ["superseded blocked tip", 3],
  ["clean start control", 3],
  ["delta after cutoff control", 3],
] as const)
  void test("predecessor cutoff " + kind, (t) => {
    const { fx, old, up, prior, inner, tip, base } = rebasedGraph(t);
    const p0 = {
      ...cleanRow(ref, up, prior, "start"),
      ...(kind === "clean start control" ? {} : findings),
    };
    const delta = {
      ...cleanRow(ref, up, kind === "delta after cutoff control" ? inner : tip, "delta"),
      delta_from: prior,
    };
    const full = cleanRow(ref, up, tip, "full");
    const late = { ...cleanRow(ref, base, old, "late"), ...findings };
    const rows =
      kind === "superseded blocked tip"
        ? [
            p0,
            delta,
            full,
            late,
            { ...cleanRow(ref, up, tip, "again"), ...findings, delta_from: inner },
          ]
        : kind === "delta after cutoff control"
          ? [p0, delta, full, { ...cleanRow(ref, up, tip, "after"), delta_from: inner }, late]
          : [p0, delta, full, late];
    const { actual, py, saved, expected } = fx.run(rows, up);
    assert.equal(py.exitCode, code, py.stdout);
    assert.equal(
      py.stdout.includes("review findings: late"),
      kind === "clean start control" || kind === "delta after cutoff control",
      py.stdout,
    );
    if (kind === "superseded blocked tip" || kind === "delta after cutoff control") {
      assert.deepEqual(actual, { status: "defer", reason: "multiple delta destinations" });
      return;
    }
    assert.deepEqual(actual, { status: "handled", ...py });
    assert.deepEqual(saved, expected);
  });

void test("predecessor cutoff defers when a scoped pass would need the catalog", (t) => {
  const { fx, up, prior, inner, tip } = rebasedGraph(t);
  const path = fx.repo + "/../catalog.yaml";
  writeFileSync(
    path,
    "models:\n  - { id: alpha, family: a, provider: pool-a, rating: 30 }\n  - { id: beta, family: b, provider: pool-b, rating: 52 }\n",
  );
  fx.args.push("--catalog", path);
  const scope = {
    event: "implementation",
    repo: "demo",
    ref,
    base: up,
    head: tip,
    role: "implementer",
    model: "alpha",
    family: "a",
    effort: "high",
    provider: "pool-a",
  };
  const reviewer = {
    role: "reviewer",
    model: "beta",
    provider: "pool-b",
    effort: "high",
    family: "b",
    implementer: "alpha",
    author_family: "a",
  };
  const rows = [
    scope,
    { ...cleanRow(ref, up, prior, "start"), ...findings },
    { ...cleanRow(ref, prior, inner, "contained"), ...findings },
    { ...cleanRow(ref, up, tip, "delta"), ...reviewer, delta_from: prior },
    cleanRow(ref, up, tip, "unqualified-full"),
  ];
  const { actual, py } = fx.run(rows, up);
  assert.equal(py.exitCode, 3, py.stdout);
  assert.ok(py.stdout.includes("review findings: contained"), py.stdout);
  assert.deepEqual(actual, { status: "defer", reason: "scoped predecessor qualification" });
});

// F2: an upstream merge defers inherited merge recovery before any replay,
// while histories that cannot defer there stay native.
for (const order of ["first-then-bad", "bad-then-first"] as const)
  void test("upstream merge defers before replay: " + order, (t) => {
    const { fx, old, up, prior, tip, base } = rebasedGraph(t, true);
    const first = cleanRow(ref, up, prior, "start");
    const bad = { ...cleanRow(ref, base, old, "bad"), ...findings };
    const last = { ...cleanRow(ref, up, tip, "last"), delta_from: prior };
    const rows = order === "first-then-bad" ? [first, bad, last] : [bad, first, last];
    const { actual } = fx.native(rows, up);
    assert.deepEqual(actual, { status: "defer", reason: "inherited merge recovery" });
  });

for (const kind of ["blocked tip", "superseded by cutoff", "non-matching patch"] as const)
  void test("upstream merge stays native when recovery cannot defer: " + kind, (t) => {
    const { fx, old, up, prior, tip, base } = rebasedGraph(t, true);
    const first = cleanRow(ref, up, prior, "start");
    const other = kind === "non-matching patch" ? base : base;
    const badHead = kind === "non-matching patch" ? fx.head : old;
    const bad = { ...cleanRow(ref, other, badHead, "bad"), ...findings };
    const last = {
      ...cleanRow(ref, up, tip, "last"),
      delta_from: prior,
      ...(kind === "blocked tip" ? findings : {}),
    };
    const rows =
      kind === "superseded by cutoff"
        ? [first, bad, last, cleanRow(ref, up, tip, "full")]
        : [first, bad, last];
    const { actual, py, saved, expected } = fx.run(rows, up);
    assert.equal(py.exitCode, kind === "blocked tip" ? 3 : 0, py.stdout);
    assert.deepEqual(actual, { status: "handled", ...py });
    assert.deepEqual(saved, expected);
  });

function traceGit(fx: ReturnType<typeof setup>, rows: Record<string, unknown>[], base = fx.base) {
  fx.native(rows, base);
  const calls: string[] = [];
  const exec: Exec = (request) => {
    if (request.file === "git") calls.push(request.args.join(" "));
    return spawnUtf8Exec(request);
  };
  const actual = landCheckCmd(fx.args, { exec, cwd: fx.repo, env: fx.env });
  return { actual, calls };
}

// F3: Git-free exclusions run before checkRecoveryHistory touches Git, and cached
// merges are reused.
for (const kind of ["conflict", "same-family", "required-catalog"] as const)
  void test("git-free recovery exclusion avoids recovery git reads: " + kind, (t) => {
    const fx = setup(
      t,
      '- Review-options: {"max_rounds":20,"chain_automatic_merges":false,"block_followups_before_cap":true}\n',
    );
    const { base, head, commit } = fx;
    const mid = commit("mid");
    const tip = commit("tip");
    const path = fx.repo + "/../catalog.yaml";
    writeFileSync(
      path,
      "models:\n  - { id: alpha, family: a, provider: pool-a, rating: 30 }\n  - { id: alpha2, family: a, provider: pool-a, rating: 30 }\n  - { id: beta, family: b, provider: pool-b, rating: 52 }\n",
    );
    fx.args.push("--catalog", path);
    const impl = (h: string, extra: Record<string, unknown> = {}) => ({
      event: "implementation",
      repo: "demo",
      ref,
      base,
      head: h,
      role: "implementer",
      model: "alpha",
      family: "a",
      effort: "high",
      provider: "pool-a",
      ...extra,
    });
    const rows =
      kind === "conflict"
        ? [
            impl(mid),
            impl(mid, { role: "orchestrator" }),
            impl(tip),
            { ...cleanRow(ref, base, tip, "full0"), finding_classes: { "follow-up": 1 } },
            { ...cleanRow(ref, base, mid, "full1"), role: "reviewer" },
            { ...cleanRow(ref, base, head, "bad"), ...findings },
            {
              ...cleanRow(ref, base, tip, "delta"),
              delta_from: mid,
              result: "findings",
              finding_classes: { "follow-up": 1 },
              role: "reviewer",
              model: "beta",
              provider: "pool-b",
              effort: "high",
              family: "b",
              implementer: "alpha",
              author_family: "a",
              relation: "cross-family",
            },
          ]
        : kind === "same-family"
          ? [
              impl(tip),
              cleanRow(ref, base, tip, "full0"),
              {
                ...cleanRow(ref, base, mid, "full1"),
                role: "reviewer",
                model: "alpha2",
                provider: "pool-a",
                effort: "high",
                family: "a",
                implementer: "alpha",
                author_family: "a",
                relation: "same-family",
              },
              { ...cleanRow(ref, base, head, "bad"), ...findings },
              { ...cleanRow(ref, base, tip, "delta"), delta_from: mid },
            ]
          : [
              impl(tip),
              { ...cleanRow(ref, base, mid, "prior"), finding_classes: { "follow-up": 1 } },
              { ...cleanRow(ref, base, tip, "full0"), role: "reviewer" },
              { ...cleanRow(ref, base, tip, "delta"), delta_from: mid },
            ];
    const { actual, calls } = traceGit(fx, rows);
    const expectedReason =
      kind === "conflict"
        ? "conflicting scope on a contributing range"
        : "scoped predecessor qualification";
    assert.deepEqual(actual, { status: "defer", reason: expectedReason });
    // Only preflight's two `merge-base --is-ancestor` calls and recoveryRoute's single
    // `--merges mid..tip` call run; checkRecoveryHistory adds zero Git reads.
    assert.equal(calls.filter((c) => c.includes("merge-base --is-ancestor")).length, 2);
    assert.equal(calls.filter((c) => c.includes("--merges")).length, 1);
  });

void test("cached delta merge is reused without extra recovery git reads", (t) => {
  const fx = setup(t, policy);
  const { git, base, head, commit } = fx;
  git("checkout", "-q", "--detach", base);
  const side = commit("side");
  git("checkout", "-q", "--detach", head);
  git("merge", "-q", "--no-ff", side, "-m", "m");
  const tip = commit("tip");
  const rows = [
    cleanRow(ref, base, head, "start"),
    { ...cleanRow(ref, head, tip, "bad"), ...findings },
    { ...cleanRow(ref, base, tip, "last"), delta_from: head },
  ];
  const { actual, calls } = traceGit(fx, rows);
  assert.deepEqual(actual, { status: "defer", reason: "cross-base delta" });
  // Only recoveryRoute's single `--merges head..tip` call ran; checkRecoveryHistory added none.
  // Preflight runs 2 `merge-base --is-ancestor` calls and fullRanges's matcher runs 1.
  assert.equal(calls.filter((c) => c.includes("--merges")).length, 1);
  assert.equal(calls.filter((c) => c.includes("merge-base --is-ancestor")).length, 3);
});

void test("merge inside target before delta_from uses at most one merge check when early", (t) => {
  const fx = setup(t, policy);
  const { git, base, head, commit } = fx;
  git("checkout", "-q", "--detach", base);
  const side = commit("side");
  git("checkout", "-q", "--detach", head);
  git("merge", "-q", "--no-ff", side, "-m", "m");
  const mid = commit("mid");
  const tip = commit("tip");
  const rows = [
    { ...cleanRow(ref, mid, tip, "bad"), ...findings },
    cleanRow(ref, base, mid, "start"),
    { ...cleanRow(ref, base, tip, "last"), delta_from: mid },
  ];
  const { actual, calls } = traceGit(fx, rows);
  assert.deepEqual(actual, { status: "defer", reason: "cross-base delta" });
  // recoveryRoute checks mid..tip once; checkRecoveryHistory checks base..tip once and stops.
  assert.equal(calls.filter((c) => c.includes("--merges")).length, 2);
  assert.equal(calls.filter((c) => c.includes("merge-base --is-ancestor")).length, 3);
});

// Round 3 F1: extra --merges reads on defer->defer stay O(1) independent of prefix count N
// (both abandoned-branch merges with multiple findings and upstream merges), while linear
// early/full neighbours still pass and blocked still holds.
for (const kind of ["two0", "two8", "early-pass", "full-pass", "blocked-hold"] as const)
  void test("bounded linearity check independent of prefix count: " + kind, (t) => {
    const fx = setup(t, '- Review-options: {"max_rounds":40,"chain_automatic_merges":false}\n');
    const { git, base, head, commit } = fx;
    let merged = "";
    if (kind === "two0" || kind === "two8") {
      git("checkout", "-q", "--detach", base);
      const side = commit("side");
      git("checkout", "-q", "--detach", head);
      git("merge", "-q", "--no-ff", side, "-m", "merge");
      merged = commit("merged");
      git("checkout", "-q", "--detach", head);
    }
    const prev = [head];
    for (let i = 0; i < (kind === "two8" ? 7 : 3); i++) prev.push(commit("f" + String(i)));
    const mid = commit("mid");
    const tip = commit("tip");
    const earlier =
      kind === "two0" ? [] : prev.map((h, i) => cleanRow(ref, base, h, "h" + String(i)));
    if (merged) earlier.push(cleanRow(ref, base, merged, "unrelated"));
    const first = cleanRow(ref, base, mid, "start");
    const bad = { ...cleanRow(ref, mid, tip, "bad"), ...findings };
    const last = {
      ...cleanRow(ref, base, tip, "last"),
      delta_from: mid,
      ...(kind === "blocked-hold" ? findings : {}),
    };
    const rows =
      kind === "early-pass"
        ? [...earlier, bad, first, last]
        : kind === "full-pass"
          ? [...earlier, first, bad, last, cleanRow(ref, base, tip, "full")]
          : kind === "two0" || kind === "two8"
            ? [...earlier, first, bad, { ...bad, run_id: "bad2" }, last]
            : [...earlier, first, bad, last];
    if (kind === "two0" || kind === "two8") {
      const { actual, calls } = traceGit(fx, rows, base);
      assert.deepEqual(actual, { status: "defer", reason: "cross-base delta" });
      // 1 `--merges` in recoveryRoute + 1 grouped `--merges` on base, regardless of N=0 vs N=8.
      assert.equal(calls.filter((c) => c.includes("--merges")).length, 2);
      assert.equal(calls.filter((c) => c.includes("merge-tree")).length, 0);
      return;
    }
    const { actual, py, saved, expected } = fx.run(rows, base);
    assert.equal(py.exitCode, kind === "blocked-hold" ? 3 : 0, py.stdout);
    assert.deepEqual(actual, { status: "handled", ...py });
    assert.deepEqual(saved, expected);
  });

for (const count of [0, 8] as const)
  void test("upstream merge defer uses constant --merges count for N=" + String(count), (t) => {
    const fx = setup(t, '- Review-options: {"max_rounds":40,"chain_automatic_merges":false}\n');
    const { git, base, head, commit } = fx;
    const old = commit("old");
    git("checkout", "-q", "--detach", base);
    const side = commit("side");
    git("checkout", "-q", "--detach", base);
    commit("up");
    git("merge", "-q", "--no-ff", side, "-m", "m");
    const up = git("rev-parse", "HEAD");
    const extra = Array.from({ length: count }, (_, i) =>
      cleanRow(ref, up, commit("e" + String(i)), "e" + String(i)),
    );
    git("checkout", "-q", "--detach", up);
    git("cherry-pick", head, old);
    const prior = git("rev-parse", "HEAD");
    commit("inner");
    const tip = commit("tip");
    const rows = [
      ...extra,
      cleanRow(ref, up, prior, "start"),
      { ...cleanRow(ref, base, old, "bad"), ...findings },
      { ...cleanRow(ref, up, tip, "last"), delta_from: prior },
    ];
    const { actual, calls } = traceGit(fx, rows, up);
    assert.deepEqual(actual, { status: "defer", reason: "inherited merge recovery" });
    // Constant 4 `--merges` calls (1 recoveryRoute + 2 grouped bases + 1 checkRecovery), never O(N).
    assert.equal(calls.filter((c) => c.includes("--merges")).length, 4);
    assert.equal(calls.filter((c) => c.includes("merge-tree")).length, 0);
  });

// Round 3 F2: sweep appending a dirty finding at EVERY Git call from the first `--merges`
// through the end of pre-lock recovery; never exit 1, never replay or lock before defer.
void test("concurrent dirty append sweep across every new recovery git call", (t) => {
  const { fx, old, up, prior, tip, base } = rebasedGraph(t);
  const rows = [
    cleanRow(ref, up, prior, "start"),
    { ...cleanRow(ref, base, old, "bad"), ...findings },
    { ...cleanRow(ref, up, tip, "last"), delta_from: prior },
  ];
  const ledger = fx.args[fx.args.indexOf("--ledger") + 1] ?? "";
  const receipt = fx.args.at(-1) ?? "";
  const before = rows.map((r) => JSON.stringify(r) + "\n").join("");
  const dirtyRow =
    JSON.stringify({ ...cleanRow(ref, up, tip, "later"), ...findings, dirty: true }) + "\n";
  const { calls: baseline } = traceGit(fx, rows, up);
  const startAt = baseline.findIndex((c) => c.includes("--merges"));
  assert.ok(startAt >= 0);
  // Sweep every call from the first `--merges` across the entire pre-lock recovery window.
  for (let at = startAt; at < baseline.length; at++) {
    rmSync(ledger + ".reviews.lock.sqlite", { force: true });
    rmSync(receipt, { force: true });
    writeFileSync(ledger, before);
    let seen = 0;
    let replays = 0;
    let injected = false;
    const exec: Exec = (request) => {
      if (request.file === "git") {
        if (request.args.includes("merge-tree")) replays++;
        if (seen === at && !injected) {
          injected = true;
          appendFileSync(ledger, dirtyRow);
        }
        seen++;
      }
      return spawnUtf8Exec(request);
    };
    const actual = landCheckCmd(fx.args, { exec, cwd: fx.repo, env: fx.env });
    assert.ok(injected);
    assert.notEqual(
      actual.status === "handled" ? actual.exitCode : -1,
      1,
      `call ${String(at)} (${baseline[at] ?? ""}) exited 1`,
    );
    if (actual.status === "defer") {
      assert.equal(replays, 0, `call ${String(at)} replayed before defer`);
      assert.equal(existsSync(ledger + ".reviews.lock.sqlite"), false, `call ${String(at)} locked`);
    }
  }
});

// Round 2 F2: concurrent ledger change before recovery entry or before a new recovery
// read restores pre-lock deferral without replay or lock; unchanged neighbours pass/hold.
for (const kind of [
  "entry-dirty",
  "entry-partial",
  "mid-recovery-dirty",
  "unchanged-pass",
  "unchanged-hold",
  "present-hold",
] as const)
  void test("concurrent ledger guard on recovery path: " + kind, (t) => {
    const { fx, old, up, prior, tip, base } = rebasedGraph(t);
    const priorHead = kind === "unchanged-pass" ? fx.commit("extra") : prior;
    const targetTip = kind === "unchanged-pass" ? fx.commit("extra-tip") : tip;
    const first = cleanRow(ref, up, priorHead, "start");
    const bad = { ...cleanRow(ref, base, old, "bad"), ...findings };
    const last = { ...cleanRow(ref, up, targetTip, "last"), delta_from: priorHead };
    const extra = { ...cleanRow(ref, up, targetTip, "later"), ...findings, dirty: false };
    const rows = kind === "present-hold" ? [first, bad, last, extra] : [first, bad, last];
    if (kind === "unchanged-pass" || kind === "unchanged-hold" || kind === "present-hold") {
      const { actual, py, saved, expected } = fx.run(rows, up);
      assert.equal(py.exitCode, kind === "unchanged-pass" ? 0 : 3, py.stdout);
      assert.deepEqual(actual, { status: "handled", ...py });
      assert.deepEqual(saved, expected);
      return;
    }
    // Prepare state and ledger via native on a no-op, then clear its lock/receipt and run with hook.
    const ledger = fx.args[fx.args.indexOf("--ledger") + 1] ?? "";
    fx.native(rows, up);
    rmSync(ledger + ".reviews.lock.sqlite", { force: true });
    rmSync(fx.args.at(-1) ?? "", { force: true });
    const before = rows.map((r) => JSON.stringify(r) + "\n").join("");
    writeFileSync(ledger, before);
    let mergesSeen = 0;
    let replays = 0;
    let injected = false;
    const triggerAt = kind === "mid-recovery-dirty" ? 2 : 1;
    const exec: Exec = (request) => {
      if (request.file === "git") {
        if (request.args.includes("merge-tree")) replays++;
        if (request.args.includes("--merges")) {
          mergesSeen++;
          if (mergesSeen === triggerAt && !injected) {
            injected = true;
            const add =
              kind === "entry-partial" ? "{" : JSON.stringify({ ...extra, dirty: true }) + "\n";
            appendFileSync(ledger, add);
          }
        }
      }
      return spawnUtf8Exec(request);
    };
    const actual = landCheckCmd(fx.args, { exec, cwd: fx.repo, env: fx.env });
    assert.equal(injected, true);
    assert.equal(replays, 0);
    assert.equal(existsSync(ledger + ".reviews.lock.sqlite"), false);
    assert.deepEqual(actual, { status: "defer", reason: "cross-base delta" });
  });

for (const kind of ["links", "findings"] as const)
  void test("extra " + kind + " defer before grouped recovery reads", (t) => {
    const { fx, up, prior, tip, base, old } = rebasedGraph(t);
    const rows = [
      cleanRow(ref, up, prior, "start"),
      { ...cleanRow(ref, base, old, "bad"), ...findings },
      { ...cleanRow(ref, up, tip, "last"), delta_from: prior },
    ];
    for (const count of [1, 8]) {
      const extra = [];
      let from = prior;
      for (let i = 0; i < count; i++) {
        const head = fx.commit(kind + String(count) + "-" + String(i));
        extra.push({
          ...cleanRow(ref, up, head, "extra" + String(i)),
          ...(kind === "links" ? { delta_from: from } : findings),
        });
        from = head;
      }
      fx.git("checkout", "-q", "--detach", tip);
      const { actual, calls } = traceGit(fx, [...extra, ...rows], up);
      assert.equal(actual.status, "defer");
      assert.equal(calls.filter((c) => c.includes("--merges")).length, 1);
    }
  });

void test("a blocking clean review on another base stops before recovery reads", (t) => {
  const { fx, up, prior, tip, base, old } = rebasedGraph(t);
  const rows = [
    { ...cleanRow(ref, up, tip, "opening"), ...findings },
    { ...cleanRow(ref, up, prior, "start"), ...findings },
    { ...cleanRow(ref, base, old, "other"), carb_decision: "redesign-required" },
    { ...cleanRow(ref, up, tip, "last"), delta_from: prior },
  ];
  const { actual, calls } = traceGit(fx, rows, up);
  assert.equal(actual.status, "defer");
  assert.equal(calls.filter((c) => c.includes("--merges")).length, 1);
});
