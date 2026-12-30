// Red/differential tests for Check #65 under-lock handled(1), `exhaust --model`, and `window:` (#618).
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { resetWrite, writeGuard } from "../../slice-router/wrote.ts";
import { runExhaust, type ExhaustEnv } from "./entry-k5.ts";
import { assetsLockPath } from "./lock.ts";

const ORCH_PY = new URL("../../../../skills/agent-orchestration/scripts/orch.py", import.meta.url)
  .pathname;
const SKILL_MD = new URL("../../../../skills/agent-orchestration/SKILL.md", import.meta.url)
  .pathname;
const LOCK_MOD = new URL("./lock.ts", import.meta.url).href;
const ENTRY_MOD = new URL("./entry-k5.ts", import.meta.url).href;
const TX_MOD = new URL("./transaction.ts", import.meta.url).href;
const SKILL_VERSION =
  readFileSync(SKILL_MD, "utf8")
    .split("\n")
    .find((l) => l.startsWith("  version: "))
    ?.split('"')[1] ?? "";
const NOW = "2026-12-25T10:00:00+00:00";
const HOST_ID = "0123456789abcdef0123456789abcdef";

type Sb = {
  root: string;
  home: string;
  assets: string;
  ledger: string;
  env: ExhaustEnv;
  cleanup: () => void;
};

