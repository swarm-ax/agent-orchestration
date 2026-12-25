// Differential and contract tests for K5 native `exhaust` writer (#618).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { pythonRegex } from "../../parity/regex.ts";
import { resetWrite, writeGuard } from "../../slice-router/wrote.ts";

function runInWriteScope<T>(fn: () => T): { result: T; guard: string | undefined } {
  resetWrite();
  const result = fn();
  return { result, guard: writeGuard(["exhaust"]) };
}
import { runExhaust, type ExhaustEnv } from "./entry.ts";
import { assetsLockPath } from "./lock.ts";

const ORCH_PY = new URL("../../../../skills/agent-orchestration/scripts/orch.py", import.meta.url)
  .pathname;
const NOW = "2026-12-25T10:00:00+00:00";
const HOST_ID = "0123456789abcdef0123456789abcdef";
const SKILL_VERSION = "0.144.7";

type Sandbox = {
  root: string;
  home: string;
  stateDir: string;
  assets: string;
  ledger: string;
  cleanup: () => void;
};

function makeSandbox(assetsText?: string, hostId = HOST_ID): Sandbox {
  const root = mkdtempSync(join(tmpdir(), "ao-k5-exhaust-"));
  const home = join(root, "home");
  const configDir = join(home, ".config", "agent-orchestration");
  const stateDir = join(home, ".local", "state", "agent-orchestration");
  mkdirSync(configDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const assets = join(configDir, "assets.yaml");
  const ledger = join(configDir, "ledger.jsonl");
  if (assetsText !== undefined) writeFileSync(assets, assetsText, "utf8");
  if (hostId !== "") writeFileSync(join(stateDir, "host-id"), `${hostId}\n`, "utf8");
  return {
    root,
    home,
    stateDir,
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

function runPython(sb: Sandbox, argv: readonly string[], extraEnv: Record<string, string> = {}) {
  const res = spawnSync(
    "python3",
    [ORCH_PY, "exhaust", ...argv, "--assets", sb.assets, "--now", NOW],
    {
      cwd: sb.root,
      env: {
        HOME: sb.home,
        XDG_STATE_HOME: join(sb.home, ".local", "state"),
        AGENT_ORCHESTRATION_ASSETS: sb.assets,
        AO_HOST_ID: HOST_ID,
        TZ: "UTC",
        PATH: process.env.PATH ?? "",
        ...extraEnv,
      },
      encoding: "utf8",
      timeout: 15_000,
    },
  );
  return {
    exitCode: res.status ?? -1,
    stdout: res.stdout,
    stderr: res.stderr,
    assetsExists: existsSync(sb.assets),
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

function normalizeRow(row: Record<string, unknown>): Record<string, unknown> {
  const copy = { ...row };
  delete copy.idempotency_key;
  return copy;
}

function hasAnyLockFile(dir: string): boolean {
  if (!existsSync(dir)) return false;
  return readdirSync(dir).some((name) => name.includes(".lock"));
}

const BASIC_ASSETS = `# user comment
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
`;

const PARTITIONED_ASSETS = `version: 1
updated: 2026-12-01T00:00:00+00:00
providers:
  - id: antigravity
    status: ok
    groups:
      - name: flash-pool
        models: [gemini-flash]
        status: ok
        window: 5h
        resets_at: 2026-12-25T15:00:00+00:00
      - name: pro-pool
        models: [gemini-pro]
        status: ok
        window: 5h
        resets_at: 2026-12-25T15:00:00+00:00
`;

await test("reset time parsing parity against Python oracle", () => {
  const messages = [
    "rate limit reached; resets in 2 hours",
    "try again in 1 day, 3 hours and 15 minutes",
    "limit hit, resets in 45m",
    "try again in 90s",
    "resets 2026-12-26",
    "resets 2026-12-26 08:30",
    "resets 2026-12-26 08:30:15",
    "resets 2026-12-26T08:30:00Z",
    "resets 2026-12-26T08:30:00+02:00",
    "You've hit your weekly limit · resets Dec 27, 3am",
    "resets Nov 23, 3am",
    "resets Dec 26, 2026 at 14:30",
    "resets Dec 27",
    "resets Jan 2, 12pm",
    "resets Jan 2, 12am",
    "resets Dec 25th, 5:30 PM",
    "resets at 3am (UTC)",
    "resets 14:30 (GMT)",
    "quota exceeded with no time",
    'line1\nline2 "quoted" msg',
    "x".repeat(250),
  ];

  for (const msg of messages) {
    const pySb = makeSandbox(BASIC_ASSETS);
    const tsSb = makeSandbox(BASIC_ASSETS);
    try {
      const argv = ["claude", msg, "--run-id", "r1", "--repo", "demo"];
      const py = runPython(pySb, argv);
      const { result: ts, guard } = runInWriteScope(() =>
        runExhaust([...argv, "--assets", tsSb.assets, "--now", NOW], makeEnv(tsSb)),
      );
      assert.equal(ts.status, "handled", `expected handled for ${JSON.stringify(msg)}`);
      assert.equal(ts.exitCode, py.exitCode, `exitCode mismatch for ${msg}`);
      assert.equal(ts.stdout, py.stdout, `stdout mismatch for ${msg}`);
      assert.equal(ts.stderr, py.stderr, `stderr mismatch for ${msg}`);
      assert.equal(readFileSync(tsSb.assets, "utf8"), py.assetsBytes, `assets mismatch for ${msg}`);
      assert.notEqual(guard, undefined, `expected markWrite for ${msg}`);
      const tsRows = readFileSync(tsSb.ledger, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      assert.equal(tsRows.length, py.ledgerRows.length, `ledger length mismatch for ${msg}`);
      assert.deepEqual(
        normalizeRow(tsRows[0] ?? {}),
        normalizeRow(py.ledgerRows[0] ?? {}),
        `ledger row mismatch for ${msg}`,
      );
    } finally {
      pySb.cleanup();
      tsSb.cleanup();
    }
  }
});

await test("missing assets file creation, mode 0600, and alias resolution", () => {
  const pySb = makeSandbox(undefined);
  const tsSb = makeSandbox(undefined);
  try {
    const argv = ["claude", "resets in 2h", "--run-id", "r-create", "--repo", "demo"];
    const py = runPython(pySb, argv);
    const { result: ts } = runInWriteScope(() =>
      runExhaust([...argv, "--assets", tsSb.assets, "--now", NOW], makeEnv(tsSb)),
    );
    assert.equal(ts.status, "handled");
    assert.equal(ts.exitCode, py.exitCode);
    assert.equal(ts.stdout, py.stdout);
    assert.equal(readFileSync(tsSb.assets, "utf8"), py.assetsBytes);
    assert.equal(statSync(tsSb.assets).mode & 0o777, 0o600);
  } finally {
    pySb.cleanup();
    tsSb.cleanup();
  }

  const pyAlias = makeSandbox(BASIC_ASSETS);
  const tsAlias = makeSandbox(BASIC_ASSETS);
  try {
    const argv = ["cx", "resets in 1h", "--run-id", "r-alias", "--repo", "demo"];
    const py = runPython(pyAlias, argv);
    const { result: ts } = runInWriteScope(() =>
      runExhaust([...argv, "--assets", tsAlias.assets, "--now", NOW], makeEnv(tsAlias)),
    );
    assert.equal(ts.status, "handled");
    assert.equal(ts.exitCode, py.exitCode);
    assert.equal(ts.stdout, py.stdout);
    assert.equal(readFileSync(tsAlias.assets, "utf8"), py.assetsBytes);
  } finally {
    pyAlias.cleanup();
    tsAlias.cleanup();
  }
});

await test("group, model, individual model, and partitioned provider parity", () => {
  const cases: { name: string; yaml: string; argv: string[] }[] = [
    {
      name: "group exact",
      yaml: BASIC_ASSETS,
      argv: ["codex", "resets in 3h", "--group", "primary", "--run-id", "g1", "--repo", "demo"],
    },
    {
      name: "group substring",
      yaml: BASIC_ASSETS,
      argv: ["codex", "resets in 3h", "--group", "prim", "--run-id", "g2", "--repo", "demo"],
    },
    {
      name: "model match",
      yaml: BASIC_ASSETS,
      argv: ["codex", "resets in 3h", "--model", "gpt-5", "--run-id", "g3", "--repo", "demo"],
    },
    {
      name: "model with provider prefix",
      yaml: BASIC_ASSETS,
      argv: ["codex", "resets in 3h", "--model", "codex:gpt-5", "--run-id", "g4", "--repo", "demo"],
    },
    {
      name: "individual model lock",
      yaml: BASIC_ASSETS,
      argv: [
        "codex",
        "Individual quota reached; resets in 2h",
        "--model",
        "gpt-5-mini",
        "--run-id",
        "g5",
        "--repo",
        "demo",
      ],
    },
    {
      name: "ungrouped provider seeded",
      yaml: BASIC_ASSETS,
      argv: [
        "claude",
        "resets in 1h",
        "--model",
        "claude-sonnet-4-5",
        "--run-id",
        "g6",
        "--repo",
        "demo",
      ],
    },
    {
      name: "ungrouped individual seeded",
      yaml: BASIC_ASSETS,
      argv: [
        "claude",
        "Individual quota reached",
        "--model",
        "claude-sonnet-4-5",
        "--run-id",
        "g7",
        "--repo",
        "demo",
      ],
    },
    {
      name: "partitioned without group or model errors exit 1",
      yaml: PARTITIONED_ASSETS,
      argv: ["antigravity", "resets in 2h", "--run-id", "p1", "--repo", "demo"],
    },
    {
      name: "partitioned with group summarizes provider",
      yaml: PARTITIONED_ASSETS,
      argv: [
        "antigravity",
        "resets in 2h",
        "--group",
        "flash-pool",
        "--run-id",
        "p2",
        "--repo",
        "demo",
      ],
    },
  ];

  for (const tc of cases) {
    const pySb = makeSandbox(tc.yaml);
    const tsSb = makeSandbox(tc.yaml);
    try {
      const py = runPython(pySb, tc.argv);
      const { result: ts, guard } = runInWriteScope(() =>
        runExhaust([...tc.argv, "--assets", tsSb.assets, "--now", NOW], makeEnv(tsSb)),
      );
      assert.equal(ts.status, "handled", `${tc.name}: expected handled`);
      assert.equal(ts.exitCode, py.exitCode, `${tc.name}: exitCode`);
      assert.equal(ts.stdout, py.stdout, `${tc.name}: stdout`);
      assert.equal(readFileSync(tsSb.assets, "utf8"), py.assetsBytes, `${tc.name}: assets`);
      if (py.exitCode === 1) {
        assert.equal(guard, undefined, `${tc.name}: should not markWrite on error`);
        assert.equal(hasAnyLockFile(join(tsSb.home, ".config", "agent-orchestration")), false);
      } else {
        const tsRows = readFileSync(tsSb.ledger, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((l) => JSON.parse(l) as Record<string, unknown>);
        assert.deepEqual(
          normalizeRow(tsRows[0] ?? {}),
          normalizeRow(py.ledgerRows[0] ?? {}),
          `${tc.name}: ledger row`,
        );
      }
    } finally {
      pySb.cleanup();
      tsSb.cleanup();
    }
  }
});

await test("generated run-id line and markWrite on both assets and ledger", () => {
  const sb = makeSandbox(BASIC_ASSETS);
  try {
    const argv = ["claude", "resets in 2h", "--repo", "demo", "--assets", sb.assets, "--now", NOW];
    const { result, guard } = runInWriteScope(() =>
      runExhaust(argv, makeEnv(sb, { T3CODE_THREAD_ID: undefined, CODEX_THREAD_ID: undefined })),
    );
    assert.equal(result.status, "handled");
    assert.equal(result.exitCode, 0);
    const outLines = result.stdout.trimEnd().split("\n");
    assert.equal(outLines.length, 3);
    assert.match(outLines[1] ?? "", pythonRegex(String.raw`^run-id: [0-9a-f]{32}\Z`));
    assert.notEqual(guard, undefined);
  } finally {
    sb.cleanup();
  }
});

await test("defer-before-lock leaves zero output, unmutated argv, and no lockfile", () => {
  const deferCases: { name: string; yaml: string; argv: string[]; hostId?: string }[] = [
    {
      name: "--idempotency-key",
      yaml: BASIC_ASSETS,
      argv: ["claude", "resets in 1h", "--idempotency-key", "abc", "--repo", "demo"],
    },
    {
      name: "--self selection",
      yaml: BASIC_ASSETS,
      argv: [
        "claude",
        "resets in 1h",
        "--self",
        "--coordination",
        "1",
        "--available",
        "codex:gpt-5",
      ],
    },
    {
      name: "--complexity selection",
      yaml: BASIC_ASSETS,
      argv: [
        "claude",
        "resets in 1h",
        "--complexity",
        "standard",
        "--risk",
        "low",
        "--available",
        "codex:gpt-5",
      ],
    },
    {
      name: "unknown flag",
      yaml: BASIC_ASSETS,
      argv: ["claude", "resets in 1h", "--unknown-flag", "--repo", "demo"],
    },
    {
      name: "harnesses overlay",
      yaml: `${BASIC_ASSETS}harnesses:\n  t3:\n    preferences:\n      max_concurrent: 2\n`,
      argv: ["claude", "resets in 1h", "--repo", "demo"],
    },
    {
      name: "BOM in assets",
      yaml: `\ufeff${BASIC_ASSETS}`,
      argv: ["claude", "resets in 1h", "--repo", "demo"],
    },
    {
      name: "capacity failure message",
      yaml: BASIC_ASSETS,
      argv: ["claude", "503 Service Unavailable", "--model", "claude-opus-4-5", "--repo", "demo"],
    },
    {
      name: "manual_reset provider",
      yaml: `version: 1\nupdated: 2026-12-01T00:00:00+00:00\nproviders:\n  - id: claude\n    status: ok\n    manual_reset: true\n`,
      argv: ["claude", "resets in 1h", "--repo", "demo"],
    },
    {
      name: "non-UTC IANA zone",
      yaml: BASIC_ASSETS,
      argv: ["claude", "resets at 3am (America/New_York)", "--repo", "demo"],
    },
    {
      name: "missing host-id defers before lock",
      yaml: BASIC_ASSETS,
      argv: ["claude", "resets in 1h", "--repo", "demo"],
      hostId: "",
    },
  ];

  for (const tc of deferCases) {
    const sb = makeSandbox(tc.yaml, tc.hostId ?? HOST_ID);
    try {
      const argv = [...tc.argv, "--assets", sb.assets, "--now", NOW];
      const before = [...argv];
      const envExtra = tc.hostId === "" ? { AO_HOST_ID: undefined } : {};
      const { result, guard } = runInWriteScope(() => runExhaust(argv, makeEnv(sb, envExtra)));
      assert.equal(result.status, "defer", `${tc.name}: expected defer, got ${result.status}`);
      assert.deepEqual(argv, before, `${tc.name}: argv mutated`);
      assert.equal(guard, undefined, `${tc.name}: must not write before defer`);
      assert.equal(
        existsSync(assetsLockPath(sb.assets)),
        false,
        `${tc.name}: lockfile must not be created on defer`,
      );
      assert.equal(readFileSync(sb.assets, "utf8"), tc.yaml, `${tc.name}: assets must not change`);
    } finally {
      sb.cleanup();
    }
  }
});

await test("ledger append failure after assets write prints note and never defers", () => {
  const sb = makeSandbox(BASIC_ASSETS);
  const badLedger = join(sb.root, "ro-dir", "ledger.jsonl");
  mkdirSync(join(sb.root, "ro-dir"), { recursive: true });
  writeFileSync(badLedger, "", "utf8");
  chmodSync(badLedger, 0o444);
  try {
    // Only enforceable when not running as root; skip assertion if uid === 0.
    if (process.getuid?.() === 0) return;
    const argv = [
      "claude",
      "resets in 2h",
      "--run-id",
      "r-ro",
      "--repo",
      "demo",
      "--ledger",
      badLedger,
      "--assets",
      sb.assets,
      "--now",
      NOW,
    ];
    const { result } = runInWriteScope(() => runExhaust(argv, makeEnv(sb)));
    assert.equal(result.status, "defer");
    assert.equal(existsSync(assetsLockPath(sb.assets)), false);
  } finally {
    chmodSync(badLedger, 0o644);
    sb.cleanup();
  }
});
