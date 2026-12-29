// Parametrized offset parity table for land-check against Python across caller/worker TZs (#2771).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { landCheckCmd } from "./entry-p9b.ts";
import { appendRow, cleanRow, makeRepoFixture, runPy } from "./node-compositor-fixture.test.ts";

const POLICY = "## Orchestration\n- Repo-name: demo\n- Land: squash merge\n";
const CATALOG = "models:\n  - id: model-x\n    family: beta\n    scores: {high: 90}\n";
const NATIVE_BIN = process.env["AO_TEST_NATIVE_BIN"];

type Case = {
  readonly name: string;
  readonly workerTz: string | undefined;
  readonly callerTz: string | undefined;
  readonly now: string;
  readonly resetsAt: string;
  readonly expectDefer?: boolean;
  readonly expectedCallerOffset?: string;
};

// Every case places resets_at in the future when evaluated in its declared/inherited offset, or
// deliberately crosses the boundary so a dropped offset flips exit code or printed reset stamp.
const CASES: readonly Case[] = [
  {
    name: "Z now with Z resets_at",
    workerTz: "Pacific/Auckland",
    callerTz: "UTC",
    now: "2026-12-29T10:00:00Z",
    resetsAt: "2026-12-29T11:00:00Z",
  },
  {
    name: "positive +13:00 now with naive resets_at (worker UTC, caller America/New_York)",
    workerTz: "UTC",
    callerTz: "America/New_York",
    now: "2026-12-29T16:37:19+13:00",
    resetsAt: "2026-12-29T17:00:00",
  },
  {
    name: "positive +02:00 now with naive resets_at (worker America/New_York, caller UTC)",
    workerTz: "America/New_York",
    callerTz: "UTC",
    now: "2026-12-29T12:30:00+02:00",
    resetsAt: "2026-12-29T13:00:00",
  },
  {
    name: "negative -05:00 now with naive resets_at (worker Pacific/Auckland, caller UTC)",
    workerTz: "Pacific/Auckland",
    callerTz: "UTC",
    now: "2026-12-29T12:30:00-05:00",
    resetsAt: "2026-12-29T13:00:00",
  },
  {
    name: "negative -08:00 now with naive resets_at (worker UTC, caller unset)",
    workerTz: "UTC",
    callerTz: undefined,
    now: "2026-12-29T12:30:00-08:00",
    resetsAt: "2026-12-29T13:00:00",
  },
  {
    name: "half-hour +05:30 now with naive resets_at (worker UTC, caller America/New_York)",
    workerTz: "UTC",
    callerTz: "America/New_York",
    now: "2026-12-29T12:30:00+05:30",
    resetsAt: "2026-12-29T13:00:00",
  },
  {
    name: "half-hour -03:30 now with naive resets_at (worker Pacific/Auckland, caller UTC)",
    workerTz: "Pacific/Auckland",
    callerTz: "UTC",
    now: "2026-12-29T12:30:00-03:30",
    resetsAt: "2026-12-29T13:00:00",
  },
  {
    name: "naive now defers instead of using worker TZ (worker Pacific/Auckland, caller America/New_York)",
    workerTz: "Pacific/Auckland",
    callerTz: "America/New_York",
    now: "2026-12-29T12:30:00",
    resetsAt: "2026-12-29T13:00:00",
    expectDefer: true,
    expectedCallerOffset: "-05:00",
  },
  {
    name: "naive now with explicit Z resets_at defers (worker America/New_York, caller Pacific/Auckland)",
    workerTz: "America/New_York",
    callerTz: "Pacific/Auckland",
    now: "2026-12-29T12:30:00",
    resetsAt: "2026-12-29T01:00:00Z",
    expectDefer: true,
    expectedCallerOffset: "+00:00",
  },
  {
    name: "Z now with compact +1300 resets_at",
    workerTz: "America/New_York",
    callerTz: "UTC",
    now: "2026-12-29T03:30:00Z",
    resetsAt: "2026-12-29T17:00:00+1300",
  },
  {
    name: "Z now with compact -0500 resets_at",
    workerTz: "Pacific/Auckland",
    callerTz: "UTC",
    now: "2026-12-29T17:30:00Z",
    resetsAt: "2026-12-29T13:00:00-0500",
  },
  {
    name: "UTC now with compact half-hour +0530 resets_at",
    workerTz: "UTC",
    callerTz: "America/New_York",
    now: "2026-12-29T07:00:00Z",
    resetsAt: "2026-12-29T13:00:00+0530",
  },
  {
    name: "UTC now with hour-only +13 resets_at",
    workerTz: "America/New_York",
    callerTz: "UTC",
    now: "2026-12-29T03:30:00Z",
    resetsAt: "2026-12-29T17:00:00+13",
  },
  {
    name: "UTC now with colon half-hour -03:30 resets_at",
    workerTz: "Pacific/Auckland",
    callerTz: "UTC",
    now: "2026-12-29T16:00:00Z",
    resetsAt: "2026-12-29T13:00:00-03:30",
  },
  {
    name: "unset worker TZ, Pacific/Auckland caller TZ, naive now and resets_at defers",
    workerTz: undefined,
    callerTz: "Pacific/Auckland",
    now: "2026-12-29T12:30:00",
    resetsAt: "2026-12-29T13:00:00",
    expectDefer: true,
    expectedCallerOffset: "+13:00",
  },
  {
    name: "Pacific/Auckland worker TZ, unset caller TZ, +13:00 now and naive resets_at",
    workerTz: "Pacific/Auckland",
    callerTz: undefined,
    now: "2026-12-29T12:30:00+13:00",
    resetsAt: "2026-12-29T13:00:00",
  },
  // R1 counterexamples: sign used as date-time separator must stay naive in --now offset.
  {
    name: "R1 dash separator 2026-12-29-17 keeps +02:00 offset",
    workerTz: "Pacific/Auckland",
    callerTz: "America/New_York",
    now: "2026-12-29T01:00:00+02:00",
    resetsAt: "2026-12-29-17",
  },
  {
    name: "R1 dash separator 2026-12-29-1700 keeps +02:00 offset",
    workerTz: "Pacific/Auckland",
    callerTz: "America/New_York",
    now: "2026-12-29T01:00:00+02:00",
    resetsAt: "2026-12-29-1700",
  },
  {
    name: "R1 plus separator 2026-12-29+17 keeps +02:00 offset",
    workerTz: "Pacific/Auckland",
    callerTz: "America/New_York",
    now: "2026-12-29T01:00:00+02:00",
    resetsAt: "2026-12-29+17",
  },
  // R2 counterexamples: seconds and fractional seconds in offset are preserved verbatim.
  {
    name: "R2 offset with seconds +13:00:01",
    workerTz: "America/New_York",
    callerTz: "UTC",
    now: "2026-12-29T03:00:00Z",
    resetsAt: "2026-12-29T17:00:00+13:00:01",
  },
  {
    name: "R2 offset with fractional seconds +13:00:00.123456",
    workerTz: "America/New_York",
    callerTz: "UTC",
    now: "2026-12-29T03:00:00Z",
    resetsAt: "2026-12-29T17:00:00+13:00:00.123456",
  },
  {
    name: "R2 offset with comma fractional seconds -05:00:00,123",
    workerTz: "Pacific/Auckland",
    callerTz: "UTC",
    now: "2026-12-29T21:00:00Z",
    resetsAt: "2026-12-29T17:00:00-05:00:00,123",
  },
];