function makeSb(assetsText?: string, localCatalog?: string): Sb {
  const root = mkdtempSync(join(tmpdir(), "ao-k5-mw-"));
  const home = join(root, "home");
  const cfg = join(home, ".config", "agent-orchestration");
  const st = join(home, ".local", "state", "agent-orchestration");
  mkdirSync(cfg, { recursive: true });
  mkdirSync(st, { recursive: true });
  const [assets, ledger] = [join(cfg, "assets.yaml"), join(cfg, "ledger.jsonl")];
  if (assetsText !== undefined) writeFileSync(assets, assetsText, "utf8");
  if (localCatalog !== undefined)
    writeFileSync(join(cfg, "catalog.local.yaml"), localCatalog, "utf8");
  writeFileSync(join(st, "host-id"), `${HOST_ID}\n`, "utf8");
  const env: ExhaustEnv = {
    cwd: root,
    assetsPath: assets,
    skillVersion: SKILL_VERSION,
    durable: false,
    env: {
      HOME: home,
      XDG_STATE_HOME: join(home, ".local", "state"),
      AGENT_ORCHESTRATION_ASSETS: assets,
      AO_HOST_ID: HOST_ID,
      TZ: "UTC",
      PATH: process.env.PATH,
    },
  };
  return {
    root,
    home,
    assets,
    ledger,
    env,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function runDiff(name: string, yaml: string, argv: readonly string[], localCatalog?: string): void {
  const [pySb, tsSb] = [makeSb(yaml, localCatalog), makeSb(yaml, localCatalog)];
  try {
    const py = spawnSync(
      "python3",
      [ORCH_PY, "exhaust", ...argv, "--assets", pySb.assets, "--now", NOW],
      {
        cwd: pySb.root,
        encoding: "utf8",
        timeout: 15_000,
        env: { ...pySb.env.env, PATH: process.env.PATH ?? "" },
      },
    );
    resetWrite();
    const ts = runExhaust([...argv, "--assets", tsSb.assets, "--now", NOW], tsSb.env);
    const guard = writeGuard(["exhaust"]);
    assert.equal(ts.status, "handled", `${name}: expected handled, got ${ts.status}`);
    assert.equal(ts.exitCode, py.status ?? -1, name);
    assert.equal(ts.stdout, py.stdout, name);
    assert.equal(ts.stderr, py.stderr, name);
    assert.equal(readFileSync(tsSb.assets, "utf8"), readFileSync(pySb.assets, "utf8"), name);
    if (py.status === 0) {
      assert.notEqual(guard, undefined, name);
      const pyRow = JSON.parse(readFileSync(pySb.ledger, "utf8").trim()) as Record<string, unknown>;
      const tsRow = JSON.parse(readFileSync(tsSb.ledger, "utf8").trim()) as Record<string, unknown>;
      delete pyRow.idempotency_key;
      delete tsRow.idempotency_key;
      assert.deepEqual(tsRow, pyRow, name);
    } else {
      assert.equal(guard, undefined, name);
      assert.equal(existsSync(assetsLockPath(tsSb.assets)), false, name);
      assert.equal(existsSync(tsSb.ledger), false, name);
    }
  } finally {
    pySb.cleanup();
    tsSb.cleanup();
  }
}

const waitLine = (
  child: ChildProcess,
  stream: NodeJS.ReadableStream,
  needle: string,
  timeoutMs = 10_000,
): Promise<void> =>
  new Promise((resolve, reject) => {
    let buf = "";
    const cleanup = () => {
      clearTimeout(timer);
      stream.off("data", onData);
      stream.off("error", onError);
      child.off("error", onError);
      child.off("close", onClose);
    };
    const onData = (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      if (buf.includes(needle)) {
        cleanup();
        resolve();
      }
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const onClose = (code: number | null, signal: NodeJS.Signals | null) => {
      cleanup();
      reject(
        new Error(
          `child closed (code=${String(code)}, signal=${String(signal)}) before ${JSON.stringify(needle)}; output=${JSON.stringify(buf)}`,
        ),
      );
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(
        new Error(
          `timed out after ${timeoutMs}ms waiting for ${JSON.stringify(needle)}; output=${JSON.stringify(buf)}`,
        ),
      );
    }, timeoutMs);
    timer.unref();
    if (child.exitCode !== null || child.signalCode !== null) {
      onClose(child.exitCode, child.signalCode);
      return;
    }
    stream.on("data", onData);
    stream.once("error", onError);
    child.once("error", onError);
    child.once("close", onClose);
  });

const CODEX_GROUPS = `version: 1
updated: 2026-12-01T00:00:00+00:00
providers:
  - id: codex
    status: ok
    aliases: [cx]
    groups:
      - name: primary
        models: [gpt-6-3-astra, gpt-6-2-sol]
        status: ok
      - name: secondary
        models: [gpt-6-2-astra]
        status: ok
`;

const AG_GROUPS = `version: 1
updated: 2026-12-01T00:00:00+00:00
providers:
  - id: custom-ag
    status: ok
    probe:
      kind: antigravity
    groups:
      - name: neon-pool
        models: [gemini-4-neon, gemini-4-hydrogen]
        status: ok
        exhausted_models: {"other-model": 2026-12-26T00:00:00+00:00, "Gemini Neon": 2026-12-25T11:00:00+00:00}
      - name: argon-pool
        models: [gemini-4-argon]
        status: ok
`;

const UNGROUPED = `version: 1
updated: 2026-12-01T00:00:00+00:00
providers:
  - id: claude
    status: ok
`;

const WIN_PROV_SCALAR = `version: 1
updated: 2026-12-01T00:00:00+00:00
providers:
  - id: claude
    status: ok
    window: 5h
    resets_at: 2026-12-25T11:30:00+00:00
`;

const WIN_PROV_LIST = `version: 1
updated: 2026-12-01T00:00:00+00:00
providers:
  - id: claude
    status: ok
    windows:
      - window: 5h
        used_percent: 90
        resets_at: 2026-12-25T11:30:00+00:00
      - window: 7d
        used_percent: 40
        resets_at: 2026-12-30T10:00:00+00:00
`;

const WIN_GROUP_LIST = `version: 1
updated: 2026-12-01T00:00:00+00:00
providers:
  - id: codex
    status: ok
    groups:
      - name: primary
        models: [gpt-6-3-astra]
        status: ok
        windows:
          - window: 5h
            used_percent: 95
            resets_at: 2026-12-25T11:40:00+00:00
          - window: 7d
            used_percent: 20
            resets_at: 2026-12-30T10:00:00+00:00
      - name: secondary
        models: [gpt-6-2-astra]
        status: ok
`;

await test("Check #65: under-lock unsupported mutation returns handled(1) after waiting on lock K", async () => {
  const sb = makeSb(UNGROUPED);
  const mutated = `${UNGROUPED}harnesses:\n  t3:\n    preferences:\n      max_concurrent: 1\n`;
  const holder = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { readSync, writeFileSync, writeSync } from "node:fs";
import { withAssetsLock } from ${JSON.stringify(LOCK_MOD)};
import { resolveAssetsTarget } from ${JSON.stringify(TX_MOD)};
const target = resolveAssetsTarget(process.argv[1]);
withAssetsLock(target, () => {
  writeSync(1, "HELD\\n");
  readSync(0, Buffer.alloc(1), 0, 1);
  writeFileSync(target, process.argv[2], "utf8");
});`,
      sb.assets,
      mutated,
    ],
    { env: { ...sb.env.env, TMPDIR: sb.root }, stdio: ["pipe", "pipe", "pipe"] },
  );
  let stopContender: (() => void) | undefined;
  try {
    await waitLine(holder, holder.stdout, "HELD\n");
    const contender = spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { writeSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { runExhaust } from ${JSON.stringify(ENTRY_MOD)};
const origExec = DatabaseSync.prototype.exec;
let sawBusy = false;
DatabaseSync.prototype.exec = function (sql) {
  try {
    return origExec.call(this, sql);
  } catch (err) {
    const code =
      typeof err === "object" && err !== null && "errcode" in err && typeof err.errcode === "number"
        ? err.errcode & 255
        : undefined;
    if (
      !sawBusy &&
      (code === 5 || code === 6) &&
      (sql === "BEGIN IMMEDIATE" || sql.startsWith("PRAGMA journal_mode="))
    ) {
      sawBusy = true;
      writeSync(2, "BUSY\\n");
    }
    throw err;
  }
};
const res = runExhaust(
  ["claude", "resets in 2h", "--run-id", "lk1", "--repo", "demo", "--assets", process.argv[1], "--now", ${JSON.stringify(NOW)}],
  ${JSON.stringify(sb.env)},
);
process.stdout.write(JSON.stringify(res));`,
        sb.assets,
      ],
      { env: { ...sb.env.env, TMPDIR: sb.root }, stdio: ["ignore", "pipe", "pipe"] },
    );
    stopContender = () => {
      if (contender.exitCode === null) contender.kill("SIGKILL");
    };
    let out = "";
    contender.stdout.on("data", (c: Buffer) => {
      out += c.toString("utf8");
    });
    const holderClosed = new Promise<number | null>((r) => holder.once("close", r));
    const contenderClosed = new Promise<number | null>((r) => contender.once("close", r));
    // Wait until preflight has passed and the contender actually hits SQLITE_BUSY on lock K.
    await waitLine(contender, contender.stderr, "BUSY\n");
    assert.equal(contender.exitCode, null);
    holder.stdin.end();
    const [hc, cc] = await Promise.all([holderClosed, contenderClosed]);
    assert.equal(hc, 0);
    assert.equal(cc, 0);
    const res = JSON.parse(out) as { status: string; exitCode?: number; stdout?: string };
    assert.equal(res.status, "handled", out);
    assert.equal(res.exitCode, 1, out);
    assert.equal(
      (res.stdout ?? "").startsWith("action: assets changed during write; rerun "),
      true,
      out,
    );
    assert.equal(readFileSync(sb.assets, "utf8"), mutated);
    assert.equal(existsSync(sb.ledger), false);
  } finally {
    if (holder.exitCode === null) holder.kill("SIGKILL");
    stopContender?.();
    sb.cleanup();
  }
});

