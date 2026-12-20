import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { test } from "node:test";

import {
  distillOutput,
  evaluateReviewCascade,
  type PathAntibody,
  type ReviewCascadeInput,
  selectPathAntibodies,
} from "./entry.ts";

void test("distill caps a successful log in UTF-8 bytes and preserves the raw digest", () => {
  const stdout = "\u001b[32mready\u001b[0m\r\n" + "🚀".repeat(10_000);
  const stderr = "warning";
  const input = { stdout, stderr, command: "build", exitCode: 0, maxSuccessBytes: 9000 };
  const result = distillOutput(input);
  assert.equal(result.ok, true);
  assert.equal(result.exitCode, 0);
  assert.equal(result.truncated, true);
  assert.deepEqual(result.errorLines, []);
  assert.ok(Buffer.byteLength(result.summary) <= 1536);
  assert.ok(result.summary.startsWith("$ build\nready\n🚀"));
  assert.ok(result.summary.isWellFormed());
  assert.equal(result.rawBytes, Buffer.byteLength(stdout + stderr));
  assert.equal(
    result.digestSha256,
    createHash("sha256")
      .update(stdout + "\0" + stderr)
      .digest("hex"),
  );
  assert.equal(distillOutput({ ...input, command: "other" }).digestSha256, result.digestSha256);
  assert.notEqual(
    distillOutput({ ...input, stdout: stdout + stderr, stderr: "" }).digestSha256,
    result.digestSha256,
  );
});

void test("distill gives actionable failure lines priority over command and generic logs", () => {
  const input = {
    stdout: "progress\n".repeat(5000) + "FAIL test scenario\n",
    stderr:
      "x".repeat(12_000) +
      " TypeError: invalid argument\r\n" +
      "\u001b[31mAssertion failed 🚨\u001b[0m\n" +
      "Traceback: root cause\nException: closed stream\r",
    command: "test",
    exitCode: 1,
    maxFailureBytes: 12_000,
  };
  const result = distillOutput(input);
  assert.equal(result.ok, false);
  assert.equal(result.exitCode, 1);
  assert.equal(result.truncated, true);
  assert.ok(Buffer.byteLength(result.summary) <= 4096);
  assert.ok(result.summary.isWellFormed());
  assert.ok(result.summary.includes("Assertion failed 🚨\nTraceback: root cause"));
  assert.ok(result.summary.indexOf("FAIL test scenario") < result.summary.indexOf("progress"));
  assert.deepEqual(result.errorLines.slice(1), [
    "Assertion failed 🚨",
    "Traceback: root cause",
    "Exception: closed stream",
    "FAIL test scenario",
  ]);
  assert.equal(result.errorLines[0]?.endsWith("TypeError: invalid argument"), true);
});

void test("distill honors smaller and zero budgets without splitting code points", () => {
  const input = { stdout: "🚀\uD800", stderr: "", exitCode: 0, command: "" };
  assert.equal(distillOutput({ ...input, maxSuccessBytes: 3 }).summary, "");
  assert.equal(distillOutput({ ...input, maxSuccessBytes: 6 }).summary, "🚀");
  assert.equal(distillOutput({ ...input, maxSuccessBytes: 7 }).summary, "🚀�");
  assert.equal(distillOutput({ ...input, maxSuccessBytes: 7 }).truncated, false);
  assert.equal(distillOutput({ ...input, maxSuccessBytes: 0 }).truncated, true);
  assert.equal(
    distillOutput({ ...input, stderr: "error: disk", exitCode: 1, maxFailureBytes: 5 }).summary,
    "error",
  );
});

const cascadeInput = {
  catcherFamily: "reviewer",
  authorFamily: "author",
  frontierAvailable: true,
} as const;

const cascadeCases = [
  ["low", "clean", "approve", true],
  ["low", "findings", "fix-before-frontier", false],
  ["low", "unavailable", "escalate-frontier", false],
  ["medium", "clean", "escalate-frontier", false],
  ["medium", "findings", "fix-before-frontier", false],
  ["medium", "unavailable", "escalate-frontier", false],
  ["high", "clean", "escalate-frontier", false],
  ["high", "findings", "fix-before-frontier", false],
  ["high", "unavailable", "escalate-frontier", false],
] as const;

