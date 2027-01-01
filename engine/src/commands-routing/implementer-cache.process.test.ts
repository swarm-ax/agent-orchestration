// Compare the native cache path with the exact command the discovery bridge sends to Python.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { fixture, jsonLine, taken } from "../../tooling/parity/select-journal-fixture.ts";
import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";
import { tryLoadAssetsMap } from "../host/discovery-guard.ts";
import { buildDiscoveryCache, discoveryCachePath, writeDiscoveryCache } from "../host/discovery.ts";
import { prepareBridgeArgv } from "../slice-router/bridge-discovery.ts";
import { runSelect } from "./entry.ts";

const orch = join(import.meta.dirname, "../../../skills/agent-orchestration/scripts/orch.py");
const args = "--role implementer --complexity standard --risk low --ref cut-a".split(" ");
const sources = [
  { name: "T3 file", harness: "t3", signals: {} },
  { name: "non-T3 file", harness: "claude", signals: {} },
  {
    name: "Claude state path",
    harness: "claude",
    signals: { CLAUDECODE: "1", AO_DISCOVERY_FILE: undefined },
  },
  {
    name: "explicit override",
    harness: "custom",
    signals: { AGENT_ORCHESTRATION_HARNESS: "custom", T3CODE_THREAD_ID: "thread" },
  },
  { name: "Codex session", harness: "codex", signals: { CODEX_THREAD_ID: "thread" } },
];

for (const { name, harness, signals } of sources)
  for (const run of [[], ["--run-id", "cache-check"]])
    await test("implementer cache advisory " + name + " " + (run[1] ?? "unbound"), () =>
      fixture((b) => {
        const env = { ...b.env.env, AO_ENGINE: "ts", T3CODE_THREAD_ID: undefined, ...signals };
        const path = discoveryCachePath({ harness, env });
        writeDiscoveryCache(
          path,
          buildDiscoveryCache({
            harness: name === "explicit override" ? "t3" : harness,
            source: "file",
            assets: tryLoadAssetsMap(env, b.work, b.env.assetsPath),
            providers: [
              { id: "claude", can_run_child: true, models: ["claude-opus-5-5"] },
              { id: "codex", can_run_child: true, models: ["gpt-6-2-sol"] },
            ],
          }),
        );
        const history = Array.from({ length: 12 }, (_, i) =>
          jsonLine({
            event: "dispatch-check",
            ts: new Date(Date.now() - (i + 1) * 60000).toISOString(),
            harness,
            provider_instance: "codex",
            result: "mismatch",
            verified: false,
            mismatches: ["effort"],
          }),
        ).join("");
        writeFileSync(b.ledger, history);
        const argv = [...args, ...run];
        const bridge = prepareBridgeArgv(["select", ...argv], { env, cwd: b.work });
        assert.equal(bridge.status, "run");
        assert.ok(bridge.argv.includes("@" + path));
        const native = runSelect(argv, { ...b.env, env });
        assert.equal(native.kind, "handled");
        const actual = taken(b, history, {
          exit: native.exitCode,
          stdout: native.stdout,
          stderr: native.stderr,
        });
        const p = spawnSync("python3", ["-I", orch, ...bridge.argv], {
          env: { ...env, _AO_HANDED_OFF: "1" },
          cwd: b.work,
          encoding: "utf8",
          timeout: PROCESS_HANG_TIMEOUT_MS,
        });
        assert.equal(p.status, 0);
        assert.ok(p.stdout.includes(harness + "/codex effort quarantined"));
        assert.deepEqual(
          actual,
          taken(b, history, { exit: p.status, stdout: p.stdout, stderr: p.stderr }),
        );
      }),
    );
