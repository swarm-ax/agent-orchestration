// Unit tests for B7a P7b cap-update conflict-confined recovery (`cap-recovery.ts`):
// conflict-block segmentation, confinement matching, case f UNEXECUTED clearing,
// and silent Defer before any write, lockfile, or output on unsupported shapes.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Defer } from "../review/report-text.ts";
import {
  clearsCapUnexecuted,
  confinedToConflicts,
  evaluateCapRecovery,
  parseConflictSegments,
} from "./cap-recovery.ts";

const B0 = "0".repeat(40);
const B1 = "1".repeat(40);
const H0 = "a".repeat(40);
const H1 = "b".repeat(40);

const mergedSample = (
  body = "line1\n<<<<<<< " + B1 + "\nmain\n=======\npr\n>>>>>>> " + H0 + "\nline3\n",
) => body;

void test("parseConflictSegments extracts fixed segments around valid merge-tree markers", () => {
  const segs = parseConflictSegments(mergedSample(), B1, H0);
  assert.deepEqual(segs, [["line1\n"], ["line3\n"]]);
});

void test("parseConflictSegments rejects files without markers or with spoofed labels", () => {
  assert.equal(parseConflictSegments("line1\nline2\n", B1, H0), undefined);
  const spoofed = "line1\n<<<<<<< other\nmain\n=======\npr\n>>>>>>> other\nline3\n";
  assert.equal(parseConflictSegments(spoofed, B1, H0), undefined);
  const unclosed = `line1\n<<<<<<< ${B1}\nmain\n=======\npr\n`;
  assert.equal(parseConflictSegments(unclosed, B1, H0), undefined);
});

void test("confinedToConflicts accepts resolutions strictly inside conflict markers", () => {
  const merged = mergedSample();
  assert.equal(confinedToConflicts(merged, "line1\nmain+pr\nline3\n", B1, H0), true);
  assert.equal(confinedToConflicts(merged, "line1\nline3\n", B1, H0), true);
  assert.equal(confinedToConflicts(merged, "line1\nmain\npr\nline3\n", B1, H0), true);
});

void test("confinedToConflicts rejects edits outside conflict markers and leftover markers", () => {
  const merged = mergedSample();
  assert.equal(confinedToConflicts(merged, "line1-edited\nmain\nline3\n", B1, H0), false);
  assert.equal(confinedToConflicts(merged, "line1\nmain\nline3-edited\n", B1, H0), false);
  assert.equal(confinedToConflicts(merged, "line1\nmain\nline3\nextra\n", B1, H0), false);
  assert.equal(confinedToConflicts(merged, merged, B1, H0), false);
});

void test("confinedToConflicts handles multiple conflicts in one file accurately", () => {
  const merged = [
    "top",
    `<<<<<<< ${B1}`,
    "m1",
    "=======",
    "p1",
    `>>>>>>> ${H0}`,
    "middle-a",
    "middle-b",
    `<<<<<<< ${B1}`,
    "m2",
    "=======",
    "p2",
    `>>>>>>> ${H0}`,
    "bottom",
    "",
  ].join("\n");
  assert.equal(
    confinedToConflicts(merged, "top\nr1\nmiddle-a\nmiddle-b\nr2\nbottom\n", B1, H0),
    true,
  );
  assert.equal(
    confinedToConflicts(merged, "top\nr1\nmiddle-a\nmiddle-HACK\nr2\nbottom\n", B1, H0),
    false,
  );
});

void test("clearsCapUnexecuted requires clean full cross-family review on exact range", () => {
  const expected = { base: B1, head: H1, implementerFamily: "openai", reviewerFamily: "google" };
  const valid = {
    base: B1,
    head: H1,
    result: "clean",
    dirty: false,
  };
  assert.equal(clearsCapUnexecuted(valid, expected), true);
  // Same-family cannot clear UNEXECUTED
  assert.equal(clearsCapUnexecuted(valid, { ...expected, reviewerFamily: "openai" }), false);
  // Unknown family cannot clear UNEXECUTED
  assert.equal(clearsCapUnexecuted(valid, { ...expected, reviewerFamily: undefined }), false);
  assert.equal(clearsCapUnexecuted(valid, { ...expected, implementerFamily: undefined }), false);
  // Restricted / delta / dirty / non-clean / still-unexecuted / wrong range cannot clear
  assert.equal(clearsCapUnexecuted({ ...valid, scope: "range-diff" }, expected), false);
  assert.equal(clearsCapUnexecuted({ ...valid, delta_from: H0 }, expected), false);
  assert.equal(clearsCapUnexecuted({ ...valid, dirty: true }, expected), false);
  assert.equal(clearsCapUnexecuted({ ...valid, result: "findings" }, expected), false);
  assert.equal(clearsCapUnexecuted({ ...valid, unexecuted: ["tests"] }, expected), false);
  assert.equal(clearsCapUnexecuted({ ...valid, base: B1.slice(0, 12) }, expected), false);
});

void test("evaluateCapRecovery defers silently on unsupported shapes before touching git", () => {
  let called = 0;
  const git = () => {
    called++;
    return { code: 0, stdoutBytes: new Uint8Array(), stdout: "", stderr: "", text: "" };
  };
  const baseInput = {
    a: {},
    root: "/tmp/repo",
    repo: "org/repo",
    ref: "PR-1",
    final: { base: B0, head: H0, cap_decision: "land" },
    base: B1,
    head: H1,
  };
  assert.throws(
    () =>
      evaluateCapRecovery(git, {
        ...baseInput,
        final: { ...baseInput.final, unexecuted: "not-a-list" },
      }),
    Defer,
  );
  assert.throws(() => evaluateCapRecovery(git, { ...baseInput, ref: "PR-\u00e9" }), Defer);
  assert.equal(called, 0);
  const result = evaluateCapRecovery(git, {
    ...baseInput,
    final: { ...baseInput.final, unexecuted: ["café"] },
  });
  assert.equal(result.kind, "hold");
  assert.ok(result.action?.includes("missing range objects") === true);
  assert.notEqual(called, 0);
});

void test("F1 & F7: CRLF conflict markers preserve exact EOLs and unavail shell-quotes root", () => {
  const crlfMerged = `l1\r\n<<<<<<< ${B1}\r\nmain\r\n=======\r\npr\r\n>>>>>>> ${H0}\r\nl3\r\n`;
  assert.equal(confinedToConflicts(crlfMerged, "l1\r\nboth\r\nl3\r\n", B1, H0), true);
  assert.equal(confinedToConflicts(crlfMerged, "l1\nboth\nl3\n", B1, H0), false);
  const lfMerged = `l1\n<<<<<<< ${B1}\nmain\n=======\npr\n>>>>>>> ${H0}\nk\n`;
  assert.equal(confinedToConflicts(lfMerged, "l1\nboth\nk\r\n", B1, H0), false);
  assert.equal(confinedToConflicts(lfMerged, "l1\nboth\nk\r", B1, H0), false);

  const missingGit = () => ({
    code: 128,
    stdoutBytes: new Uint8Array(),
    stdout: "",
    stderr: "bad object",
    text: "bad object",
  });
  const res = evaluateCapRecovery(missingGit, {
    a: {},
    root: "/tmp/my repo with spaces",
    repo: "org/repo",
    ref: "PR-7",
    final: { base: B0, head: H0, cap_decision: "land" },
    base: B1,
    head: H1,
  });
  assert.equal(res.kind, "hold");
  assert.ok((res.action ?? "").includes("git -C '/tmp/my repo with spaces' fetch --all"));
});