function callerEnv(
  base: Readonly<Record<string, string>>,
  tz: string | undefined,
): Record<string, string> {
  const env: Record<string, string> = { ...base };
  if (tz === undefined) delete env["TZ"];
  else env["TZ"] = tz;
  return env;
}

function runNative(bin: string, argv: string[], cwd: string, env: NodeJS.ProcessEnv) {
  const run = spawnSync(bin, ["land-check", ...argv], {
    cwd,
    env: { ...env, AO_ENGINE_BIN: bin, AO_DAEMON_BACKEND: "ts" },
    encoding: "utf8",
  });
  return { exitCode: run.status, stdout: run.stdout, stderr: run.stderr };
}

for (const c of CASES) {
  void test(`offset matrix: ${c.name}`, (t) => {
    const priorTz = process.env["TZ"];
    if (c.workerTz === undefined) delete process.env["TZ"];
    else process.env["TZ"] = c.workerTz;
    const fx = makeRepoFixture(POLICY);
    t.after(() => {
      if (priorTz === undefined) delete process.env["TZ"];
      else process.env["TZ"] = priorTz;
      rmSync(fx.dir, { recursive: true, force: true });
    });
    const env = callerEnv(fx.env, c.callerTz);
    const catalog = join(fx.dir, "catalog.yaml");
    writeFileSync(catalog, CATALOG);
    writeFileSync(
      fx.assets,
      JSON.stringify({
        preferences: { review: { cross_family_high_risk: false } },
        providers: [{ id: "pool-a", family: "beta", status: "exhausted", resets_at: c.resetsAt }],
        followups: [
          {
            kind: "preferred-review",
            ref: "item-1",
            needs: "!alpha/T2",
            thread: "review-thread",
            recorded_at: "2026-11-01T01:00:00Z",
          },
        ],
      }),
    );
    const flags = ["--ref", "item-1", "--risk", "high", "--repo-dir", fx.repo, "--now", c.now];
    flags.push("--base", fx.base, "--head", fx.head, "--assets", fx.assets, "--catalog", catalog);
    flags.push("--available", "pool-a:model-x", "--ledger");
    const [py, ts] = [join(fx.dir, "state/py.jsonl"), join(fx.dir, "state/ts.jsonl")];
    for (const file of [py, ts]) appendRow(file, cleanRow("item-1", fx.base, fx.head, "rev-1"));
    const expected = runPy([...flags, py], fx.repo, env);
    const actual = landCheckCmd([...flags, ts], { cwd: fx.repo, env });
    if (c.expectDefer === true) {
      assert.equal(expected.exitCode, 3, JSON.stringify(expected));
      if (c.expectedCallerOffset !== undefined) {
        assert.ok(
          expected.stdout.includes(c.expectedCallerOffset),
          `expected ${c.expectedCallerOffset} in ${expected.stdout}`,
        );
      }
      assert.deepEqual(actual, { status: "defer", reason: "--now needs argparse" });
      return;
    }
    assert.deepEqual(actual, {
      status: "handled",
      ...expected,
      stdout: expected.stdout.replaceAll(py, ts),
    });
    if (NATIVE_BIN !== undefined) {
      const binLedger = join(fx.dir, "state/bin.jsonl");
      appendRow(binLedger, cleanRow("item-1", fx.base, fx.head, "rev-1"));
      const binOut = runNative(NATIVE_BIN, [...flags, binLedger], fx.repo, env);
      assert.deepEqual(binOut, {
        ...expected,
        stdout: expected.stdout.replaceAll(py, binLedger),
      });
    }
  });
}
