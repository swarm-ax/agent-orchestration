import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { formatAlertLines, readAlerts } from "./board-alerts.ts";
import { knownAnswer } from "./board-decisions.ts";
import { runBoard } from "./entry.ts";
import { appendSignal, signal } from "./friction-signal.ts";
import { DAY_MICROS, stampMicros } from "./issue-flow-summary.ts";

type Row = Parameters<typeof knownAnswer>[0];
type Plan = Parameters<typeof readAlerts>[1][number];

function makeRow(overrides: Partial<Row>): Row {
  return {
    id: "p1",
    item: "Item",
    state: "running",
    ref: "#12",
    decision: "ship it?",
    after: [],
    updated: "",
    needs: false,
    problem: "",
    group: "active",
    readiness: "ready",
    blockers: [],
    threads: ["t-1"],
    decisions: "",
    asked: "",
    rejected: "",
    decisionsCol: true,
    askedCol: false,
    harnesses: { "t-1": "codex" },
    ...overrides,
  };
}

function makePlan(rows: Row[]): Plan {
  return {
    slug: "p",
    span: true,
    closed: false,
    rows,
    owner: "owner-1",
    repo: null,
    hasRepo: false,
    reportsTo: null,
    holds: [],
    held: new Set(),
    paused: false,
    mtime: 0,
  };
}

void test("knownAnswer hashes non-flat decision entries without deferring", () => {
  const decision = {
    at: "2026-03-04T00:00:00Z",
    text: "yes",
    question: "ship it?",
    "10": "ten",
    "2": "two",
    "0": "zero",
    meta: { nested: [1, true, null] },
  };
  const row = makeRow({
    needs: true,
    group: "needs-owner",
    decisions: JSON.stringify([decision]),
  });
  const result = knownAnswer(row, []);
  assert.equal(result.answer?.text, "yes");
  assert.equal(result.answer.key.length, 64);
  assert.equal(
    Array.from(result.answer.key).every((ch) => "0123456789abcdef".includes(ch)),
    true,
  );
});

void test("stampMicros parses hour 24:00:00 as next day, rejects 24:01:00, and defers odd ISO forms", () => {
  const midnight = stampMicros("2026-03-05T00:00:00Z");
  const start = stampMicros("2026-03-04T00:00:00+00:00");
  assert.notEqual(start, undefined);
  assert.equal(stampMicros("2026-03-04T24:00:00Z"), midnight);
  assert.equal(stampMicros("2026-03-04T24:00:00.000Z"), midnight);
  assert.equal(stampMicros("2026-03-04T24:00:00+00:00"), (start ?? 0) + DAY_MICROS);
  assert.equal(stampMicros("2026-03-04T24:01:00Z"), undefined);
  for (const odd of [
    "2026-03-04T24:00:00+00",
    "2026-03-04T24:00:00+00:00:00",
    "2026-03-04T24:00:00.Z",
  ]) {
    assert.throws(() => stampMicros(odd), {
      message: "timestamp outside the supported ISO form",
    });
  }
});

void test("publish --mine --ack-version leaves owner state untouched when publishing defers", () => {
  const box = mkdtempSync(join(tmpdir(), "publish-ack-defer-"));
  try {
    const pdir = join(box, "plans");
    const cfg = join(box, ".config", "agent-orchestration");
    mkdirSync(pdir);
    mkdirSync(cfg, { recursive: true });
    const assets = join(cfg, "assets.yaml");
    writeFileSync(assets, "version: 1\n");
    const skillPath = new URL("../../../../skills/agent-orchestration/SKILL.md", import.meta.url);
    const version = readFileSync(skillPath, "utf8")
      .split("\n")
      .map((line) => line.trim())
      .find((line) => line.startsWith("version:"))
      ?.slice("version:".length)
      .trim()
      .replaceAll('"', "");
    assert.ok(version !== undefined && version !== "");
    const now = "2026-03-04T05:06:07+00:00";
    const dec = JSON.stringify([{ at: "2026-03-04T00:00:00Z", text: "yes", question: "other?" }]);
    const pf = join(pdir, "p.md");
    writeFileSync(
      pf,
      [
        "# Plan",
        "",
        "Owner thread: owner-1",
        "",
        "## Current state",
        "",
        "| ID | Item | State | PR / issue | Needs owner | Decisions |",
        "|---|---|---|---|---|---|",
        "| p1 | Item p1 | pending | #12 | yes: ship? |  |",
        `| p2 | Item p2 | running | #13 | no | ${dec} |`,
        "",
      ].join("\n"),
    );
    const t = new Date(Date.parse(now) - 36e5);
    utimesSync(pf, t, t);
    const out = join(box, "out.json");
    const result = runBoard(
      [
        "--mine",
        "owner-1",
        "--ack-version",
        version,
        "--plans-dir",
        pdir,
        "--now",
        now,
        "--publish",
        out,
      ],
      {
        cwd: box,
        assetsPath: assets,
        home: box,
        env: {
          PATH: process.env.PATH ?? "",
          HOME: box,
          XDG_CONFIG_HOME: join(box, ".config"),
          LANG: "C.UTF-8",
        },
      },
    );
    assert.equal(result.status, "defer");
    assert.equal(result.reason, "board JSON decision history needs Python");
    assert.equal(existsSync(out), false);
    assert.deepEqual(readdirSync(pdir).sort(), ["p.md"]);
  } finally {
    rmSync(box, { recursive: true, force: true });
  }
});

