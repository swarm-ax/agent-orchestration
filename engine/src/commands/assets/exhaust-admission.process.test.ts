// Admission and fail-closed tests for the native exhaust writer (#618).
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { resetWrite, writeGuard } from "../../slice-router/wrote.ts";
import { runExhaust, type ExhaustEnv } from "./entry-k5.ts";
import { assetsLockPath } from "./lock.ts";
import { nodeAssetsFileOps } from "./transaction.ts";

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

await test("F1 returns handled(1) without writing if file turns deferred under lock", () => {
  const sb = makeSandbox(BASIC);
  try {
    const baseOps = nodeAssetsFileOps();
    let injected = false;
    const mutated = `${BASIC}preferences:\n  anchor: &a 1\n`;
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

await test("Row 4: under-lock injection of harnesses.t3.preferences.ledger.repo_aliases retries without writing", () => {
  const mutated = `${BASIC}harnesses:\n  t3:\n    preferences:\n      ledger:\n        repo_aliases: {demo: canonical-demo}\n`;
  for (const [label, extra] of [
    ["active-t3", { AGENT_ORCHESTRATION_HARNESS: "t3" }],
    ["unset-harness", {}],
  ] as const) {
    const sb = makeSandbox(BASIC);
    try {
      const baseOps = nodeAssetsFileOps();
      let injected = false;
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
      const { result, guard } = runInWriteScope(() =>
        runExhaust(
          [
            "claude",
            "resets in 2h",
            "--run-id",
            `r4-${label}`,
            "--repo",
            "demo",
            "--assets",
            sb.assets,
            "--now",
            NOW,
          ],
          makeEnv(sb, extra),
          { ops },
        ),
      );
      assert.equal(guard, undefined, label);
      assert.equal(result.status, "handled", label);
      assert.equal(result.exitCode, 1, `${label}: ${result.stdout}`);
      assert.equal(
        result.stdout.startsWith("action: assets changed during write; rerun "),
        true,
        `${label}: ${result.stdout}`,
      );
      assert.equal(readFileSync(sb.assets, "utf8"), mutated, label);
      assert.equal(existsSync(sb.ledger), false, label);
    } finally {
      sb.cleanup();
    }
  }
});

await test("Row 4b: under-lock active harness scope mutation retries without writing", () => {
  const base = `${BASIC.replace("    aliases: [cx]\n", "")}harnesses:\n  t3:\n    preferences:\n      relative_reset_lag_minutes: 1\n`;
  for (const [label, mutated] of [
    ["lag-changed", base.replace("relative_reset_lag_minutes: 1", "relative_reset_lag_minutes: 2")],
    ["max-concurrent-added", `${base}      max_concurrent: 1\n`],
  ] as const) {
    const sb = makeSandbox(base);
    try {
      const baseOps = nodeAssetsFileOps();
      let injected = false;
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
      const { result, guard } = runInWriteScope(() =>
        runExhaust(
          [
            "claude",
            "resets in 2h",
            "--run-id",
            `r4b-${label}`,
            "--repo",
            "demo",
            "--assets",
            sb.assets,
            "--now",
            NOW,
          ],
          makeEnv(sb, { AGENT_ORCHESTRATION_HARNESS: "t3" }),
          { ops },
        ),
      );
      assert.equal(guard, undefined, label);
      assert.equal(result.status, "handled", label);
      assert.equal(result.exitCode, 1, `${label}: ${result.stdout}`);
      assert.equal(
        result.stdout.startsWith("action: assets changed during write; rerun "),
        true,
        label,
      );
      assert.equal(readFileSync(sb.assets, "utf8"), mutated, label);
      assert.equal(existsSync(sb.ledger), false, label);
    } finally {
      sb.cleanup();
    }
  }
});

await test("R2: under-lock root preferences.ledger.repo_aliases injection or edit retries without writing", () => {
  const noAlias = BASIC.replace("    aliases: [cx]\n", "");
  const stableBase = `${noAlias}harnesses:\n  t3:\n    preferences:\n      relative_reset_lag_minutes: 1\n`;
  const withRootAlias = `${stableBase}preferences:\n  ledger:\n    repo_aliases: {demo: canonical-demo}\n`;
  // Without harnesses overlay, mutating existing root repo_aliases avoids unowned host/assets.ts:99.
  const rootOnly = `${noAlias}preferences:\n  ledger:\n    repo_aliases: {demo: canonical-demo}\n`;
  const changedRootOnly = rootOnly.replace("canonical-demo", "other-demo");
  for (const [label, initial, mutated] of [
    ["inject-root-repo-alias", stableBase, withRootAlias],
    ["mutate-root-repo-alias", rootOnly, changedRootOnly],
  ] as const) {
    const sb = makeSandbox(initial);
    try {
      const baseOps = nodeAssetsFileOps();
      let injected = false;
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
      const { result, guard } = runInWriteScope(() =>
        runExhaust(
          [
            "claude",
            "resets in 2h",
            "--run-id",
            `r2-${label}`,
            "--repo",
            "demo",
            "--assets",
            sb.assets,
            "--now",
            NOW,
          ],
          makeEnv(sb, { AGENT_ORCHESTRATION_HARNESS: "t3" }),
          { ops },
        ),
      );
      assert.equal(guard, undefined, label);
      assert.equal(result.status, "handled", label);
      assert.equal(result.exitCode, 1, `${label}: ${result.stdout}`);
      assert.equal(
        result.stdout.startsWith("action: assets changed during write; rerun "),
        true,
        `${label}: ${result.stdout}`,
      );
      assert.equal(readFileSync(sb.assets, "utf8"), mutated, label);
      assert.equal(existsSync(sb.ledger), false, label);
    } finally {
      sb.cleanup();
    }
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
      name: "selection with an explicit repo outside the plain-name grammar",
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
        ".hidden",
      ],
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

await test("routing deferral under the assets lock returns an explicit retry", () => {
  const yaml = BASIC.replace("    aliases: [cx]\n", "");
  const sb = makeSandbox(yaml);
  const concurrentRow = '{"event":"unsupported-test-event"}\n';
  try {
    const base = nodeAssetsFileOps();
    const ops = {
      ...base,
      readFile: (path: string) => {
        if (path === sb.assets) writeFileSync(sb.ledger, concurrentRow);
        return base.readFile(path);
      },
    };
    const { result, guard } = runInWriteScope(() =>
      runExhaust(
        [
          "claude",
          "resets in 1h",
          "--complexity",
          "trivial",
          "--risk",
          "low",
          "--available",
          "codex:gpt-6-2-sol",
          "--now",
          NOW,
          "--run-id",
          "test",
          "--repo",
          "demo",
        ],
        makeEnv(sb),
        { ops },
      ),
    );
    assert.equal(result.status, "handled", JSON.stringify(result));
    assert.equal(result.exitCode, 1);
    assert.equal(result.stdout.startsWith("action: assets changed during write"), true);
    assert.equal(guard, undefined);
    assert.equal(readFileSync(sb.assets, "utf8"), yaml);
    assert.equal(readFileSync(sb.ledger, "utf8"), concurrentRow);
  } finally {
    sb.cleanup();
  }
});
