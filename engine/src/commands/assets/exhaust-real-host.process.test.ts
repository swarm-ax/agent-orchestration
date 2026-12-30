// Differential tests for sampled quota, manual reset, capacity and reset messages (#618).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { resetWrite, writeGuard } from "../../slice-router/wrote.ts";
import { runExhaust, type ExhaustEnv } from "./entry-k5.ts";
import { assetsLockPath } from "./lock.ts";

const ORCH_PY = new URL("../../../../skills/agent-orchestration/scripts/orch.py", import.meta.url)
  .pathname;
const SKILL_MD = new URL("../../../../skills/agent-orchestration/SKILL.md", import.meta.url)
  .pathname;
const NOW = "2026-12-25T10:00:00+00:00";
const HOST_ID = "0123456789abcdef0123456789abcdef";
const SKILL_VERSION =
  readFileSync(SKILL_MD, "utf8")
    .split("\n")
    .find((line) => line.startsWith('  version: "'))
    ?.slice('  version: "'.length)
    .replace('"', "") ?? "";
if (SKILL_VERSION === "") throw new Error("metadata.version not found in SKILL.md");

function runInWriteScope<T>(fn: () => T): { result: T; guard: string | undefined } {
  resetWrite();
  return { result: fn(), guard: writeGuard(["exhaust"]) };
}

type Sandbox = { root: string; home: string; assets: string; ledger: string; cleanup: () => void };

