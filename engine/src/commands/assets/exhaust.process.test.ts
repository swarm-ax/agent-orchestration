// Differential and regression tests (F1-F9) for K5 native `exhaust` writer (#618).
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

import { resetWrite, writeGuard } from "../../slice-router/wrote.ts";
import { runExhaust, type ExhaustEnv } from "./entry-k5.ts";
import { assetsLockPath } from "./lock.ts";
import { nodeAssetsFileOps } from "./transaction.ts";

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
const hasLock = (dir: string) =>
  existsSync(dir) && readdirSync(dir).some((n) => n.includes(".lock"));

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

const AG_PROBE = `version: 1
updated: 2026-12-01T00:00:00+00:00
providers:
  - id: custom-ag
    status: exhausted
    probe:
      kind: antigravity
    groups:
      - name: carrier
        models: [m-solo]
        exhausted_models: {m-solo: 2026-12-26T00:00:00+00:00}
      - name: flash-pool
        models: [gemini-flash]
      - name: pro-pool
        models: [gemini-pro]
        status: ok
`;

await test("reset parsing, emoji note cap (F8), and provider byte-parity", () => {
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
    "quota exceeded with no time",
    'line1\nline2 "quoted" msg',
    "x".repeat(250),
    "😀".repeat(205),
  ];
  for (const msg of messages) {
    const [pySb, tsSb] = [makeSandbox(BASIC), makeSandbox(BASIC)];
    try {
      const argv = ["claude", msg, "--run-id", "r1", "--repo", "demo"];
      const py = runPython(pySb, argv);
      const { result: ts, guard } = runInWriteScope(() =>
        runExhaust([...argv, "--assets", tsSb.assets, "--now", NOW], makeEnv(tsSb)),
      );
      assert.equal(ts.status, "handled", JSON.stringify(msg));
      assert.equal(ts.exitCode, py.exitCode, msg);
      assert.equal(ts.stdout, py.stdout, msg);
      assert.equal(ts.stderr, py.stderr, msg);
      assert.equal(readFileSync(tsSb.assets, "utf8"), py.assetsBytes, msg);
      assert.notEqual(guard, undefined);
      const tsRows = readFileSync(tsSb.ledger, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      assert.deepEqual(normRow(tsRows[0] ?? {}), normRow(py.ledgerRows[0] ?? {}));
    } finally {
      pySb.cleanup();
      tsSb.cleanup();
    }
  }
});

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
const CUSTOM = `${BASIC}preferences:\n  capacity:\n    patterns: [temporarily saturated, STRASSE]\n    backoff_minutes: [3, 9]\n`;
const EASTERN = `${BASIC}preferences:\n  quota_reset_timezone: America/New_York\n`;

