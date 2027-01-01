// Differential and regression tests (F1-F9) for K5 native `exhaust` writer (#618).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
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

import { PROCESS_HANG_TIMEOUT_MS } from "../../../tooling/process-timeout.fixture.ts";
import { resetWrite, writeGuard } from "../../slice-router/wrote.ts";
import { runExhaust, type ExhaustEnv } from "./entry-k5.ts";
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

function runPython(sb: Sandbox, argv: readonly string[], harness?: string) {
  const res = spawnSync(
    "python3",
    [ORCH_PY, "exhaust", ...argv, "--assets", sb.assets, "--now", NOW],
    {
      cwd: sb.root,
      encoding: "utf8",
      timeout: PROCESS_HANG_TIMEOUT_MS,
      env: {
        HOME: sb.home,
        AO_ENGINE: "python",
        AGENT_ORCHESTRATION_HARNESS: harness,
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

await test("exhaust records unknown when the checkout has no reliable name", () => {
  const sandbox = () => {
    const box = makeSandbox(BASIC);
    const root = join(box.root, "wt-scratch");
    mkdirSync(root);
    return { ...box, root };
  };
  const py = sandbox();
  const ts = sandbox();
  try {
    const argv = ["claude", "resets in 2h", "--run-id", "unnamed"];
    const oracle = runPython(py, argv);
    const { result } = runInWriteScope(() =>
      runExhaust([...argv, "--assets", ts.assets, "--now", NOW], makeEnv(ts)),
    );
    assert.equal(result.status, "handled");
    assert.equal(result.exitCode, oracle.exitCode);
    assert.equal(result.stdout, oracle.stdout);
    assert.equal(result.stderr, oracle.stderr);
    const row = JSON.parse(readFileSync(ts.ledger, "utf8")) as Record<string, unknown>;
    assert.equal(row.repo, "unknown");
    assert.deepEqual(normRow(row), normRow(oracle.ledgerRows[0] ?? {}));
  } finally {
    py.cleanup();
    ts.cleanup();
  }
});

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
    ...[".hidden", "o/.hidden", "o/a b", "a".repeat(81)].map((repo) => ({
      name: `selection with explicit repo ${repo}`,
      yaml: BASIC,
      argv: [
        "claude",
        "resets in 1h",
        "--self",
        "--coordination",
        "1",
        "--available",
        "codex:gpt-5",
        "--repo",
        repo,
        "--run-id",
        "selection",
      ],
    })),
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
      assert.equal(ts.stderr, py.stderr, tc.name);
      assert.equal(readFileSync(tsSb.assets, "utf8"), py.assetsBytes, tc.name);
      if (py.exitCode === 1) {
        assert.equal(guard, undefined, tc.name);
        assert.equal(hasLock(join(tsSb.home, ".config", "agent-orchestration")), false);
      } else {
        const tsRows = readFileSync(tsSb.ledger, "utf8")
          .trim()
          .split("\n")
          .map((l) => JSON.parse(l) as Record<string, unknown>);
        assert.deepEqual(tsRows.map(normRow), py.ledgerRows.map(normRow), tc.name);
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

for (const name of ["Route", "CODEX", "unknown", "cx"]) {
  await test(`exhaust resolves provider ${name} through the harness before editing`, () => {
    const yaml = BASIC.replace("[cx]", "{t3: [route], other: [cx]}");
    const py = makeSandbox(yaml);
    const ts = makeSandbox(yaml);
    try {
      const argv = [name, "limit", "--run-id", "scope", "--repo", "demo"];
      const expected = runPython(py, argv, "t3");
      const actual = runExhaust(
        [...argv, "--now", NOW],
        makeEnv(ts, { AGENT_ORCHESTRATION_HARNESS: "t3" }),
      );
      assert.deepEqual(actual, {
        status: "handled",
        exitCode: expected.exitCode,
        stdout: expected.stdout,
        stderr: expected.stderr,
      });
      assert.equal(readFileSync(ts.assets, "utf8"), expected.assetsBytes);
      assert.deepEqual(
        normRow(JSON.parse(readFileSync(ts.ledger, "utf8")) as Record<string, unknown>),
        normRow(expected.ledgerRows[0] ?? {}),
      );
    } finally {
      py.cleanup();
      ts.cleanup();
    }
  });
}

await test("exhaust refuses an ambiguous scope before locking", () => {
  const yaml = BASIC.replace("[cx]", "{t3: [Claude]}");
  const sb = makeSandbox(yaml);
  try {
    const result = runExhaust(
      ["claude", "limit", "--now", NOW],
      makeEnv(sb, { T3CODE_THREAD_ID: "t" }),
    );
    assert.equal(result.status, "defer");
    assert.equal(readFileSync(sb.assets, "utf8"), yaml);
    assert.equal(hasLock(join(sb.home, ".config/agent-orchestration")), false);
    assert.equal(existsSync(sb.ledger), false);
  } finally {
    sb.cleanup();
  }
});

await test("a route shared across scopes needs a harness before exhaust can write", () => {
  const yaml = BASIC.replace(
    "    note_keep:",
    "    aliases: {other: route}\n    note_keep:",
  ).replace("[cx]", "{t3: Route}");
  const py = makeSandbox(yaml);
  const ts = makeSandbox(yaml);
  try {
    const argv = ["route", "limit", "--run-id", "scope", "--repo", "demo"];
    const oracle = runPython(py, argv);
    assert.equal(oracle.exitCode, 1);
    assert.ok(oracle.stdout.includes("--harness"));
    const result = runExhaust([...argv, "--now", NOW], makeEnv(ts));
    assert.deepEqual(result, { status: "defer", reason: "unscoped provider alias" });
    assert.equal(readFileSync(ts.assets, "utf8"), yaml);
    assert.equal(hasLock(join(ts.home, ".config/agent-orchestration")), false);
    assert.equal(existsSync(ts.ledger), false);
  } finally {
    py.cleanup();
    ts.cleanup();
  }
});