void test("cascade evaluates the risk and verdict decision table", () => {
  for (const [risk, catcherVerdict, action, canApproveLanding] of cascadeCases) {
    assert.deepEqual(evaluateReviewCascade({ ...cascadeInput, risk, catcherVerdict }), {
      action,
      canApproveLanding,
    });
  }
});

void test("cascade requires distinct known families and stays closed with no frontier", () => {
  const input: ReviewCascadeInput = {
    ...cascadeInput,
    risk: "low",
    catcherVerdict: "clean",
    frontierAvailable: false,
  };
  for (const risk of ["low", "medium", "high"] as const) {
    assert.equal(
      evaluateReviewCascade({ ...input, risk, catcherFamily: " author " }).canApproveLanding,
      false,
    );
  }
  assert.deepEqual(evaluateReviewCascade({ ...input, catcherFamily: "" }), {
    action: "await-frontier",
    canApproveLanding: false,
  });
  for (const risk of ["medium", "high"] as const) {
    assert.deepEqual(evaluateReviewCascade({ ...input, risk }), {
      action: "escalate-frontier",
      canApproveLanding: false,
    });
  }
});

void test("cascade treats mixed-case names as the same family", () => {
  for (const [catcherFamily, authorFamily] of [
    ["OpenAI", " openai "],
    ["claude", "Claude"],
  ] as const) {
    assert.deepEqual(
      evaluateReviewCascade({
        ...cascadeInput,
        risk: "low",
        catcherVerdict: "clean",
        catcherFamily,
        authorFamily,
      }),
      { action: "escalate-frontier", canApproveLanding: false },
    );
  }
});

const antibody = (path: string, invariant: string, weight: number, recordedAtMs = 100) => ({
  path,
  invariant,
  weight,
  recordedAtMs,
});

void test("antibodies rank decayed weights across exact matches and directory prefixes", () => {
  const records = [
    antibody("./src//core/", "old", 16, 30),
    antibody("src/core/a.ts", "exact", 5),
    antibody("src", "prefix", 3),
    antibody("src/core", "fourth", 1),
    antibody("Src", "wrong case", 100),
    antibody("src/co", "partial segment", 100),
    antibody("src/core/a.ts.extra", "different file", 100),
  ];
  assert.equal(
    selectPathAntibodies(records, ["./src/core//a.ts"], 100, { halfLifeMs: 20 }),
    "exact | prefix | old",
  );
  assert.equal(selectPathAntibodies(records, ["src/core/a.ts"], 100), "old | exact | prefix");
});

void test("antibodies ignore traversal and absolute paths on both sides", () => {
  const records = [
    antibody("src", "valid", 1),
    antibody("src/../src", "unsafe", 10),
    antibody("/src", "absolute", 10),
    antibody("src\\child", "non-POSIX", 10),
  ];
  assert.equal(selectPathAntibodies(records, ["src/../src/file", "/src/file"], 100), "");
  assert.equal(selectPathAntibodies(records, ["src/file"], 100), "valid");
});

void test("antibodies sanitize and fit three Unicode invariants in a conservative token budget", () => {
  const records: PathAntibody[] = [
    antibody("src", "\u001b[32mfirst\u001b[0m\r\n\uD800🚀" + "🚀".repeat(500), 3),
    antibody("src", "second\u2028🚀" + "字".repeat(500), 2),
    antibody("src", "third\u0000🚀" + "🚀".repeat(500), 1),
    antibody("src", "fourth", 0.5),
  ];
  const result = selectPathAntibodies(records, ["src/file"], 100);
  assert.ok(result.isWellFormed());
  assert.ok(Buffer.byteLength(result) <= 120);
  const entries = result.split(" | ");
  assert.equal(entries.length, 3);
  assert.equal(entries[0]?.startsWith("first �🚀"), true);
  assert.equal(entries[1]?.startsWith("second 🚀"), true);
  assert.equal(entries[2]?.startsWith("third 🚀"), true);
});
