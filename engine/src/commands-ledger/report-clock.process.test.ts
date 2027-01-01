import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";
import { runLedgerMutation } from "../commands/ledger/entry.ts";
import { pythonRegex } from "../parity/regex.ts";
import { tree } from "../slice-router/host-shape/tree.ts";
import { reportClock } from "./report-clock.ts";

const scripts = new URL("../../../skills/agent-orchestration/scripts/", import.meta.url).pathname;
const orch = join(scripts, "orch.py");
const skill = readFileSync(join(scripts, "../SKILL.md"), "utf8");
const version = pythonRegex('^  version: "([0-9.]+)"$', "m").exec(skill)?.[1] ?? "unknown";
const INSTANT = "2026-01-01T00:00:00Z";
const EXPLICIT = ["--now", "2026-01-01T06:07:08+05:45"];
const ROW_KEY = '"idempotency_key":"[0-9a-f]{32}"';
const ROW_STAMP = pythonRegex('"ts":"([^"]+)"');

// Route table (after flag parsing)                 Answer / defer             Allowed effects
// Unset TZ or supported system TZif, new event     Same recording as Python   Normal ledger/locks
// Same, with a duplicate                           Same action as Python      Compatibility lock
// Same, aware --now with no explicit location      Same skip as Python        No writes or locks
// Same, aware --now with explicit location         Preserve supplied offset   Normal report effects
// Unproven caller clock, on every route             Defer to Python            No ledger reads, writes or locks
// Unproven --now, on every route                    Defer to Python            No ledger reads, writes or locks

type Zone = { TZ?: string; TZDIR?: string };
type Box = ReturnType<typeof boxAt>;
type Step = {
  flags?: readonly string[];
  unlocated?: boolean;
  resetLock?: boolean;
};

function boxAt(root: string): { home: string; cwd: string; ledger: string; assets: string } {
  const home = join(root, "home");
  const cwd = join(root, "clock-demo");
  const config = join(home, ".config", "agent-orchestration");
  mkdirSync(home, { recursive: true, mode: 0o700 });
  mkdirSync(config, { recursive: true });
  mkdirSync(cwd);
  return { home, cwd, ledger: join(config, "ledger.jsonl"), assets: join(config, "assets.yaml") };
}

function envAt(box: Box, zone: Zone, unlocated: boolean) {
  return {
    HOME: box.home,
    PATH: process.env.PATH ?? "",
    LC_ALL: "C.UTF-8",
    AO_HOST_ID: "clock-host",
    AO_ENGINE: "python",
    ...(unlocated ? {} : { AGENT_ORCHESTRATION_ASSETS: box.assets }),
    ...zone,
  };
}

const argvFor = (step: Step): readonly string[] => [
  "--event",
  "clock-1",
  "--kind",
  "update",
  ...(step.flags ?? []),
];

function oracle(box: Box, zone: Zone, step: Step): readonly [number | null, string, string] {
  const result = spawnSync("python3", ["-IB", orch, "report", ...argvFor(step)], {
    cwd: box.cwd,
    env: envAt(box, zone, step.unlocated ?? false),
    encoding: "utf8",
    timeout: PROCESS_HANG_TIMEOUT_MS,
  });
  assert.ifError(result.error);
  return [result.status, result.stdout, result.stderr];
}

function ledgerBytes(box: Box): string | undefined {
  if (!existsSync(box.ledger)) return undefined;
  const bytes = readFileSync(box.ledger, "utf8");
  assert.match(bytes, pythonRegex(ROW_KEY));
  return bytes.replaceAll(pythonRegex(ROW_KEY, "g"), '"idempotency_key":"<generated>"');
}

function compareEffects(actual: Box, expected: Box): void {
  assert.equal(ledgerBytes(actual), ledgerBytes(expected));
  assert.equal(
    existsSync(actual.ledger + ".reports.lock"),
    existsSync(expected.ledger + ".reports.lock"),
  );
}

