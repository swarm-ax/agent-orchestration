import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { recentPathAntibodies, type BriefLedger } from "./brief-ledger.ts";
import { Deferral } from "./commands/shared/result.ts";

function withTempDir(run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "ao-brief-ledger-"));
  try {
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function ledgerFor(file: string, repo = "demo"): BriefLedger {
  return { file, repo, aliases: new Map(), nowMs: Date.parse("2026-12-10T12:00:00Z") };
}

function writeRows(file: string, rows: readonly (string | Record<string, unknown>)[]): void {
  const body = rows
    .map((row) => (typeof row === "string" ? row : JSON.stringify(row) + "\n"))
    .join("");
  writeFileSync(file, body, "utf8");
}

void test("projects blocking findings and skips invalid rows", () => {
  withTempDir((dir) => {
    const file = join(dir, "ledger.jsonl");
    writeRows(file, [
      '{"event":"review-round" broken\n',
      {
        event: "select",
        repo: "demo",
        ts: "2026-12-01T12:00:00Z",
        paths: ["src/a.py"],
        finding_classes: { security: 1 },
      },
      {
        event: "review-round",
        repo: "other-repo",
        ts: "2026-12-01T12:00:00Z",
        paths: ["src/a.py"],
        finding_classes: { security: 2 },
      },
      {
        event: "review-round",
        repo: "demo",
        ts: "2026-12-01T12:00:00Z",
        paths: ["src/a.py"],
        finding_classes: { "follow-up": 1, "accepted-risk": 2 },
      },
      {
        event: "review-round",
        repo: "demo",
        ts: "bad-ts",
        paths: ["src/a.py"],
        finding_classes: { security: 1 },
      },
      {
        event: "review-round",
        repo: "demo",
        ts: "2026-12-01T12:00:00Z",
        paths: ["/abs/path.py", "../escape.py", "C:drive.py"],
        finding_classes: { security: 1 },
      },
      {
        event: "review-round",
        repo: "demo",
        ref: "PR-42",
        ts: "2026-12-02T00:00:00Z",
        paths: ["./src//a.py", "../bad.py", "/etc/passwd"],
        finding_classes: { security: 2, "follow-up": 5, hang: 1 },
      },
    ]);
    const expectedTs = Date.parse("2026-12-02T00:00:00Z");
    assert.deepEqual(recentPathAntibodies(ledgerFor(file)), [
      {
        path: "src/a.py",
        invariant: "Avoid security regression (from PR-42)",
        weight: 2,
        recordedAtMs: expectedTs,
      },
      {
        path: "src/a.py",
        invariant: "Avoid hang regression (from PR-42)",
        weight: 1,
        recordedAtMs: expectedTs,
      },
    ]);
  });
});

void test("remains active under AO_NO_DAEMON and AO_ENGINE env flags", () => {
  withTempDir((dir) => {
    const file = join(dir, "ledger.jsonl");
    writeRows(file, [
      {
        event: "review-round",
        repo: "demo",
        ref: "PR-1",
        ts: "2026-12-01T00:00:00Z",
        paths: ["src/a.py"],
        finding_classes: { "regression-vs-base": 1 },
      },
    ]);
    for (const [key, value] of [
      ["AO_NO_DAEMON", "1"],
      ["AO_ENGINE", "python"],
    ] as const) {
      const prev = process.env[key];
      process.env[key] = value;
      try {
        const found = recentPathAntibodies(ledgerFor(file));
        assert.equal(found.length, 1);
        assert.equal(found[0]?.path, "src/a.py");
        assert.equal(found[0].invariant, "Avoid regression-vs-base regression (from PR-1)");
      } finally {
        if (prev === undefined) delete process.env[key];
        else process.env[key] = prev;
      }
    }
  });
});

void test("missing ledger returns empty array", () => {
  withTempDir((dir) => {
    const missing = join(dir, "does-not-exist.jsonl");
    assert.deepEqual(recentPathAntibodies(ledgerFor(missing)), []);
  });
});

void test("respects limit and returns the most recent antibodies", () => {
  withTempDir((dir) => {
    const file = join(dir, "ledger.jsonl");
    writeRows(
      file,
      [1, 2, 3, 4].map((idx) => ({
        event: "review-round",
        repo: "demo",
        ref: `PR-${idx}`,
        ts: `2026-12-0${idx}T00:00:00Z`,
        paths: [`src/f${idx}.py`],
        finding_classes: { "data-loss": 1 },
      })),
    );
    const got = recentPathAntibodies(ledgerFor(file), 3);
    assert.deepEqual(
      got.map((item) => item.path),
      ["src/f2.py", "src/f3.py", "src/f4.py"],
    );
  });
});

void test("skips overflowing finding counts and defers on invalid UTF-8 bytes", () => {
  withTempDir((dir) => {
    const overflow = "1" + "0".repeat(400);
    const good =
      `{"event":"review-round","repo":"demo","ref":"PR-9","ts":"2026-12-09T00:00:00Z",` +
      `"paths":["src/app.py"],"finding_classes":{"security":${overflow},"hang":2}}\n`;
    const validFile = join(dir, "valid-overflow.jsonl");
    writeFileSync(validFile, good, "utf8");
    assert.deepEqual(recentPathAntibodies(ledgerFor(validFile)), [
      {
        path: "src/app.py",
        invariant: "Avoid hang regression (from PR-9)",
        weight: 2,
        recordedAtMs: Date.parse("2026-12-09T00:00:00Z"),
      },
    ]);

    const badUtf8File = join(dir, "bad-utf8.jsonl");
    writeFileSync(
      badUtf8File,
      Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("invalid\n" + good, "utf8")]),
    );
    assert.throws(
      () => recentPathAntibodies(ledgerFor(badUtf8File)),
      (err: unknown) =>
        err instanceof Deferral && err.message === "active brief ledger needs Python",
    );
  });
});
