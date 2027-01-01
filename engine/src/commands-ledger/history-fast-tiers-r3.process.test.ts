import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { runLedgerCommand } from "./entry.ts";

const orch = new URL("../../../skills/agent-orchestration/scripts/orch.py", import.meta.url);
const entryUrl = new URL("./entry.ts", import.meta.url).href;
const LOCK_NAME = "ledger.jsonl.write.lock.sqlite";
const BASE_ASSETS = "providers: []\npreferences:\n  usage: {flag_unapproved_fast: true}\n";
const BAD_QUIRK_CATALOG = "quirks:\n  1pool: {standard_service_tiers: [flex]}\n";

const stdRow = (provider = "codex"): string =>
  JSON.stringify({ event: "usage", provider, service_tier: "standard", tier_thread: "t-1" }) + "\n";

const badRow = (): string =>
  JSON.stringify({
    event: "usage",
    provider: "1pool",
    service_tier: "standard",
    tier_thread: "t-bad",
  }) + "\n";

function withBox(
  records: Record<string, string>,
  run: (box: {
    root: string;
    cfg: string;
    cwd: string;
    assets: string;
    env: Record<string, string>;
  }) => void,
): void {
  const root = mkdtempSync(join(tmpdir(), "history-fast-tiers-r3-"));
  chmodSync(root, 0o700);
  const cfg = join(root, "cfg");
  const cwd = join(root, "repo");
  const state = join(root, "state");
  const ao = join(state, "agent-orchestration");
  for (const dir of [cfg, cwd, state, ao]) mkdirSync(dir, { mode: 0o700 });
  writeFileSync(join(ao, "host-id"), "host-r3-0001\n");
  chmodSync(join(ao, "host-id"), 0o600);
  const assets = join(cfg, "assets.yaml");
  writeFileSync(assets, BASE_ASSETS);
  for (const [name, data] of Object.entries(records)) writeFileSync(join(cfg, name), data);
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    HOME: root,
    XDG_STATE_HOME: state,
    AGENT_ORCHESTRATION_ASSETS: assets,
    LANG: "C.UTF-8",
    PYTHONDONTWRITEBYTECODE: "1",
    AO_NO_DAEMON: "1",
    _AO_HANDED_OFF: "1",
  };
  try {
    run({ root, cfg, cwd, assets, env });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function runCapped(args: string[], cwd: string, assets: string, env: Record<string, string>) {
  const script = [
    `import { runLedgerCommand } from ${JSON.stringify(entryUrl)};`,
    `const r = runLedgerCommand("history", ${JSON.stringify(args)}, { cwd: ${JSON.stringify(cwd)}, assetsPath: ${JSON.stringify(assets)}, env: ${JSON.stringify(env)} });`,
    `process.stdout.write(JSON.stringify(r));`,
  ].join("\n");
  const res = spawnSync(
    process.execPath,
    ["--max-old-space-size=64", "--input-type=module", "-e", script],
    {
      cwd,
      env,
      encoding: "utf8",
      timeout: 60_000,
    },
  );
  assert.ifError(res.error);
  assert.equal(res.status, 0, `stderr:\n${res.stderr}`);
  return JSON.parse(res.stdout) as {
    status: string;
    exitCode: number;
    stdout: string;
    stderr: string;
  };
}

// R2-1: evicted-row invariant (before, boundary, inside) in both history and history --usage.
// 1024 leading standard rows trigger eager matcher loading before the problematic `1pool` row.
for (const viewArgs of [[], ["--usage"]] as string[][]) {
  const label = viewArgs.length === 0 ? "history" : "history --usage";
  const cases: [string, string, boolean][] = [
    // Problematic row well before the --last 1025 window (evicted).
    ["evicted before window", stdRow().repeat(1024) + badRow() + stdRow().repeat(1100), false],
    // Problematic row at the exact eviction boundary (position 1025 from the end of 2025 -> evicted).
    ["evicted at boundary", stdRow().repeat(1024) + badRow() + stdRow().repeat(1025), false],
    // Problematic row just inside the window (position 1024 from the end -> survives).
    ["surviving inside window", stdRow().repeat(1024) + badRow() + stdRow().repeat(1024), true],
  ];
  for (const [name, ledger, expectDefer] of cases) {
    void test(`R2-1 ${label}: problematic row ${name}`, () => {
      withBox({ "catalog.local.yaml": BAD_QUIRK_CATALOG, "ledger.jsonl": ledger }, (box) => {
        const args = [...viewArgs, "--last", "1025"];
        const actual = runLedgerCommand("history", args, {
          cwd: box.cwd,
          assetsPath: box.assets,
          env: box.env,
        });
        if (expectDefer) {
          assert.equal(actual.status, "defer", JSON.stringify(actual));
        } else {
          assert.equal(actual.status, "handled", JSON.stringify(actual));
          const py = spawnSync("python3", [orch.pathname, "history", ...args], {
            cwd: box.cwd,
            env: box.env,
            encoding: "utf8",
            timeout: 15_000,
          });
          assert.ifError(py.error);
          assert.deepEqual(
            [actual.exitCode, actual.stdout, actual.stderr],
            [py.status, py.stdout, py.stderr],
          );
          assert.equal(readdirSync(box.cfg).includes(LOCK_NAME), false);
        }
      });
    });
  }
}

// R2-1: malformed JSON before and after the problematic row must keep error ordering intact.
for (const [name, ledger] of [
  ["before problematic row", stdRow().repeat(1024) + "{bad\n" + badRow() + stdRow().repeat(1025)],
  [
    "after evicted problematic row",
    stdRow().repeat(1024) + badRow() + stdRow().repeat(1025) + "{bad\n",
  ],
  ["after surviving problematic row", stdRow().repeat(1024) + badRow() + "{bad\n"],
] as [string, string][]) {
  void test(`R2-1 history --usage: malformed JSON ${name} keeps decoder error priority`, () => {
    withBox({ "catalog.local.yaml": BAD_QUIRK_CATALOG, "ledger.jsonl": ledger }, (box) => {
      const actual = runLedgerCommand("history", ["--usage", "--last", "1025"], {
        cwd: box.cwd,
        assetsPath: box.assets,
        env: box.env,
      });
      assert.equal(actual.status, "defer", JSON.stringify(actual));
      assert.equal(actual.reason, "ledger row needs Python");
    });
  });
}

// R2-2: 230,000 distinct standard signatures with --last 1025 under a 64 MB heap cap.
void test("R2-2 history --usage --last 1025 bounds sigFast for 230000 distinct standard signatures", () => {
  const pad = "x".repeat(180);
  withBox({}, (box) => {
    const file = join(box.cfg, "ledger.jsonl");
    for (let b = 0; b < 23; b++) {
      let chunk = "";
      for (let i = 0; i < 10_000; i++) {
        const k = b * 10_000 + i;
        chunk += `{"event":"usage","source":"t3","provider":"p${pad}${k}","provider_driver":"codex","model":"m${pad}${k}","service_tier":"standard","tier_thread":"t-1"}\n`;
      }
      appendFileSync(file, chunk);
    }
    const actual = runCapped(["--usage", "--last", "1025"], box.cwd, box.assets, box.env);
    assert.equal(actual.status, "handled", JSON.stringify(actual));
    assert.equal(actual.exitCode, 0);
    assert.ok(actual.stdout.endsWith("ok: 1025 usage row(s)\n"), actual.stdout);
    assert.equal(actual.stdout.includes("note:"), false);
  });
});