await test("exhaust --model differential parity (matched group, alias, prefix, individual merge, carrier, seed, errors)", () => {
  runDiff("--model matched group with catalog alias", CODEX_GROUPS, [
    "codex",
    "resets in 2h",
    "--model",
    "gpt-6.3-astra",
    "--run-id",
    "m1",
    "--repo",
    "demo",
  ]);
  runDiff("--model provider prefix stripped", CODEX_GROUPS, [
    "codex",
    "resets in 2h",
    "--model",
    "codex:gpt-6-2-sol",
    "--run-id",
    "m2",
    "--repo",
    "demo",
  ]);
  runDiff(
    "--model individual merges exhausted_models and replaces normalized alias key",
    AG_GROUPS,
    [
      "custom-ag",
      "Individual quota reached; resets in 3h",
      "--model",
      "gemini-4-neon",
      "--run-id",
      "m3",
      "--repo",
      "demo",
    ],
  );
  runDiff("--model individual creates lock carrier when model is in no group", AG_GROUPS, [
    "custom-ag",
    "Individual quota reached; resets in 2h",
    "--model",
    "unlisted-model-x",
    "--run-id",
    "m4",
    "--repo",
    "demo",
  ]);
  runDiff("--model non-individual creates group entry on non-partitioned provider", CODEX_GROUPS, [
    "codex",
    "resets in 2h",
    "--model",
    "unlisted-model-y",
    "--run-id",
    "m5",
    "--repo",
    "demo",
  ]);
  runDiff("--model non-individual on partitioned provider without match exits 1", AG_GROUPS, [
    "custom-ag",
    "resets in 2h",
    "--model",
    "unlisted-model-z",
    "--run-id",
    "m6",
    "--repo",
    "demo",
  ]);
  runDiff("--model individual seeds ungrouped provider", UNGROUPED, [
    "claude",
    "Individual quota reached; resets in 1h",
    "--model",
    "claude-sonnet-5-5",
    "--run-id",
    "m7",
    "--repo",
    "demo",
  ]);
  runDiff("--model non-individual seeds ungrouped provider", UNGROUPED, [
    "claude",
    "resets in 1h",
    "--model",
    "claude-opus-5-5",
    "--run-id",
    "m8",
    "--repo",
    "demo",
  ]);
  const ambLocal = `models:\n  - id: local-a\n    family: test\n    aliases: [dup-alias]\n  - id: local-b\n    family: test\n    aliases: [dup-alias]\n`;
  runDiff(
    "--model ambiguous catalog model exits 1",
    UNGROUPED,
    ["claude", "resets in 1h", "--model", "dup-alias", "--run-id", "m9", "--repo", "demo"],
    ambLocal,
  );
});