function makeSandbox(assetsText?: string, hostId = HOST_ID): Sandbox {
  const root = mkdtempSync(join(tmpdir(), "ao-k5-exhaust-"));
  const home = join(root, "home");
  const cfg = join(home, ".config", "agent-orchestration");
  const st = join(home, ".local", "state", "agent-orchestration");
  mkdirSync(cfg, { recursive: true });
  mkdirSync(st, { recursive: true });
  const [assets, ledger] = [join(cfg, "assets.yaml"), join(cfg, "ledger.jsonl")];
  if (assetsText !== undefined) writeFileSync(assets, assetsText, "utf8");
  if (hostId !== "") writeFileSync(join(st, "host-id"), `${hostId}\n`, "utf8");
  return {
    root,
    home,
    assets,
    ledger,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function makeEnv(sb: Sandbox, extra: Record<string, string | undefined> = {}): ExhaustEnv {
  return {
    cwd: sb.root,
    assetsPath: sb.assets,
    skillVersion: SKILL_VERSION,
    durable: false,
    env: {
      HOME: sb.home,
      XDG_STATE_HOME: join(sb.home, ".local", "state"),
      AGENT_ORCHESTRATION_ASSETS: sb.assets,
      AO_HOST_ID: HOST_ID,
      TZ: "UTC",
      PATH: process.env.PATH,
      ...extra,
    },
  };
}

function runPython(sb: Sandbox, argv: readonly string[], now = NOW) {
  const res = spawnSync(
    "python3",
    [ORCH_PY, "exhaust", ...argv, "--assets", sb.assets, "--now", now],
    {
      cwd: sb.root,
      encoding: "utf8",
      timeout: 15_000,
      env: {
        HOME: sb.home,
        XDG_STATE_HOME: join(sb.home, ".local", "state"),
        AGENT_ORCHESTRATION_ASSETS: sb.assets,
        AO_HOST_ID: HOST_ID,
        TZ: "UTC",
        PATH: process.env.PATH ?? "",
      },
    },
  );
  return {
    exitCode: res.status ?? -1,
    stdout: res.stdout,
    stderr: res.stderr,
    assetsBytes: existsSync(sb.assets) ? readFileSync(sb.assets, "utf8") : undefined,
    ledgerRows: existsSync(sb.ledger)
      ? readFileSync(sb.ledger, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((l) => JSON.parse(l) as Record<string, unknown>)
      : [],
  };
}

const normRow = (row: Record<string, unknown>) => {
  const copy = { ...row };
  delete copy.idempotency_key;
  return copy;
};
const BASIC = `# user comment
version: 1
updated: 2026-12-01T00:00:00+00:00
providers:
  - id: claude # inline comment
    status: ok
    note_keep: hello
    custom_key: 42
  - id: codex
    status: ok
    aliases: [cx]
    groups:
      - name: primary
        models: [gpt-5, gpt-5-mini]
        status: ok
      - name: secondary
        models: [gpt-5-nano]
        status: ok
`;

const DATE_ONLY_GROUP = `version: 1
updated: 2026-12-01T00:00:00+00:00
providers:
  - id: claude
    status: exhausted
    probe:
      kind: antigravity
    groups:
      - name: flash-pool
        models: [gemini-flash]
        status: exhausted
        exhausted_until: 2026-12-25
      - name: pro-pool
        models: [gemini-pro]
        status: ok
`;

const SAMPLED = BASIC.replace(
  "    custom_key: 42",
  `    custom_key: 42
    used_percent: 95.0
    windows:
      - window: 5h
        used_percent: 95.0
        status: low
        resets_at: 2026-12-25T11:40:00.123456+00:00
      - window: 7d
        used_percent: 23.0
        status: ok
        resets_at: 2026-12-31T13:00:00+00:00`,
);
const SAMPLED_GROUP = `${DATE_ONLY_GROUP}        used_percent: 95.0
        windows:
          - window: 5h
            used_percent: 95.0
            status: low
            resets_at: 2026-12-25T11:40:00.123456+00:00
          - window: 7d
            used_percent: 23.0
            status: ok
            resets_at: 2026-12-31T13:00:00+00:00
`;
const CUSTOM = `${BASIC}preferences:\n  capacity:\n    patterns: [temporarily saturated, STRASSE]\n    backoff_minutes: [3, 9]\n`;
const EASTERN = `${BASIC}preferences:\n  quota_reset_timezone: America/New_York\n`;

await test("real-host exhaust forms match Python output, assets bytes, and ledger rows", async (t) => {
  const cases = [
    [
      "date-only reset in partitioned group summary",
      DATE_ONLY_GROUP,
      "resets in 2h",
      ["--group", "pro-pool"],
    ],
    ["sampled windows confirmed", SAMPLED, "resets in 2h"],
    ["sampled group windows", SAMPLED_GROUP, "resets in 2h", ["--group", "pro-pool"]],
    ["sampled windows preserved", SAMPLED, "resets in 5h"],
    ["manual reset", BASIC.replace("    custom_key: 42", "    manual_reset: true"), "resets in 1h"],
    ["ungrouped named scope", BASIC, "resets in 1h", ["--group", "secondary"]],
    ["configured patterns with ordinary lock", CUSTOM, "resets in 1h"],
    ["custom capacity requires a model", CUSTOM, " temporarily saturated "],
    [
      "custom capacity uses casefold and records cooldown",
      CUSTOM,
      "Straße",
      ["--model", "claude-sonnet-5-5"],
    ],
    [
      "capacity with mismatched provider",
      CUSTOM,
      "temporarily saturated",
      ["--model", "codex:gpt-5"],
    ],
    ["quota overrides capacity", CUSTOM, "Weekly limit, temporarily saturated, resets in 1h"],
    ["default capacity retry", BASIC, "503 Service Unavailable", ["--model", "claude-sonnet-5-5"]],
    [
      "named month uses now's year",
      BASIC,
      "resets Jan. 2nd, at 3am",
      [],
      "2027-01-01T00:30:00+14:00",
    ],
    ["named month with year and 24h time", EASTERN, "Dec 27, 2026 at 13:45 (UTC)"],
    ["named month with no time", BASIC, "resets Dec 27"],
    ["explicit UTC time", BASIC, "resets at 3am (UTC)"],
    ["configured local time", EASTERN, "try again at 3pm."],
    ["configured local time with non-zone parens", EASTERN, "(quota warning) resets at 3pm."],
    [
      "parentheses after time do not opt into explicit zone parsing",
      EASTERN,
      "resets at 3pm (tomorrow)",
    ],
    ["unknown explicit zone suppresses configured zone", EASTERN, "resets at 3pm (Invalid/Zone)"],
    [
      "DST gap moves to first valid minute",
      EASTERN,
      "resets at 2:30am",
      [],
      "2026-03-08T06:00:00+00:00",
    ],
    [
      "DST fold uses first future instant",
      EASTERN,
      "resets at 1:30am",
      [],
      "2026-11-01T05:00:00+00:00",
    ],
    [
      "DST fold uses second instant after first passes",
      EASTERN,
      "resets at 1:30am",
      [],
      "2026-11-01T05:45:00+00:00",
    ],
    ["dated DST gap retains fold-zero offset", BASIC, "2026-03-08 02:30 (America/New_York)"],
    [
      "first ISO date supplies offset",
      EASTERN,
      "2026-12-26 9:30+0330 or 2026-12-28T12:00Z (America/New_York)",
    ],
    [
      "later ISO offset does not override first",
      EASTERN,
      "2026-12-26 9:30 or 2026-12-28T12:00Z (America/New_York)",
    ],
  ] as const;
  for (const [name, yaml, msg, flags = [], now = NOW] of cases) {
    await t.test(name, () => {
      const [pySb, tsSb] = [makeSandbox(yaml), makeSandbox(yaml)];
      try {
        const argv = ["claude", msg, ...flags, "--run-id", "real-host", "--repo", "demo"];
        for (let attempt = 0; attempt < 2; attempt++) {
          const py = runPython(pySb, argv, now);
          const { result: ts } = runInWriteScope(() =>
            runExhaust([...argv, "--assets", tsSb.assets, "--now", now], makeEnv(tsSb)),
          );
          assert.equal(ts.status, "handled", JSON.stringify(ts));
          assert.equal(ts.exitCode, py.exitCode);
          assert.equal(ts.stdout, py.stdout);
          assert.equal(ts.stderr, py.stderr);
          assert.equal(readFileSync(tsSb.assets, "utf8"), py.assetsBytes);
          const tsRows = existsSync(tsSb.ledger)
            ? readFileSync(tsSb.ledger, "utf8")
                .trim()
                .split("\n")
                .map((row) => JSON.parse(row) as Record<string, unknown>)
            : [];
          assert.deepEqual(tsRows.map(normRow), py.ledgerRows.map(normRow));
        }
      } finally {
        pySb.cleanup();
        tsSb.cleanup();
      }
    });
  }
});

await test("capacity defers on an unsupported or busy ledger before writing", async (t) => {
  for (const busy of [false, true]) {
    await t.test(busy ? "exclusive writer lock" : "bare CR ledger", () => {
      const sb = makeSandbox(CUSTOM);
      const bytes = busy ? "{}\n" : "{}\r";
      const lockPath = sb.ledger + ".write.lock.sqlite";
      const db = busy ? new DatabaseSync(lockPath) : undefined;
      try {
        db?.exec("BEGIN EXCLUSIVE");
        writeFileSync(sb.ledger, bytes);
        const { result, guard } = runInWriteScope(() =>
          runExhaust(
            [
              "claude",
              "temporarily saturated",
              "--model",
              "claude-sonnet-5-5",
              "--run-id",
              "blocked",
              "--repo",
              "demo",
              "--now",
              NOW,
            ],
            makeEnv(sb),
          ),
        );
        assert.equal(result.status, "defer", JSON.stringify(result));
        assert.equal(
          result.reason,
          busy ? "ledger lock is unusable or busy" : "ledger has carriage returns",
        );
        assert.equal(guard, undefined);
        assert.equal(readFileSync(sb.assets, "utf8"), CUSTOM);
        assert.equal(readFileSync(sb.ledger, "utf8"), bytes);
        assert.equal(existsSync(lockPath), busy);
      } finally {
        db?.close();
        sb.cleanup();
      }
    });
  }
});

await test("unsafe integral sample refuses without writing the temporary annotation", () => {
  const yaml = SAMPLED.replace("used_percent: 95.0", "used_percent: 1000000000000000000000.0");
  const sb = makeSandbox(yaml);
  try {
    const { result, guard } = runInWriteScope(() =>
      runExhaust(
        ["claude", "resets in 2h", "--run-id", "unsafe", "--repo", "demo", "--now", NOW],
        makeEnv(sb),
      ),
    );
    assert.deepEqual(result, {
      status: "handled",
      exitCode: 1,
      stdout:
        "error: unsupported exhaust input\naction: correct the exhaust arguments or assets and rerun exhaust; nothing was recorded\n",
      stderr: "",
    });
    assert.equal(guard, undefined);
    assert.equal(readFileSync(sb.assets, "utf8"), yaml);
    assert.equal(existsSync(sb.ledger), false);
    assert.equal(existsSync(assetsLockPath(sb.assets)), false);
  } finally {
    sb.cleanup();
  }
});
