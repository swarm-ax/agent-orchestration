import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";

import { runProbeCommand } from "./probe.ts";

const ORCH = resolve(import.meta.dirname, "../../../../skills/agent-orchestration/scripts/orch.py");
const NOW = "2026-12-25T12:00:00+00:00";
const RESET = "2026-12-29T00:00:00Z";
const POOLS = ["antigravity", "omitted"] as const;
const LISTS = ["approved_emergency", "approved_fast"] as const;
const assets = (fields: Record<string, unknown>) => `version: 1
providers:
  - id: antigravity
  - id: omitted
    window: weekly
    used_percent: 20
    resets_at: ${RESET}
preferences:
${LISTS.map(
  (list) => `  ${list}:
${POOLS.map((pool) => {
  const target = list === "approved_emergency" ? `${pool}:*` : pool;
  return `    - ${JSON.stringify({ target, ...fields })}`;
}).join("\n")}`,
).join("\n")}
`;

const USAGE = JSON.stringify({
  command: {
    data: {
      groups: [
        {
          name: "Fast",
          models: ["Local Name"],
          buckets: [{ remaining_fraction: 0.8, window: "weekly", reset_time: RESET }],
        },
      ],
    },
  },
});

function sandbox(t: TestContext, initial: string) {
  const home = fs.mkdtempSync(join(tmpdir(), "probe-approval-deadline-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const path = join(home, "assets.yaml");
  const log = join(home, "calls");
  const env = {
    HOME: home,
    TMPDIR: home,
    PATH: join(home, "bin") + ":/usr/bin:/bin",
    TZ: "UTC",
    AO_NO_DAEMON: "1",
    AO_LEDGER_CACHE: "0",
    AO_OFFLINE: "1",
  };
  function seed() {
    for (const name of fs.readdirSync(home))
      fs.rmSync(join(home, name), { recursive: true, force: true });
    fs.mkdirSync(join(home, "bin"));
    fs.mkdirSync(join(home, "work"));
    fs.writeFileSync(path, initial, { mode: 0o600 });
    fs.writeFileSync(
      join(home, "catalog.local.yaml"),
      "models:\n  - {id: local-model, provider: antigravity, name: Local Name}\n",
    );
    fs.writeFileSync(
      join(home, "bin/agy"),
      `#!/bin/sh
printf '%s\\n' "$*" >> "\${0%/*}/../calls"
cat <<'EOF_USAGE'
${USAGE}
EOF_USAGE
`,
      { mode: 0o700 },
    );
  }
  seed();
  return {
    home,
    cwd: join(home, "work"),
    env,
    args: ["--assets", path, "--now", NOW, "--provider", "antigravity"],
    seed,
    saved: () => fs.readFileSync(path),
    mtime: () => fs.statSync(path, { bigint: true }).mtimeNs,
    calls: () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").trimEnd().split("\n") : []),
    files: () => fs.readdirSync(home, { recursive: true, encoding: "utf8" }).sort(),
  };
}

type Case = {
  name: string;
  fields: Record<string, unknown>;
  outcome: "expired" | "retained" | "bound" | "backstop" | "observed-reset";
  defer?: string;
};

const NEEDS_PYTHON = "approval deadline needs Python";

const deadlines: Case[] = [
  {
    name: "week date still defers before sampling",
    fields: { until: "2026-W51-7T00:00:00+00:00" },
    outcome: "expired",
    defer: NEEDS_PYTHON,
  },
  ...[
    ["Z", "12:00"],
    ["+00:00", "12:00"],
    ["-00:00", "12:00"],
    ["+05:30", "17:30"],
    ["-05:00", "07:00"],
  ].flatMap(([offset, hour]) =>
    ["000000", "000001"].map((fraction): Case => ({
      name: `offset ${offset}, fraction ${fraction}`,
      fields: { until: `2026-12-25T${hour}:00.${fraction}${offset}` },
      outcome: fraction === "000000" ? "expired" : "retained",
    })),
  ),
  ...[
    "2026-12-25",
    "2026-12-25T12:00:00",
    "2026-12-25 12:00",
    null,
    false,
    20261225,
    ["2026-12-25T12:00:00Z"],
    { timestamp: "2026-12-25T12:00:00Z" },
  ].map((until): Case => ({
    name: `invalid deadline ${JSON.stringify(until)}`,
    fields: { until },
    outcome: "retained",
  })),
  ...[
    "20261225T120000+0000",
    "2026-12-25T12:00:00+00",
    "2026-12-25T12:00:00+0000",
    "2026-12-25T12:00:00,0Z",
    "2026-12-25T11:00:00.1Z",
    "2026-12-25X11:00:00.1Z",
    "2026-12-25T12:00:00.1+00:00:30",
    "0001-01-01T12:00:00.1Z",
  ].map((until): Case => ({
    name: `version-dependent deadline ${until}`,
    fields: { until },
    outcome: "expired",
    defer: NEEDS_PYTHON,
  })),
  ...["2026-12-25T12:00:00+00:00:30", "2026-12-25X12:00:00Z"].map((until): Case => ({
    name: `alternate ISO spelling ${until}`,
    fields: { until },
    outcome: "expired",
  })),
  ...["0001", "9999"].map((year): Case => ({
    name: `far-range year ${year}`,
    fields: { until: `${year}-01-01T00:00:00Z` },
    outcome: year === "0001" ? "expired" : "retained",
  })),
];

const bound = [{ scope: "('omitted', None, 604800)", used_percent: 95 }];
const resets: Case[] = [
  {
    name: "next-reset binds only the observed pool before a future backstop",
    fields: { until: "next-reset", backstop: "2026-12-25T12:00:00.000001Z" },
    outcome: "bound",
  },
  {
    name: "next-reset expires the observed grant and leaves the unobserved baseline intact",
    fields: { until: "next-reset", bound },
    outcome: "observed-reset",
  },
  {
    name: "next-reset backstop at now removes bound grants in either pool",
    fields: { until: "next-reset", bound, backstop: NOW },
    outcome: "backstop",
  },
  {
    name: "next-reset with an alternate offset backstop at now",
    fields: { until: "next-reset", bound, backstop: "20261225T120000+0000" },
    outcome: "backstop",
    defer: NEEDS_PYTHON,
  },
  {
    name: "version-dependent bound reset defers even before a reached backstop",
    fields: {
      until: "next-reset",
      bound: [{ ...bound[0], resets_at: "2026-12-25T12:00:00.1Z" }],
      backstop: NOW,
    },
    outcome: "backstop",
    defer: NEEDS_PYTHON,
  },
  {
    name: "next-reset with a naive backstop",
    fields: { until: "next-reset", backstop: "2026-12-25T12:00:00" },
    outcome: "retained",
  },
  {
    name: "next-reset with an empty baseline and reached backstop",
    fields: { until: "next-reset", bound: [], backstop: NOW },
    outcome: "retained",
  },
];

function checkOracle(item: Case, initial: string, saved: string, stdout: string) {
  const notices = stdout.split("\n");
  if (item.outcome === "expired" || item.outcome === "backstop") {
    for (const list of LISTS) assert.ok(saved.includes(`  ${list}: []\n`), saved);
    const prefix = item.outcome === "expired" ? "expired approval:" : "advisory: grant";
    assert.equal(notices.filter((line) => line.startsWith(prefix)).length, 4, stdout);
  } else if (item.outcome === "observed-reset") {
    const grants = saved.slice(saved.indexOf("preferences:"));
    assert.ok(grants.includes('"target": "omitted:*"'), grants);
    assert.ok(grants.includes('"target": "omitted"'), grants);
    assert.ok(!grants.includes("antigravity"), grants);
    for (const target of ["antigravity:*", "antigravity"])
      assert.ok(
        notices.includes(`advisory: grant ${target} ended at observed reset ${NOW}`),
        stdout,
      );
  } else if (item.outcome === "bound") {
    assert.equal(saved.split('"bound":').length - 1, 2, saved);
    assert.equal(saved.split('"scope": "(\'antigravity\'').length - 1, 2, saved);
    assert.ok(!saved.includes('"scope": "(\'omitted\''), saved);
  } else {
    assert.equal(
      saved.slice(saved.indexOf("preferences:")),
      initial.slice(initial.indexOf("preferences:")),
    );
    assert.ok(!notices.some((line) => line.startsWith("expired approval:")), stdout);
    assert.ok(!notices.some((line) => line.startsWith("advisory: grant")), stdout);
  }
}

for (const item of [...deadlines, ...resets]) {
  void test(`probe approval deadline: ${item.name}`, (t) => {
    const initial = assets(item.fields);
    const box = sandbox(t, initial);
    const py = spawnSync("python3", ["-I", "-B", ORCH, "probe", ...box.args], {
      cwd: box.cwd,
      env: { ...box.env, AO_ENGINE: "python" },
      encoding: "utf8",
      timeout: 20_000,
    });
    assert.ifError(py.error);
    assert.equal(py.status, 0, py.stdout + py.stderr);
    const expectedBytes = box.saved();
    const expectedCalls = box.calls();
    assert.equal(expectedCalls.length, 1, py.stdout);
    checkOracle(item, initial, expectedBytes.toString("utf8"), py.stdout);

    box.seed();
    const before = box.files();
    const mtime = box.mtime();
    const result = runProbeCommand(box.args, { ...box, env: { ...box.env, AO_ENGINE: "ts" } });
    if (item.defer !== undefined) {
      assert.deepEqual(result, { status: "defer", reason: item.defer });
      assert.deepEqual(box.saved(), Buffer.from(initial));
      assert.equal(box.mtime(), mtime);
      assert.deepEqual(box.calls(), []);
      assert.deepEqual(box.files(), before);
    } else {
      assert.deepEqual(result, {
        status: "handled",
        exitCode: py.status,
        stdout: py.stdout,
        stderr: py.stderr,
      });
      assert.deepEqual(box.saved(), expectedBytes);
      assert.deepEqual(box.calls(), expectedCalls);
    }
  });
}