await test("exhaust window:/windows: differential parity (scalar, list, lag=0, abs tolerance, group summary)", () => {
  runDiff("provider scalar window snaps relative reset to recorded resets_at", WIN_PROV_SCALAR, [
    "claude",
    "resets in 2h",
    "--run-id",
    "w1",
    "--repo",
    "demo",
  ]);
  runDiff("provider scalar window with reset outside lag keeps parsed reset", WIN_PROV_SCALAR, [
    "claude",
    "resets in 5h",
    "--run-id",
    "w2",
    "--repo",
    "demo",
  ]);
  runDiff("provider windows list marks matched window exhausted and snaps reset", WIN_PROV_LIST, [
    "claude",
    "resets in 2h",
    "--run-id",
    "w3",
    "--repo",
    "demo",
  ]);
  runDiff("provider windows list absolute reset within 2m tolerance", WIN_PROV_LIST, [
    "claude",
    "resets 2026-12-25T11:31:00+00:00",
    "--run-id",
    "w4",
    "--repo",
    "demo",
  ]);
  runDiff(
    "provider windows list with relative_reset_lag_minutes 0 uses 2m tolerance and snaps",
    `${WIN_PROV_LIST}preferences:\n  relative_reset_lag_minutes: 0\n`,
    ["claude", "resets in 91m", "--run-id", "w5", "--repo", "demo"],
  );
  runDiff("provider windows list non-matching reset leaves windows unchanged", WIN_PROV_LIST, [
    "claude",
    "resets in 5h",
    "--run-id",
    "w6",
    "--repo",
    "demo",
  ]);
  runDiff(
    "group windows list via --group updates window and recomputes partitioned provider",
    WIN_GROUP_LIST,
    ["codex", "resets in 2h", "--group", "primary", "--run-id", "w7", "--repo", "demo"],
  );
  runDiff(
    "group windows list via --model updates matched window and recomputes partitioned provider",
    WIN_GROUP_LIST,
    ["codex", "resets in 2h", "--model", "gpt-6-3-astra", "--run-id", "w8", "--repo", "demo"],
  );
});

await test("F2: space-separated flag values starting with '-' refuse before lock K", async (t) => {
  for (const [flagArgs] of [
    [["--model", "--ref"], "flag --model"],
    [["--model", "-x"], "flag --model"],
    [["--group", "-x"], "flag --group"],
  ] as const) {
    await t.test(flagArgs.join(" "), () => {
      const sb = makeSb(UNGROUPED);
      try {
        const argv = [
          "claude",
          "resets in 2h",
          ...flagArgs,
          "--repo",
          "demo",
          "--assets",
          sb.assets,
          "--now",
          NOW,
        ];
        const before = [...argv];
        resetWrite();
        const res = runExhaust(argv, sb.env);
        assert.deepEqual(
          res,
          {
            status: "handled",
            exitCode: 1,
            stdout:
              "error: unsupported exhaust input\naction: correct the exhaust arguments or assets and rerun exhaust; nothing was recorded\n",
            stderr: "",
          },
          flagArgs.join(" "),
        );
        assert.deepEqual(argv, before, flagArgs.join(" "));
        assert.equal(writeGuard(["exhaust"]), undefined, flagArgs.join(" "));
        assert.equal(existsSync(assetsLockPath(sb.assets)), false, flagArgs.join(" "));
        assert.equal(existsSync(sb.ledger), false, flagArgs.join(" "));
        assert.equal(readFileSync(sb.assets, "utf8"), UNGROUPED, flagArgs.join(" "));
      } finally {
        sb.cleanup();
      }
    });
  }
});