await test("real-host exhaust forms match Python output, assets bytes, and ledger rows", async (t) => {
  const cases = [
    ["sampled windows confirmed", SAMPLED, "resets in 2h"],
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
                .map((row) => JSON.parse(row))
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

await test("missing assets creation (0600) and alias resolution", () => {
  const [pySb, tsSb] = [makeSandbox(undefined), makeSandbox(undefined)];
  try {
    const argv = ["claude", "resets in 2h", "--run-id", "r-create", "--repo", "demo"];
    const py = runPython(pySb, argv);
    const { result: ts } = runInWriteScope(() =>
      runExhaust([...argv, "--assets", tsSb.assets, "--now", NOW], makeEnv(tsSb)),
    );
    assert.equal(ts.status, "handled");
    assert.equal(ts.stdout, py.stdout);
    assert.equal(readFileSync(tsSb.assets, "utf8"), py.assetsBytes);
    assert.equal(statSync(tsSb.assets).mode & 0o777, 0o600);
  } finally {
    pySb.cleanup();
    tsSb.cleanup();
  }
  const [pyA, tsA] = [makeSandbox(BASIC), makeSandbox(BASIC)];
  try {
    const argv = ["cx", "resets in 1h", "--run-id", "r-alias", "--repo", "demo"];
    const py = runPython(pyA, argv);
    const { result: ts } = runInWriteScope(() =>
      runExhaust([...argv, "--assets", tsA.assets, "--now", NOW], makeEnv(tsA)),
    );
    assert.equal(ts.status, "handled");
    assert.equal(ts.stdout, py.stdout);
    assert.equal(readFileSync(tsA.assets, "utf8"), py.assetsBytes);
  } finally {
    pyA.cleanup();
    tsA.cleanup();
  }
});

await test("group exact/substring, F2 carrier exclusion & ok default, F5 probe.kind", () => {
  const cases = [
    {
      name: "group exact",
      yaml: BASIC,
      argv: ["codex", "resets in 3h", "--group", "primary", "--run-id", "g1", "--repo", "demo"],
    },
    {
      name: "group substring",
      yaml: BASIC,
      argv: ["codex", "resets in 3h", "--group", "prim", "--run-id", "g2", "--repo", "demo"],
    },
    {
      name: "F5 probe.kind antigravity rejects without group",
      yaml: AG_PROBE,
      argv: ["custom-ag", "resets in 2h", "--run-id", "p1", "--repo", "demo"],
    },
    {
      name: "F2 excludes lock carrier and defaults missing status to ok",
      yaml: AG_PROBE,
      argv: [
        "custom-ag",
        "resets in 2h",
        "--group",
        "pro-pool",
        "--run-id",
        "p2",
        "--repo",
        "demo",
      ],
    },
  ];
  for (const tc of cases) {
    const [pySb, tsSb] = [makeSandbox(tc.yaml), makeSandbox(tc.yaml)];
    try {
      const py = runPython(pySb, tc.argv);
      const { result: ts, guard } = runInWriteScope(() =>
        runExhaust([...tc.argv, "--assets", tsSb.assets, "--now", NOW], makeEnv(tsSb)),
      );
      assert.equal(ts.status, "handled", tc.name);
      assert.equal(ts.exitCode, py.exitCode, tc.name);
      assert.equal(ts.stdout, py.stdout, tc.name);
      assert.equal(readFileSync(tsSb.assets, "utf8"), py.assetsBytes, tc.name);
      if (py.exitCode === 1) {
        assert.equal(guard, undefined, tc.name);
        assert.equal(hasLock(join(tsSb.home, ".config", "agent-orchestration")), false);
      } else {
        const tsRows = readFileSync(tsSb.ledger, "utf8")
          .trim()
          .split("\n")
          .map((l) => JSON.parse(l) as Record<string, unknown>);
        assert.deepEqual(normRow(tsRows[0] ?? {}), normRow(py.ledgerRows[0] ?? {}), tc.name);
      }
    } finally {
      pySb.cleanup();
      tsSb.cleanup();
    }
  }
});

await test("F1 recomputes plan inside lock K so concurrent group writes both survive", () => {
  const sb = makeSandbox(BASIC);
  try {
    const baseOps = nodeAssetsFileOps();
    let injected = false;
    const ops = {
      ...baseOps,
      lstat: (path: string) => {
        if (!injected && path === sb.assets) {
          injected = true;
          // Another writer exhausts `secondary` after our preflight and right before we take lock K.
          const r = runExhaust(
            [
              "codex",
              "resets in 4h",
              "--group",
              "secondary",
              "--run-id",
              "c2",
              "--repo",
              "demo",
              "--assets",
              sb.assets,
              "--now",
              NOW,
            ],
            makeEnv(sb),
          );
          assert.equal(r.status, "handled");
          assert.equal(r.exitCode, 0);
        }
        return baseOps.lstat(path);
      },
    };
    const res = runExhaust(
      [
        "codex",
        "resets in 2h",
        "--group",
        "primary",
        "--run-id",
        "c1",
        "--repo",
        "demo",
        "--assets",
        sb.assets,
        "--now",
        NOW,
      ],
      makeEnv(sb),
      { ops },
    );
    assert.equal(res.status, "handled");
    assert.equal(res.exitCode, 0);
    const out = readFileSync(sb.assets, "utf8");
    assert.equal(out.includes("2026-12-25T12:00:00+00:00"), true);
    assert.equal(out.includes("2026-12-25T14:00:00+00:00"), true);
  } finally {
    sb.cleanup();
  }
});

await test("F1 returns handled(1) without writing if file turns deferred under lock", () => {
  const sb = makeSandbox(BASIC);
  try {
    const baseOps = nodeAssetsFileOps();
    let injected = false;
    const mutated = `${BASIC}harnesses:\n  t3:\n    preferences:\n      max_concurrent: 1\n`;
    const ops = {
      ...baseOps,
      readFile: (path: string) => {
        if (!injected && path === sb.assets) {
          injected = true;
          writeFileSync(sb.assets, mutated, "utf8");
        }
        return baseOps.readFile(path);
      },
    };
    const { result } = runInWriteScope(() =>
      runExhaust(
        [
          "claude",
          "resets in 2h",
          "--run-id",
          "r-race",
          "--repo",
          "demo",
          "--assets",
          sb.assets,
          "--now",
          NOW,
        ],
        makeEnv(sb),
        { ops },
      ),
    );
    assert.equal(result.status, "handled");
    assert.equal(result.exitCode, 1);
    assert.equal(
      result.stdout.startsWith("action: assets changed during write; rerun "),
      true,
      result.stdout,
    );
    assert.equal(readFileSync(sb.assets, "utf8"), mutated);
    assert.equal(existsSync(sb.ledger), false);
  } finally {
    sb.cleanup();
  }
});

await test("generated run-id line and markWrite", () => {
  const sb = makeSandbox(BASIC);
  try {
    const { result, guard } = runInWriteScope(() =>
      runExhaust(
        ["claude", "resets in 2h", "--repo", "demo", "--assets", sb.assets, "--now", NOW],
        makeEnv(sb, { T3CODE_THREAD_ID: undefined, CODEX_THREAD_ID: undefined }),
      ),
    );
    assert.equal(result.status, "handled");
    assert.equal(result.exitCode, 0);
    const line = result.stdout.trimEnd().split("\n")[1] ?? "";
    assert.equal(line.startsWith("run-id: ") && line.length === 40, true);
    assert.notEqual(guard, undefined);
  } finally {
    sb.cleanup();
  }
});

await test("defer-before-lock (F6, F8, layout, selection, host-id)", () => {
  const cases: { name: string; yaml: string; argv: string[]; hostId?: string }[] = [
    {
      name: "--idempotency-key",
      yaml: BASIC,
      argv: ["claude", "resets in 1h", "--idempotency-key", "abc", "--repo", "demo"],
    },
    {
      name: "--self selection",
      yaml: BASIC,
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
      name: "--group model-name fallback (F4)",
      yaml: BASIC,
      argv: ["codex", "resets in 1h", "--group", "gpt-5", "--repo", "demo"],
    },
    {
      name: "--model empty (F8)",
      yaml: BASIC,
      argv: ["claude", "resets in 1h", "--model", "", "--repo", "demo"],
    },
    {
      name: "--group empty (F8)",
      yaml: BASIC,
      argv: ["claude", "resets in 1h", "--group", "", "--repo", "demo"],
    },
    {
      name: "provider trailing space (F8)",
      yaml: BASIC,
      argv: ["claude ", "resets in 1h", "--repo", "demo"],
    },
    {
      name: "non-ASCII digit (F8)",
      yaml: BASIC,
      argv: ["claude", "resets in \u0664h", "--repo", "demo"],
    },
    { name: "F6 10:70", yaml: BASIC, argv: ["claude", "2026-12-26 10:70", "--repo", "demo"] },
    { name: "F6 10:00:75", yaml: BASIC, argv: ["claude", "2026-12-26 10:00:75", "--repo", "demo"] },
    { name: "F6 Jan 2 10:99", yaml: BASIC, argv: ["claude", "Jan 2 10:99", "--repo", "demo"] },
    {
      name: "F6 +99:00",
      yaml: BASIC,
      argv: ["claude", "2026-12-26T10:00:00+99:00", "--repo", "demo"],
    },
    {
      name: "F6 huge relative",
      yaml: BASIC,
      argv: ["claude", "resets in 999999999999d", "--repo", "demo"],
    },
    {
      name: "harnesses overlay",
      yaml: `${BASIC}harnesses:\n  t3:\n    preferences:\n      max_concurrent: 2\n`,
      argv: ["claude", "resets in 1h", "--repo", "demo"],
    },
    {
      name: "BOM in assets",
      yaml: `\ufeff${BASIC}`,
      argv: ["claude", "resets in 1h", "--repo", "demo"],
    },
    {
      name: "invalid host-id",
      yaml: BASIC,
      argv: ["claude", "resets in 1h", "--repo", "demo"],
      hostId: "bad host id",
    },
  ];
  for (const tc of cases) {
    const sb = makeSandbox(tc.yaml, tc.hostId ?? HOST_ID);
    try {
      const argv = [...tc.argv, "--assets", sb.assets, "--now", NOW];
      const before = [...argv];
      const extra = tc.hostId === "bad host id" ? { AO_HOST_ID: undefined } : {};
      const { result, guard } = runInWriteScope(() => runExhaust(argv, makeEnv(sb, extra)));
      assert.equal(result.status, "defer", `${tc.name}: got ${result.status}`);
      assert.deepEqual(argv, before, tc.name);
      assert.equal(guard, undefined, tc.name);
      assert.equal(existsSync(assetsLockPath(sb.assets)), false, tc.name);
      assert.equal(readFileSync(sb.assets, "utf8"), tc.yaml, tc.name);
    } finally {
      sb.cleanup();
    }
  }
});

await test("read-only ledger defers before lock K", () => {
  if (process.getuid?.() === 0) return;
  const sb = makeSandbox(BASIC);
  const bad = join(sb.root, "ro", "ledger.jsonl");
  mkdirSync(join(sb.root, "ro"), { recursive: true });
  writeFileSync(bad, "", "utf8");
  chmodSync(bad, 0o444);
  try {
    const { result } = runInWriteScope(() =>
      runExhaust(
        [
          "claude",
          "resets in 2h",
          "--run-id",
          "ro",
          "--repo",
          "demo",
          "--ledger",
          bad,
          "--assets",
          sb.assets,
          "--now",
          NOW,
        ],
        makeEnv(sb),
      ),
    );
    assert.equal(result.status, "defer");
    assert.equal(existsSync(assetsLockPath(sb.assets)), false);
  } finally {
    chmodSync(bad, 0o644);
    sb.cleanup();
  }
});