function paired(run: (actual: Box, expected: Box) => void): void {
  const root = mkdtempSync(join(tmpdir(), "report-clock-"));
  try {
    run(boxAt(join(root, "native")), boxAt(join(root, "oracle")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function invoke(box: Box, zone: Zone, step: Step) {
  const env = envAt(box, zone, step.unlocated ?? false);
  return runLedgerMutation("report", argvFor(step), {
    cwd: box.cwd,
    assetsPath: box.assets,
    env,
    skillVersion: version,
  });
}

const zones = [
  {
    label: "year crossing west",
    zone: { TZ: "America/New_York" },
    instant: INSTANT,
    ts: "2025-12-31T19:00:00-05:00",
  },
  {
    label: "year crossing east",
    zone: { TZ: "Pacific/Kiritimati" },
    instant: "2026-12-31T12:00:00Z",
    ts: "2027-01-01T02:00:00+14:00",
  },
  {
    label: "fractional hour",
    zone: { TZ: "Asia/Kathmandu" },
    instant: INSTANT,
    ts: "2026-01-01T05:45:00+05:45",
  },
  {
    label: "before spring transition",
    zone: { TZ: "America/New_York" },
    instant: "2026-03-08T06:59:59Z",
    ts: "2026-03-08T01:59:59-05:00",
  },
  {
    label: "at spring transition",
    zone: { TZ: "America/New_York" },
    instant: "2026-03-08T07:00:00Z",
    ts: "2026-03-08T03:00:00-04:00",
  },
  {
    label: "before autumn transition",
    zone: { TZ: "America/New_York" },
    instant: "2026-11-01T05:59:59Z",
    ts: "2026-11-01T01:59:59-04:00",
  },
  {
    label: "at autumn transition",
    zone: { TZ: "America/New_York" },
    instant: "2026-11-01T06:00:00Z",
    ts: "2026-11-01T01:00:00-05:00",
  },
  {
    label: "southern summer",
    zone: { TZ: "Australia/Sydney" },
    instant: INSTANT,
    ts: "2026-01-01T11:00:00+11:00",
  },
];

await test("report answers the system and named caller clocks using the same recording trace", (t) => {
  for (const zone of [{}, { TZ: "UTC" }, { TZ: "Asia/Kathmandu" }]) {
    t.mock.timers.reset();
    paired((actual, expected) => {
      const trace: Step[] = [
        { unlocated: true, flags: EXPLICIT },
        {},
        { resetLock: true, flags: EXPLICIT },
        { unlocated: true, flags: EXPLICIT },
      ];
      for (const step of trace) {
        if (step.resetLock === true)
          for (const box of [actual, expected]) rmSync(box.ledger + ".reports.lock");
        const want = oracle(expected, zone, step);
        if (step.flags === undefined) {
          const stamp = ROW_STAMP.exec(ledgerBytes(expected) ?? "")?.[1] ?? "";
          t.mock.timers.enable({ apis: ["Date"], now: Date.parse(stamp) });
        }
        const answer = invoke(actual, zone, step);
        assert.equal(answer.status, "handled", JSON.stringify(zone));
        assert.deepEqual([answer.exitCode, answer.stdout, answer.stderr], want);
        compareEffects(actual, expected);
      }
    });
  }
});

await test("a valid explicit clock keeps its own offset with a supported named caller clock", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(INSTANT) });
  paired((actual, expected) => {
    const zone = { TZ: "America/New_York" };
    const step = { flags: EXPLICIT };
    const answer = invoke(actual, zone, step);
    assert.equal(answer.status, "handled");
    assert.deepEqual([answer.exitCode, answer.stdout, answer.stderr], oracle(expected, zone, step));
    compareEffects(actual, expected);
    assert.equal(ledgerBytes(actual)?.includes(JSON.stringify(EXPLICIT[1])), true);
  });
});

const deferred = [
  { zone: { TZ: "XST5:30" } },
  { zone: { TZ: "EST5EDT" } },
  { zone: { TZ: "EST5EDT,M12.5.0/167,M7.1.0" } },
  { zone: { TZ: "posixrules" } },
  { zone: { TZ: "right/UTC" } },
  { zone: { TZ: "Not/AZone" } },
  { zone: { TZ: "" } },
  { zone: { TZ: ":America/New_York" } },
  { zone: { TZ: "/usr/share/zoneinfo/UTC" } },
  { zone: { TZ: "UTC", TZDIR: "" } },
  { zone: { TZDIR: "/missing" } },
  { zone: { TZ: "UTC", TZDIR: "/missing" } },
];

await test("unproven caller clocks defer before any report route can create a lock or row", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(INSTANT) });
  for (const { zone } of deferred) {
    paired((actual, expected) => {
      for (const step of [
        { unlocated: true, flags: EXPLICIT },
        {},
        { flags: EXPLICIT },
        { resetLock: true },
      ]) {
        if (step.resetLock === true)
          for (const box of [actual, expected]) rmSync(box.ledger + ".reports.lock");
        const before = tree(actual.home);
        const answer = invoke(actual, zone, step);
        assert.equal(answer.status, "defer", JSON.stringify({ zone, step }));
        assert.deepEqual(tree(actual.home), before);
        // Replay the ordinary Python fallback and apply the same event on both copies.
        if (step.flags === undefined && step.resetLock !== true) continue;
        assert.deepEqual(oracle(actual, zone, step), oracle(expected, zone, step));
        compareEffects(actual, expected);
      }
    });
  }
});

await test("an unproven --now defers for a supported caller, including the skip route", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(INSTANT) });
  paired((actual, expected) => {
    const zone = { TZ: "UTC" };
    for (const step of [{}, { unlocated: true }, { seed: true }]) {
      if (step.seed === true)
        for (const box of [actual, expected]) oracle(box, zone, { flags: EXPLICIT });
      const flags = ["--now", "not-a-timestamp"];
      const before = tree(actual.home);
      assert.equal(invoke(actual, zone, { ...step, flags }).status, "defer");
      assert.deepEqual(tree(actual.home), before);
      assert.deepEqual(
        oracle(actual, zone, { ...step, flags, unlocated: true }),
        oracle(expected, zone, { ...step, flags, unlocated: true }),
      );
      compareEffects(actual, expected);
    }
  });
});

await test("recorded TZif transitions give the expected timestamps across DST and year boundaries", () => {
  for (const { label, zone, instant, ts } of zones)
    assert.equal(reportClock(zone, new Date(instant)), ts, label);
});

await test("clock conversion defers outside the supported part of a TZif file", () => {
  assert.throws(() => reportClock({ TZ: "America/New_York" }, new Date("2070-01-01T00:00:00Z")));
  assert.throws(() => reportClock({ TZ: "Asia/Kathmandu" }, new Date("1910-01-01T00:00:00Z")));
});
