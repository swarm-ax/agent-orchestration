import assert from "node:assert/strict";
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

import { PROCESS_HANG_TIMEOUT_MS, spawnSync } from "../../tooling/process-timeout.fixture.ts";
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
      timeout: PROCESS_HANG_TIMEOUT_MS,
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

// Large windows exercise in-scan pruning. Only surviving rows may cause a tier deferral.
for (const viewArgs of [[], ["--usage"]]) {
  const label = viewArgs.length === 0 ? "history" : "history --usage";
  for (const [position, tail, survives] of [
    ["before window", 1100, false],
    ["at eviction boundary", 1025, false],
    ["inside window", 1024, true],
  ] as const) {
    for (const malformed of ["none", "before", "after"]) {
      void test(`R2-1 ${label}: problematic row ${position}, malformed JSON ${malformed}`, () => {
        const ledger =
          stdRow().repeat(1024) +
          (malformed === "before" ? "{bad\n" : "") +
          badRow() +
          stdRow().repeat(tail) +
          (malformed === "after" ? "{bad\n" : "");
        withBox({ "catalog.local.yaml": BAD_QUIRK_CATALOG, "ledger.jsonl": ledger }, (box) => {
          const args = [...viewArgs, "--last", "1025"];
          const actual = runLedgerCommand("history", args, {
            cwd: box.cwd,
            assetsPath: box.assets,
            env: box.env,
          });
          if (malformed !== "none") {
            assert.equal(actual.status, "defer", JSON.stringify(actual));
            assert.equal(actual.reason, "ledger row needs Python");
          } else if (survives) {
            assert.equal(actual.status, "defer", JSON.stringify(actual));
          } else {
            assert.equal(actual.status, "handled", JSON.stringify(actual));
            const py = spawnSync("python3", [orch.pathname, "history", ...args], {
              cwd: box.cwd,
              env: box.env,
              encoding: "utf8",
              timeout: PROCESS_HANG_TIMEOUT_MS,
            });
            assert.ifError(py.error);
            assert.deepEqual(
              [actual.exitCode, actual.stdout, actual.stderr],
              [py.status, py.stdout, py.stderr],
            );
          }
          assert.equal(readdirSync(box.cfg).includes(LOCK_NAME), false);
          assert.deepEqual(readdirSync(join(box.root, "state", "agent-orchestration")), [
            "host-id",
          ]);
        });
      });
    }
  }
}

// R2-2: 230,000 distinct standard signatures with --last 1025 under a 64 MB heap cap.
void test("R2-2 history --usage --last 1025 streams 230000 distinct standard signatures", () => {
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

for (const [caseName, count, rowFields, windows] of [
  ["repeated standard thread", 300_000, () => ({ tier_thread: "t-1" }), [["--last", "300000"]]],
  [
    "distinct standard threads",
    150_000,
    (i: number) => ({ tier_thread: String(i).padEnd(36, "x") }),
    [["--last", "150000"]],
  ],
  [
    "distinct standard signatures",
    230_000,
    (i: number) => ({ source: "t3", provider: "p", model: `m${i}`, tier_thread: `t-${i}` }),
    [[], ["--usage"]],
  ],
  [
    "long standard threads",
    200_000,
    (i: number) => ({ tier_thread: String(i).padEnd(165, "x") }),
    [[], ["--usage"]],
  ],
] as const) {
  for (const window of windows) {
    void test(`R1 history ${window.join(" ")} streams ${count} ${caseName} rows under 64 MB`, () => {
      withBox({}, (box) => {
        const file = join(box.cfg, "ledger.jsonl");
        for (let start = 0; start < count; start += 10_000) {
          let chunk = "";
          for (let i = start; i < start + 10_000; i++) {
            chunk +=
              JSON.stringify({
                event: "usage",
                ref: "PR-1",
                provider: "codex",
                service_tier: "standard",
                ...rowFields(i),
              }) + "\n";
          }
          appendFileSync(file, chunk);
        }
        const actual = runCapped([...window], box.cwd, box.assets, box.env);
        assert.equal(actual.status, "handled", JSON.stringify(actual));
        assert.equal(actual.exitCode, 0);
        const footer =
          window[0] === "--usage"
            ? `ok: ${count} usage row(s)\n`
            : "ok: 0 ref(s); 0 pending follow-up(s)\n";
        assert.ok(actual.stdout.endsWith(footer), actual.stdout);
        assert.equal(actual.stderr, "");
        assert.equal(actual.stdout.includes("note:"), false);
        assert.equal(readdirSync(box.cfg).includes(LOCK_NAME), false);
        if (caseName === "distinct standard signatures") {
          writeFileSync(box.assets, BASE_ASSETS.replace("true", "notbool"));
          const deferred = runCapped([...window], box.cwd, box.assets, box.env);
          assert.equal(deferred.status, "defer", JSON.stringify(deferred));
          assert.equal(readdirSync(box.cfg).includes(LOCK_NAME), false);
        }
      });
    });
  }
}
