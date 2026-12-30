import assert from "node:assert/strict";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  ALWAYS_IRRELEVANT_EVENTS,
  captureLedgerRevision,
  createInvalidates,
  DEFAULT_TAIL_MAX_BYTES,
  isRelevantRow,
  parseDeltaRows,
  REPO_REF_OPTIONAL_EVENTS,
  SCOPED_GOVERNANCE_EVENTS,
  segmentStamp,
  unaffectedTail,
  type LedgerRevision,
  type RelevanceTarget,
  type SegmentStamp,
} from "./entry-e1.ts";

function withDir(run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "ao-tail-guard-"));
  try {
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const TARGET: RelevanceTarget = {
  targetRepos: ["my-repo"],
  aliases: new Map([["old-repo", "my-repo"]]),
  targetRefs: ["github.com/org/my-repo#42"],
  linkedIssues: ["github.com/org/tracker#77"],
  targetRunIds: ["run-observed-1", "sel-run-9"],
};

const inv = createInvalidates(TARGET);

void test("Branch A: ALWAYS_IRRELEVANT has only the 3 universally skipped events", () => {
  const expected = ["usage", "gate", "quota-sample"];
  assert.equal(ALWAYS_IRRELEVANT_EVENTS.size, 3);
  for (const event of expected) {
    assert.equal(ALWAYS_IRRELEVANT_EVENTS.has(event), true, event);
    assert.equal(inv({ event, repo: "my-repo", ref: "#42", run_id: "run-observed-1" }), false);
  }
  for (const excluded of [
    "stalled-tick",
    "board-nudge",
    "runtime-evidence",
    "complete",
    "failure",
    "filing",
    "report",
    "retro-upstream",
    "friction",
    "revert",
    "handback-receipt",
    "capacity",
    "capacity-success",
    "instance-hold",
    "retro",
    "identity-correction",
    "ReviewFindingAdjudicated",
    "scope",
    "plan",
  ]) {
    assert.equal(ALWAYS_IRRELEVANT_EVENTS.has(excluded), false, excluded);
  }
});

void test("Branch B: disjoint repo, PR, and run_id are irrelevant across all 25 scoped events", () => {
  assert.equal(SCOPED_GOVERNANCE_EVENTS.size, 25);
  assert.equal(REPO_REF_OPTIONAL_EVENTS.size, 3);
  const disjointRows = [
    {
      event: "review-round",
      repo: "other-repo",
      ref: "github.com/org/other-repo#99",
      run_id: "r-x",
    },
    { event: "review-round", repo: "my-repo", ref: "github.com/org/my-repo#99", run_id: "r-y" },
    { event: "review-cap", repo: "my-repo", ref: "#100", run_id: "r-cap" },
    { event: "implementation", repo: "other-repo", ref: "PR-101", run_id: "r-imp" },
    { event: "self-review", repo: "other-repo", ref: "feat/unrelated", run_id: "r-sr" },
    { event: "merge-review-chain", repo: "other-repo", ref: "#102" },
    { event: "select", repo: "other-repo", ref: "#103", run_id: "sel-other" },
    { event: "select", repo: "other-repo", run_id: "sel-other-no-ref" },
    { event: "select-receipt", repo: "other-repo", run_id: "sel-other-receipt" },
    { event: "select-floor", repo: "my-repo", ref: "#104" },
    { event: "dispatch-check", repo: "other-repo", ref: "#105", run_id: "dc-other" },
    { event: "dispatch", repo: "other-repo", ref: "#106", run_id: "d-other" },
    { event: "dispatch-hold", repo: "other-repo", ref: "#107" },
    { event: "dispatch-exempt", repo: "other-repo", ref: "#108" },
    { event: "escalate", repo: "other-repo", ref: "#109" },
    { event: "retro", repo: "other-repo" },
    { event: "retro", repo: "other-repo", ref: "#110" },
    { event: "complete", repo: "other-repo", ref: "#111", run_id: "r-c1" },
    { event: "failure", repo: "other-repo", ref: "#112", run_id: "r-f1" },
    { event: "filing", repo: "my-repo", ref: "#113", run_id: "r-fi1" },
    { event: "report", repo: "my-repo", ref: "#114", run_id: "r-rp1" },
    { event: "retro-upstream", repo: "other-repo", ref: "#115", run_id: "r-ru1" },
    { event: "friction", repo: "my-repo", ref: "#116", run_id: "r-fr1" },
    { event: "revert", repo: "other-repo", ref: "#117", run_id: "r-rv1" },
    { event: "handback-receipt", repo: "my-repo", ref: "#118", run_id: "r-hb1" },
    // REPO_REF_OPTIONAL without ref/ref_identity/linked_issues -> irrelevant even without repo
    { event: "stalled-tick", classification: "stalled" },
    { event: "board-nudge", reason: "ping", repo: "my-repo" },
    { event: "runtime-evidence", probe: "ok" },
    // REPO_REF_OPTIONAL with disjoint repo & numbered ref -> irrelevant
    { event: "board-nudge", repo: "other-repo", ref: "#119" },
  ];
  for (const row of disjointRows) {
    assert.equal(SCOPED_GOVERNANCE_EVENTS.has(row.event), true, row.event);
    assert.equal(inv(row), false, JSON.stringify(row));
  }
});

void test("Branch B: REPO_REF_OPTIONAL fails closed when carrying ref, ref_identity, linked_issues, or matching run_id", () => {
  for (const event of ["stalled-tick", "board-nudge", "runtime-evidence"]) {
    assert.equal(REPO_REF_OPTIONAL_EVENTS.has(event), true, event);
    // Without ref/ref_identity/linked_issues and disjoint run_id -> false
    assert.equal(inv({ event, run_id: "other-run" }), false, `${event} plain`);
    // Matching run_id -> true
    assert.equal(inv({ event, run_id: "run-observed-1" }), true, `${event} run_id`);
    // Carrying ref without repo -> fail-closed true
    assert.equal(inv({ event, ref: "#999" }), true, `${event} ref no repo`);
    // Carrying ref for same PR -> true
    assert.equal(inv({ event, repo: "my-repo", ref: "#42" }), true, `${event} same ref`);
    // Carrying ambiguous local ref in same repo -> true
    assert.equal(inv({ event, repo: "my-repo", ref: "feat/x" }), true, `${event} local ref`);
    // Carrying ref_identity -> full checks (missing repo or matching #N -> true)
    assert.equal(
      inv({ event, repo: "other-repo", ref: "#999", ref_identity: { item_id: "42" } }),
      true,
      `${event} ref_identity #42`,
    );
    // Carrying linked_issues with matching issue -> true
    assert.equal(
      inv({
        event,
        repo: "other-repo",
        ref: "#999",
        linked_issues: ["github.com/org/tracker#77"],
      }),
      true,
      `${event} linked_issues`,
    );
    // Invalid types on ref / ref_identity / linked_issues -> fail-closed true
    assert.equal(inv({ event, ref: 123 }), true, `${event} bad ref`);
    assert.equal(inv({ event, linked_issues: "not-array" }), true, `${event} bad linked_issues`);
  }
});

void test("F1: same-repo missing or non-numbered local ref (either side) invalidates; disjoint numbered items do not", () => {
  const mustInvalidate = [
    { event: "self-review", repo: "my-repo", ref: "feat/unrelated", run_id: "r-sr" },
    { event: "select", repo: "my-repo", run_id: "sel-other-no-ref" },
    { event: "select-receipt", repo: "my-repo", run_id: "sel-other-receipt" },
    { event: "implementation", repo: "my-repo", ref: "feat/x", run_id: "r-i1" },
    { event: "review-round", repo: "my-repo", ref: "feat/x", run_id: "r-r1" },
    { event: "review-round", repo: "my-repo", ref: "plan-item", run_id: "r-r2" },
    { event: "review-round", repo: "my-repo", ref: "feat/x2", run_id: "r-r3" },
    { event: "review-round", repo: "my-repo", ref: "item-7", run_id: "r-r5" },
    { event: "review-round", repo: "old-repo", ref: "lane5-foo", run_id: "r-r4" },
  ];
  for (const row of mustInvalidate) assert.equal(inv(row), true, JSON.stringify(row));

  // Local/ambiguous target ref: even a numeric PR-99 in the same repo MUST invalidate
  const localTargetInv = createInvalidates({ targetRepos: ["my-repo"], targetRefs: ["feat/a"] });
  assert.equal(localTargetInv({ event: "review-round", repo: "my-repo", ref: "PR-99" }), true);
  assert.equal(localTargetInv({ event: "review-round", repo: "my-repo", ref: "#99" }), true);
  // Different repo with disjoint ref still returns false
  assert.equal(localTargetInv({ event: "review-round", repo: "other-repo", ref: "PR-99" }), false);

  // Both sides unambiguous numeric items with different numbers -> false
  const pr42Inv = createInvalidates({ targetRepos: ["my-repo"], targetRefs: ["PR-42"] });
  assert.equal(pr42Inv({ event: "review-round", repo: "my-repo", ref: "PR-99" }), false);
  const disjointNumbered = [
    { event: "review-round", repo: "my-repo", ref: "PR-99", run_id: "r-d1" },
    { event: "review-round", repo: "my-repo", ref: "#99", run_id: "r-d2" },
    { event: "review-round", repo: "my-repo", ref: "github.com/org/my-repo#99", run_id: "r-d3" },
    {
      event: "review-round",
      repo: "my-repo",
      ref: "https://github.com/org/my-repo/pull/99",
      run_id: "r-d4",
    },
    {
      event: "review-round",
      repo: "my-repo",
      ref: "https://github.com/org/my-repo/issues/99",
      run_id: "r-d5",
    },
  ];
  for (const row of disjointNumbered) assert.equal(inv(row), false, JSON.stringify(row));
});

void test("Branch B: moved events invalidate when related by repo/ref, #N, or run_id", () => {
  const movedScoped = [
    "complete",
    "failure",
    "filing",
    "report",
    "retro-upstream",
    "friction",
    "revert",
    "handback-receipt",
  ];
  for (const event of movedScoped) {
    // Same repo & ref
    assert.equal(inv({ event, repo: "my-repo", ref: "github.com/org/my-repo#42" }), true, event);
    // Cross-repo same #N
    assert.equal(inv({ event, repo: "other-repo", ref: "github.com/x/y#42" }), true, `${event} #N`);
    // Different repo & ref, same run_id
    assert.equal(
      inv({ event, repo: "other-repo", ref: "#999", run_id: "run-observed-1" }),
      true,
      `${event} run_id`,
    );
  }
});

void test("Branch B: same PR, linked issue, alias, and ref_identity invalidate", () => {
  const relevantRows = [
    { event: "review-round", repo: "my-repo", ref: "github.com/org/my-repo#42", run_id: "new-r" },
    { event: "review-cap", repo: "my-repo", ref: "#42" },
    { event: "self-review", repo: "my-repo", ref: "PR-42" },
    { event: "review-round", repo: "old-repo", ref: "https://github.com/org/my-repo/pull/42" },
    { event: "review-round", repo: "my-repo", ref: "github.com/org/tracker#77" },
    { event: "review-cap", repo: "tracker", ref: "#77" },
    { event: "select-floor", repo: "my-repo", ref: "#42" },
    {
      event: "review-round",
      repo: "my-repo",
      ref: "alias-label",
      ref_identity: { kind: "forge", authority: "github.com", path: "org/my-repo", item_id: "42" },
    },
    {
      event: "review-round",
      repo: "other-repo",
      ref: "other-label",
      linked_issues: ["github.com/org/tracker#77"],
    },
  ];
  for (const row of relevantRows) {
    assert.equal(isRelevantRow(row, TARGET), true, JSON.stringify(row));
  }
});

void test("Branch B: cross-repo ref_shadow (#N), moved_review (run_id), retro, and globals invalidate", () => {
  // Cross-repo ref_shadow with identical PR number #42
  assert.equal(
    inv({
      event: "review-round",
      repo: "totally-different",
      ref: "github.com/x/y#42",
      run_id: "r1",
    }),
    true,
  );
  // moved_review: different repo & ref, same run_id / worker_run / selection (incl. percent-encoding)
  assert.equal(
    inv({ event: "review-round", repo: "other", ref: "#999", run_id: "run-observed-1" }),
    true,
  );
  assert.equal(
    inv({ event: "review-round", repo: "other", ref: "#999", run_id: "run%2Dobserved-1" }),
    true,
  );
  assert.equal(
    inv({ event: "dispatch-check", repo: "other", ref: "#999", worker_run: "run-observed-1" }),
    true,
  );
  assert.equal(inv({ event: "select-receipt", repo: "other", run_id: "sel-run-9" }), true);
  assert.equal(
    inv({ event: "dispatch-check", repo: "other", ref: "#999", selection: "sel-run-9" }),
    true,
  );
  // retro without ref in same repo (or aliased repo)
  assert.equal(inv({ event: "retro", repo: "my-repo" }), true);
  assert.equal(inv({ event: "retro", repo: "old-repo" }), true);
  // Global and fail-closed events (always invalidate even with disjoint repo/ref)
  for (const row of [
    { event: "identity-correction", repo: "other", ref: "#999" },
    { event: "ReviewFindingAdjudicated", repo: "other", ref: "#999" },
    { event: "scope", repo: "other", ref: "#999" },
    { event: "plan", repo: "other", ref: "#999" },
    { event: "capacity", repo: "other", ref: "#999" },
    { event: "capacity-success", repo: "other", ref: "#999" },
    { event: "instance-hold", repo: "other", ref: "#999" },
    { event: "future-unknown-event", repo: "other", ref: "#999" },
    { repo: "other", ref: "#999" },
    { event: 123, repo: "other", ref: "#999" },
    // Missing repo or missing ref on ref-bound event -> fail-closed
    { event: "review-round", ref: "#999", run_id: "r-x" },
    { event: "review-round", repo: "", ref: "#999", run_id: "r-x" },
    { event: "review-round", repo: "other", run_id: "r-x" },
    { event: "select-floor", repo: "other" },
    { event: "dispatch-check", repo: "other", run_id: "r-x" },
  ]) {
    assert.equal(inv(row), true, JSON.stringify(row));
  }
  // Active repo_transfers always fails closed (empty map/null/undefined stay normal)
  const withTransfers = createInvalidates({
    ...TARGET,
    repoTransfers: new Map([["old/repo", "new/repo"]]),
  });
  assert.equal(withTransfers({ event: "usage", tokens: 1 }), true);
  assert.equal(withTransfers({ event: "review-round", repo: "other", ref: "#999" }), true);
  const withObjTransfers = createInvalidates({
    ...TARGET,
    repoTransfers: { "old/repo": "new/repo" },
  });
  assert.equal(withObjTransfers({ event: "board-nudge" }), true);
  const withEmptyTransfers = createInvalidates({ ...TARGET, repoTransfers: new Map() });
  assert.equal(withEmptyTransfers({ event: "usage", tokens: 1 }), false);
  assert.equal(withEmptyTransfers({ event: "review-round", repo: "other", ref: "#999" }), false);
});

void test("unaffectedTail: identical revision, monotonic irrelevant append, and relevant append", () => {
  withDir((dir) => {
    const active = join(dir, "ledger.jsonl");
    writeFileSync(active, '{"event":"review-round","repo":"my-repo","ref":"#42"}\r\n');
    const rev0 = captureLedgerRevision(active);
    assert.equal(unaffectedTail(rev0, rev0, active, inv), true);

    // Append irrelevant usage, gate, and other-repo review-round + blank line
    appendFileSync(
      active,
      [
        '{"event":"usage","tokens":42}',
        "",
        '{"event":"gate","gate":"land-check","result":"pass"}',
        '{"event":"review-round","repo":"other","ref":"#999","run_id":"r-other"}',
        "",
      ].join("\r\n"),
    );
    const rev1 = captureLedgerRevision(active);
    assert.equal(unaffectedTail(rev0, rev1, active, inv), true);

    // Append relevant row for same PR -> false
    appendFileSync(active, '{"event":"review-cap","repo":"my-repo","ref":"#42"}\r\n');
    const rev2 = captureLedgerRevision(active);
    assert.equal(unaffectedTail(rev1, rev2, active, inv), false);
  });
});

void test("unaffectedTail: fresh creation from null active file", () => {
  withDir((dir) => {
    const active = join(dir, "ledger.jsonl");
    const rev0: LedgerRevision = [[active, null]];

    writeFileSync(active, '{"event":"usage","tokens":1}\n');
    const rev1: LedgerRevision = [[active, segmentStamp(active)]];
    assert.equal(unaffectedTail(rev0, rev1, active, inv), true);

    const active2 = join(dir, "ledger2.jsonl");
    const rev2Before: LedgerRevision = [[active2, null]];
    writeFileSync(active2, '{"event":"identity-correction","repo":"x"}\n');
    const rev2After: LedgerRevision = [[active2, segmentStamp(active2)]];
    assert.equal(unaffectedTail(rev2Before, rev2After, active2, inv), false);
  });
});

void test("unaffectedTail: physical fail-closed on rotation, reorder, inode swap, truncation, mtime-only", () => {
  withDir((dir) => {
    const archive1 = join(dir, "ledger.jsonl.archive-0000000000000001");
    const active = join(dir, "ledger.jsonl");
    writeFileSync(archive1, '{"event":"usage"}\n');
    writeFileSync(active, '{"event":"usage","n":1}\n');
    const rev0 = captureLedgerRevision(active);

    const [revArch, revAct] = rev0;
    assert.ok(revArch !== undefined && revAct !== undefined);

    // Zero delta with changed mtime/ctime -> false
    const st = statSync(active, { bigint: true });
    const fakeStamp: SegmentStamp = [st.dev, st.ino, st.size, st.mtimeNs + 1n, st.ctimeNs];
    const revMtimeOnly: LedgerRevision = [revArch, [active, fakeStamp]];
    assert.equal(unaffectedTail(rev0, revMtimeOnly, active, inv), false);

    // Historical archive stamp changed -> false
    const stArch = statSync(archive1, { bigint: true });
    const fakeArch: SegmentStamp = [
      stArch.dev,
      stArch.ino,
      stArch.size + 1n,
      stArch.mtimeNs,
      stArch.ctimeNs,
    ];
    assert.equal(unaffectedTail(rev0, [[archive1, fakeArch], revAct], active, inv), false);

    // Segment reorder -> false
    assert.equal(unaffectedTail(rev0, [revAct, revArch], active, inv), false);

    // Rotation (new archive segment added -> length differs) -> false
    const archive2 = join(dir, "ledger.jsonl.archive-0000000000000002");
    renameSync(active, archive2);
    writeFileSync(active, '{"event":"usage","n":2}\n');
    const revRotated = captureLedgerRevision(active);
    assert.equal(unaffectedTail(rev0, revRotated, active, inv), false);

    // Inode swap (same path, larger size, different inode) -> false
    const beforeSwap = captureLedgerRevision(active);
    const tmp = join(dir, "replacement.jsonl");
    writeFileSync(tmp, '{"event":"usage","n":2}\n{"event":"usage","n":3}\n');
    renameSync(tmp, active);
    const afterSwap = captureLedgerRevision(active);
    assert.equal(unaffectedTail(beforeSwap, afterSwap, active, inv), false);

    // Truncation -> false
    const beforeTrunc = captureLedgerRevision(active);
    truncateSync(active, 5);
    const afterTrunc = captureLedgerRevision(active);
    assert.equal(unaffectedTail(beforeTrunc, afterTrunc, active, inv), false);
  });
});

void test("unaffectedTail: burst > 256 KiB fails closed; exact 256 KiB passes", () => {
  withDir((dir) => {
    const active = join(dir, "ledger.jsonl");
    writeFileSync(active, '{"event":"usage"}\n');
    const rev0 = captureLedgerRevision(active);

    // Construct an exact DEFAULT_TAIL_MAX_BYTES valid JSONL payload
    const prefix = '{"event":"usage","p":"';
    const suffix = '"}\n';
    const padLen = DEFAULT_TAIL_MAX_BYTES - prefix.length - suffix.length;
    appendFileSync(active, prefix + "a".repeat(padLen) + suffix);
    const revExact = captureLedgerRevision(active);
    assert.equal(unaffectedTail(rev0, revExact, active, inv), true);

    // Exceed maxBytes by 1 line (> 256 KiB total from rev0) -> false
    appendFileSync(active, '{"event":"usage"}\n');
    const revOver = captureLedgerRevision(active);
    assert.equal(unaffectedTail(rev0, revOver, active, inv), false);

    // Custom small maxBytes -> false
    assert.equal(unaffectedTail(revExact, revOver, active, inv, { maxBytes: 4 }), false);
  });
});

void test("a ledger delta needs a terminating newline even when empty", () => {
  assert.equal(parseDeltaRows(Buffer.alloc(0)), null);
  assert.equal(parseDeltaRows(Buffer.from("\r")), null);
  assert.deepEqual(parseDeltaRows(Buffer.from("\r\n")), []);
});

void test("unaffectedTail: strict boundary, CR, UTF-8, malformed JSON, non-object, duplicate keys", () => {
  const cases: { name: string; initial: Buffer; append: Buffer }[] = [
    {
      name: "byte before offset is not LF",
      initial: Buffer.from('{"event":"usage"}'),
      append: Buffer.from('\n{"event":"usage"}\n'),
    },
    {
      name: "missing trailing LF",
      initial: Buffer.from('{"event":"usage"}\n'),
      append: Buffer.from('{"event":"usage"}'),
    },
    {
      name: "bare carriage return inside JSON whitespace",
      initial: Buffer.from('{"event":"usage"}\r\n'),
      append: Buffer.from('{"event":\r"usage"}\r\n'),
    },
    {
      name: "BOM before a CRLF line",
      initial: Buffer.from(""),
      append: Buffer.from('\ufeff{"event":"usage"}\r\n'),
    },
    {
      name: "4301-digit integer",
      initial: Buffer.from('{"event":"usage"}\r\n'),
      append: Buffer.from(`{"event":"usage","n":${"9".repeat(4301)}}\r\n`),
    },
    {
      name: "escaped NUL",
      initial: Buffer.from('{"event":"usage"}\r\n'),
      append: Buffer.from('{"event":"usage","s":"a\\u0000b"}\r\n'),
    },
    {
      name: "invalid UTF-8 bytes",
      initial: Buffer.from('{"event":"usage"}\n'),
      append: Buffer.concat([
        Buffer.from('{"event":"usage","x":"'),
        Buffer.from([0xff, 0xfe]),
        Buffer.from('"}\n'),
      ]),
    },
    {
      name: "malformed JSON",
      initial: Buffer.from('{"event":"usage"}\n'),
      append: Buffer.from('{"event":"usage"\n'),
    },
    {
      name: "JSON array non-object",
      initial: Buffer.from('{"event":"usage"}\n'),
      append: Buffer.from("[1,2,3]\n"),
    },
    {
      name: "JSON number non-object",
      initial: Buffer.from('{"event":"usage"}\n'),
      append: Buffer.from("123\n"),
    },
    {
      name: "JSON null non-object",
      initial: Buffer.from('{"event":"usage"}\n'),
      append: Buffer.from("null\n"),
    },
    {
      name: "duplicate keys smuggling event",
      initial: Buffer.from('{"event":"usage"}\n'),
      append: Buffer.from(
        '{"event":"review-round","repo":"my-repo","ref":"#42","event":"usage"}\n',
      ),
    },
    {
      name: "unicode-escaped duplicate keys",
      initial: Buffer.from('{"event":"usage"}\n'),
      append: Buffer.from('{"event":"review-round","ev\\u0065nt":"usage"}\n'),
    },
  ];
  for (const tc of cases) {
    withDir((dir) => {
      const active = join(dir, "ledger.jsonl");
      writeFileSync(active, tc.initial);
      const rev0 = captureLedgerRevision(active);
      appendFileSync(active, tc.append);
      const rev1 = captureLedgerRevision(active);
      assert.equal(unaffectedTail(rev0, rev1, active, inv), false, tc.name);
    });
  }
});

void test("unaffectedTail: bounded read ignores extra trailing write past afterSize", () => {
  withDir((dir) => {
    const active = join(dir, "ledger.jsonl");
    writeFileSync(active, '{"event":"usage","n":0}\n');
    const rev0 = captureLedgerRevision(active);

    // Irrelevant write captured by rev1
    appendFileSync(active, '{"event":"usage","n":1}\n');
    const rev1 = captureLedgerRevision(active);

    // Subsequent concurrent write AFTER rev1 (even a partial line without trailing \n or relevant row!)
    appendFileSync(active, '{"event":"review-round","repo":"my-repo","ref":"#42"');

    // Checking [rev0, rev1) MUST succeed because bounded read stops strictly at rev1.size
    assert.equal(unaffectedTail(rev0, rev1, active, inv), true);

    // Once that trailing write finishes and rev2 is taken, checking [rev1, rev2) MUST return false
    appendFileSync(active, "}\n");
    const rev2 = captureLedgerRevision(active);
    assert.equal(unaffectedTail(rev1, rev2, active, inv), false);
  });
});

void test("unaffectedTail: non-file / missing activePath fails closed", () => {
  withDir((dir) => {
    const active = join(dir, "missing.jsonl");
    const rev0: LedgerRevision = [[active, null]];
    const rev1: LedgerRevision = [[active, [1n, 2n, 20n, 100n, 100n]]];
    assert.equal(unaffectedTail(rev0, rev1, active, inv), false);

    const sub = join(dir, "subdir");
    mkdirSync(sub);
    const st = statSync(sub, { bigint: true });
    assert.equal(
      unaffectedTail(
        [[sub, null]],
        [[sub, [st.dev, st.ino, st.size > 0n ? st.size : 10n, st.mtimeNs, st.ctimeNs]]],
        sub,
        inv,
      ),
      false,
    );
  });
});
