import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { runLogMutation } from "./log.ts";

void test("revert stores the same redacted note as friction", (t) => {
  const home = mkdtempSync(join(tmpdir(), "revert-redaction-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const ledger = join(home, "ledger.jsonl");
  const env = {
    cwd: home,
    assetsPath: join(home, "assets.yaml"),
    env: { HOME: home, AO_HOST_ID: "fixture", PATH: "/usr/bin:/bin" },
    skillVersion: "unknown",
  };
  const note = 'Use /fake-account/file API_KEY=fake-value prompt="fake prompt"';
  for (const event of ["friction", "revert"]) {
    const args = [
      "--event",
      event,
      "--repo",
      "example",
      "--ref",
      "item",
      "--ledger",
      ledger,
      "--note",
      note,
      "--now",
      "2026-11-20T21:00:00Z",
    ];
    if (event === "friction") args.push("--category", "tool-economy", "--severity", "P2");
    else args.push("--pr-head", "a".repeat(40), "--revert-sha", "b".repeat(40));
    const result = runLogMutation(args, env);
    assert.equal(result.status, "handled", JSON.stringify(result));
    assert.equal(result.exitCode, 0, JSON.stringify(result));
    assert.ok(result.stdout.includes("note: --note redacted"));
  }
  const [friction, revert] = readFileSync(ledger, "utf8")
    .trim()
    .split("\n")
    .map((line): Record<string, unknown> => JSON.parse(line) as Record<string, unknown>);
  assert.ok(friction && revert);
  assert.equal(revert.note, friction.note);
  assert.ok(typeof revert.note === "string");
  for (const secret of ["fake-account", "fake-value", "fake prompt"])
    assert.equal(revert.note.includes(secret), false);
  assert.equal(revert.pr_head, "a".repeat(40));
  assert.equal(revert.revert_sha, "b".repeat(40));
});

void test("unsupported revert defers before writing a ledger", (t) => {
  const home = mkdtempSync(join(tmpdir(), "revert-defer-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const ledger = join(home, "ledger.jsonl");
  const result = runLogMutation(
    [
      "--event",
      "revert",
      "--repo",
      "example",
      "--ref",
      "item",
      "--ledger",
      ledger,
      "--note",
      "API_KEY=fake-value",
      "--pr-head",
      "invalid",
    ],
    {
      cwd: home,
      assetsPath: join(home, "assets.yaml"),
      env: { HOME: home, AO_HOST_ID: "fixture", PATH: "/usr/bin:/bin" },
      skillVersion: "unknown",
    },
  );
  assert.equal(result.status, "defer");
  assert.equal(existsSync(ledger), false);
});