void test("appendSignal writes a JSONL row and rethrows Deferral on non-plain target", () => {
  const box = mkdtempSync(join(tmpdir(), "friction-signal-"));
  try {
    const ledger = join(box, "ledger.jsonl");
    const row = signal(
      "review-round",
      ["rejection", "review-round", "dirty-range"],
      "2026-03-04T00:00:00Z",
      {
        component: "orch",
        repo: "owner/repo",
        ref: "#12",
        runId: "run-1",
      },
    );
    assert.equal(appendSignal(ledger, row, { durable: false }), undefined);
    const saved = JSON.parse(readFileSync(ledger, "utf8").trim()) as Record<string, string>;
    assert.equal(saved.event, "friction");
    assert.equal(saved.signature, "rejection:review-round:dirty-range");
    assert.equal(saved.run_id, "run-1");

    const dirAsFile = join(box, "dir-ledger");
    mkdirSync(dirAsFile);
    assert.throws(() => appendSignal(dirAsFile, row, { durable: false }), {
      message: "ledger path is not a plain file",
    });
  } finally {
    rmSync(box, { recursive: true, force: true });
  }
});

void test("readAlerts filters active items, normalizes Z, and reports corrupt state", () => {
  const box = mkdtempSync(join(tmpdir(), "board-alerts-"));
  try {
    const plan = makePlan([makeRow({})]);
    writeFileSync(
      join(box, ".conversations.tick.json"),
      JSON.stringify({
        observed_at: "2026-03-04T04:06:07Z",
        alerts: [
          { plan: "p", item: "p1", thread: "t-1", harness: "codex", classification: "stalled" },
          { plan: "p", item: "p1", thread: "t-1", harness: "claude", classification: "stalled" },
        ],
      }),
    );
    const ok = readAlerts(box, [plan], undefined);
    assert.equal(ok.note, undefined);
    assert.equal(ok.alerts.length, 1);
    assert.equal(ok.alerts[0]?.observed_at, "2026-03-04T04:06:07+00:00");
    assert.deepEqual(
      formatAlertLines(ok.alerts, Date.parse("2026-03-04T05:06:07Z") / 1000, false),
      ["conversation: p/p1 | stalled | observed 60m ago | recipient owner-1"],
    );
    assert.deepEqual(formatAlertLines(ok.alerts, Date.parse("2026-03-04T05:06:07Z") / 1000, true), [
      "conversation: p/p1 | stalled | observed 60m ago | recipient owner-1",
      "  Worker ID: t-1",
    ]);

    writeFileSync(
      join(box, ".conversations.tick.json"),
      JSON.stringify({
        observed_at: "2026-03-04T04:06:07Z",
        alerts: [{ plan: "p", item: "p1", thread: "t-1", classification: "bogus" }],
      }),
    );
    const bad = readAlerts(box, [plan], undefined);
    assert.deepEqual(bad, {
      alerts: [],
      note: "conversation state unreadable; restore it and rerun tick --snapshot",
    });
  } finally {
    rmSync(box, { recursive: true, force: true });
  }
});
