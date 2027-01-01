import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";
import { runLedgerCommand } from "./entry.ts";

const orch = new URL("../../../skills/agent-orchestration/scripts/orch.py", import.meta.url);
type Case = [string, string[], { home?: Record<string, string>; invalidModels?: true }];
const cases: Case[] = [
  ["pacing without providers", ["--pacing"], {}],
  [
    "pacing labels an empty group with the pool name",
    ["--pacing"],
    { home: { "assets.yaml": "providers: [{id: demo, groups: [{}]}]\n" } },
  ],
  ...["null", "bad", "{avoid: bad}", '{avoid: [""]}', "{avoid: [123]}"].map((models): Case => [
    `pacing defers invalid model preferences ${models}`,
    ["--pacing"],
    {
      home: { "assets.yaml": `preferences: {models: ${models}}\n` },
      invalidModels: true,
    },
  ]),
  [
    "pacing projects a fresh subscription in legacy mode and preserves its reset offset",
    ["--pacing", "--now", "2026-03-01T05:30:00Z"],
    {
      home: {
        "assets.yaml": `preferences:
  quota: {pacing: legacy}
providers:
  - id: demo
    used_percent: 40
    window: session
    observed_at: 2026-03-01T00:00:00-05:00
    resets_at: 2026-03-01T02:00:00-05:00
`,
      },
    },
  ],
  [
    "pacing shows a low-use window near reset and skips a manual reset pool",
    ["--pacing", "--now", "2026-03-01T06:50:00Z", "--full"],
    {
      home: {
        "assets.yaml": `providers:
  - id: z-manual
    manual_reset: true
    used_percent: 80
    window: session
    observed_at: 2026-03-01T06:00:00Z
    resets_at: 2026-03-01T07:00:00Z
  - id: a-shared
    used_percent: 12
    window: session
    observed_at: 2026-03-01T06:00:00Z
    resets_at: 2026-03-01T07:00:00Z
`,
      },
    },
  ],
  [
    "pacing projects a metered pay_per_use pool and ignores its groups",
    ["--pacing", "--now", "2026-03-11T00:00:00Z"],
    {
      home: {
        "assets.yaml": `providers:
  - id: openai-api
    pay_per_use: true
    budget_usd: 40
    budget_window: monthly
    spent_usd: 10
    observed_at: 2026-03-11T00:00:00Z
    resets_at: 2026-04-01T00:00:00Z
    groups:
      - name: ignored
        status: ok
`,
      },
    },
  ],
  [
    "pacing rounds a six-digit budget tie to even",
    ["--pacing", "--now", "2026-03-11T00:00:00Z"],
    {
      home: {
        "assets.yaml": `providers:
  - id: openai-api
    pay_per_use: true
    budget_usd: 123456.5
    budget_window: monthly
    spent_usd: 10
    observed_at: 2026-03-11T00:00:00Z
    resets_at: 2026-04-01T00:00:00Z
    groups:
      - name: ignored
        status: ok
`,
      },
    },
  ],
  [
    "pacing rounds exact half-tenth projections with ties to even",
    ["--pacing", "--now", "2026-03-01T06:00:00Z"],
    {
      home: {
        "assets.yaml": `providers:
  - id: even-down
    used_percent: 25
    window: session
    observed_at: 2026-03-01T06:00:00Z
    resets_at: 2026-03-01T07:00:00Z
  - id: even-up
    used_percent: 25.4
    window: session
    observed_at: 2026-03-01T06:00:00Z
    resets_at: 2026-03-01T07:00:00Z
`,
      },
    },
  ],
  [
    "pacing rounds near-tie binary floats at 1 and 2 decimal places like Python",
    ["--pacing", "--now", "2026-03-11T00:00:00Z"],
    {
      home: {
        "assets.yaml": `providers:
  - id: pct-near-tie
    used_percent: 78.25
    window: monthly
    observed_at: 2026-03-11T00:00:00Z
    resets_at: 2026-04-01T00:00:00Z
  - id: usd-near-tie
    pay_per_use: true
    budget_usd: 40
    budget_window: monthly
    spent_usd: 22.265
    observed_at: 2026-03-11T00:00:00Z
    resets_at: 2026-04-01T00:00:00Z
`,
      },
    },
  ],
  [
    "pacing preserves negative zero sign for used_percent and spent_usd",
    ["--pacing", "--now", "2026-03-11T00:00:00Z"],
    {
      home: {
        "assets.yaml": `providers:
  - id: pct-neg-zero
    used_percent: -0.0
    window: monthly
    observed_at: 2026-03-11T00:00:00Z
    resets_at: 2026-04-01T00:00:00Z
  - id: usd-neg-zero
    pay_per_use: true
    budget_usd: 40
    budget_window: monthly
    spent_usd: -0.0
    observed_at: 2026-03-11T00:00:00Z
    resets_at: 2026-04-01T00:00:00Z
`,
      },
    },
  ],
];

for (const [name, args, setup] of cases) {
  await test(name, () => {
    const cwd = mkdtempSync(join(tmpdir(), "history-pacing-"));
    try {
      const env = {
        PATH: process.env.PATH,
        HOME: cwd,
        XDG_CONFIG_HOME: cwd,
        XDG_STATE_HOME: cwd,
        AGENT_ORCHESTRATION_ASSETS: join(cwd, "assets.yaml"),
        LANG: "C.UTF-8",
        _AO_HANDED_OFF: "1",
        PYTHONDONTWRITEBYTECODE: "1",
      };
      for (const [file, value] of Object.entries(setup.home ?? {}))
        writeFileSync(join(cwd, file), value);
      const files = readdirSync(cwd);
      const python = spawnSync("python3", [orch.pathname, "history", ...args], {
        cwd,
        env,
        encoding: "utf8",
        timeout: PROCESS_HANG_TIMEOUT_MS,
      });
      assert.equal(python.status, setup.invalidModels ? 1 : 0, python.stderr);
      if (setup.invalidModels)
        assert.ok((python.stdout + python.stderr).includes("preferences.models"));
      const port = runLedgerCommand("history", args, {
        cwd,
        env,
        assetsPath: env.AGENT_ORCHESTRATION_ASSETS,
      });
      assert.deepEqual(
        port,
        setup.invalidModels
          ? { status: "defer", reason: "model preferences need Python" }
          : {
              status: "handled",
              exitCode: 0,
              stdout: python.stdout,
              stderr: python.stderr,
            },
      );
      assert.deepEqual(readdirSync(cwd), files);
      for (const [file, value] of Object.entries(setup.home ?? {}))
        assert.equal(readFileSync(join(cwd, file), "utf8"), value);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
}
