import assert from "node:assert/strict";
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { auditLines } from "../ledger/audit.ts";
import { runDeferredRetroCheck } from "../retro/deferred.ts";
import { runLiveProbeCommand } from "./entry-probe-live.ts";
import type { QuotaSampleRow } from "./probe-sample-helpers.ts";
import { appendQuotaSamples } from "./probe-sample-sink.ts";

function box(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "quota-contract-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return {
    home,
    ledger: join(home, "ledger.jsonl"),
    env: { HOME: home, AO_HOST_ID: "fixture", PATH: "/usr/bin:/bin" },
  };
}
const reading = (used_percent: number, resets_at = "2026-11-21T00:00:00Z"): QuotaSampleRow => ({
  provider: "codex",
  window: "5h",
  used_percent,
  resets_at,
});
const stamp = (minute: number) => `2026-11-20T21:${String(minute).padStart(2, "0")}:00Z`;
const rows = (path: string) =>
  readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .map((line): Record<string, unknown> => JSON.parse(line) as Record<string, unknown>);

void test("throttle compares the last written reading, reset, and expiry", (t) => {
  const b = box(t);
  const put = (minute: number, value: number, reset?: string) =>
    appendQuotaSamples(b.ledger, [reading(value, reset)], stamp(minute), 15, b.env);
  put(0, 20.1);
  put(1, 21.9);
  put(2, 22.1);
  put(3, 22.1, "2026-11-21T01:00:00Z");
  put(18, 22.1, "2026-11-21T01:00:00Z");
  assert.deepEqual(
    rows(b.ledger).map((r) => r.used_percent),
    [20.1, 22.1, 22.1, 22.1],
  );
});

void test("informational samples have their own throttle", (t) => {
  const b = box(t);
  for (const [minute, value] of [
    [0, 30],
    [1, 32],
  ] as const) {
    const base = reading(value);
    appendQuotaSamples(
      b.ledger,
      [base, { ...base, used_percent: value + 1, informational: true }],
      stamp(minute),
      15,
      b.env,
    );
  }
  assert.deepEqual(
    rows(b.ledger).map((r) => [r.used_percent, r.informational ?? false]),
    [
      [30, false],
      [31, true],
      [32, false],
      [33, true],
    ],
  );
});

void test("reset jitter at 60 seconds is throttled and larger jitter is written", (t) => {
  const b = box(t);
  for (const [minute, reset] of [
    [0, "2026-11-21T00:00:00Z"],
    [1, "2026-11-21T00:00:00.003Z"],
    [2, "2026-11-21T00:01:00Z"],
    [3, "2026-11-21T00:01:00.001Z"],
  ] as const)
    appendQuotaSamples(b.ledger, [reading(20, reset)], stamp(minute), 15, b.env);
  assert.equal(rows(b.ledger).length, 2);
});

void test("throttle scans only the bounded active ledger tail", (t) => {
  const b = box(t);
  appendQuotaSamples(b.ledger, [reading(20)], stamp(0), 15, b.env);
  appendFileSync(
    b.ledger,
    JSON.stringify({ event: "usage", padding: "x".repeat(256 * 1024) }) + "\n",
  );
  appendQuotaSamples(b.ledger, [reading(20)], stamp(1), 15, b.env);
  appendQuotaSamples(b.ledger, [reading(20)], stamp(2), 15, b.env);
  assert.equal(rows(b.ledger).filter((r) => r.event === "quota-sample").length, 2);
});

void test("custom interval reaches the real sink and an unsaved probe creates no ledger", (t) => {
  const b = box(t);
  const assets = join(b.home, "assets.yaml");
  const probe = (minute: number) =>
    runLiveProbeCommand(["--assets", assets, "--now", stamp(minute), "--provider", "codex"], {
      env: b.env,
      home: b.home,
      hasAgy: () => false,
      samplers: { codex: () => ({ ok: true, result: reading(20) }) },
    });
  assert.equal(probe(0).status, "handled");
  assert.equal(existsSync(assets), false);
  assert.equal(existsSync(b.ledger), false);
  writeFileSync(
    assets,
    "preferences: {ledger: {quota_sample_min_minutes: 1}}\nproviders:\n  - id: codex\n    probe: {kind: codex}\n",
  );
  assert.equal(probe(0).status, "handled");
  assert.equal(probe(1).status, "handled");
  assert.equal(rows(b.ledger).length, 2);
});

void test("samples do not create audit gaps or alter daily counts or retro output", (t) => {
  const b = box(t);
  const assets = join(b.home, "assets.yaml");
  writeFileSync(assets, "providers: []\n");
  const previous =
    Array.from({ length: 20 }, (_, i) =>
      JSON.stringify({
        event: "revert",
        repo: "example",
        ref: `item-${i}`,
        ts: "2026-11-19T21:00:00Z",
      }),
    ).join("\n") + "\n";
  writeFileSync(
    b.ledger,
    previous +
      JSON.stringify({
        event: "retro",
        phase: "start",
        claim: "c1",
        repo: "example",
        ts: new Date(Date.now() - 60_000).toISOString().slice(0, 19) + "+00:00",
      }) +
      "\n",
  );
  const audit = () => auditLines(b.ledger, new Date(stamp(5)), false);
  const retro = () =>
    runDeferredRetroCheck(["--repo", "example"], {
      cwd: b.home,
      assetsPath: assets,
      env: { HOME: b.home, PATH: "/usr/bin:/bin" },
    });
  const before = audit();
  const retroBefore = retro();
  assert.ok(before.join("\n").includes("daily total drop"));
  assert.equal(retroBefore.status, "handled", JSON.stringify(retroBefore));
  appendQuotaSamples(b.ledger, [reading(20)], stamp(0), 15, b.env);
  assert.deepEqual(audit(), before);
  assert.deepEqual(retro(), retroBefore);
});
