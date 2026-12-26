// Exercise the same argv (including Python's global prefix) and stderr as the fallback bridge.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import test from "node:test";

import {
  fixture,
  jsonLine,
  provenRound,
  pythonSelect,
  taken,
} from "../../tooling/parity/select-journal-fixture.ts";
import { tryLoadAssetsMap } from "../host/discovery-guard.ts";
import { buildDiscoveryCache, discoveryCachePath, writeDiscoveryCache } from "../host/discovery.ts";
import { prepareBridgeArgv } from "../slice-router/bridge-discovery.ts";
import { writeGuard } from "../slice-router/wrote.ts";
import { runSelect } from "./entry.ts";

const orch = import.meta.dirname + "/../../../skills/agent-orchestration/scripts/orch.py";
const role = ["--role", "implementer"];
const args = [...role, "--complexity", "standard", "--risk", "low"];
const item = [...args, "--ref", "github.com/acme/orchard#7"];
const bound = [...item, "--run-id", "bound"];
const otherZone = process.env.TZ === "Etc/GMT+7" ? "UTC" : "Etc/GMT+7";
const rounds = [0, 1, 2].map((i) => jsonLine(provenRound(i))).join("");
const saved = jsonLine({
  ...provenRound(0),
  event: "review-cap",
  decision: "final-review",
  cap_v1: true,
  cycle: "cycle-one",
});
const offers = "claude:claude-opus-5-5,codex:gpt-6-2-sol";
const cases = [
  { name: "dispatch", flags: item, code: 0 },
  { name: "receipt", flags: bound, code: 0 },
  { name: "cap", flags: item, code: 3, history: rounds },
  { name: "cap with checkout", flags: [...bound, "--repo-dir", "."], code: 3, history: rounds },
  ...["ask", "close-and-redesign"].map((policy) => ({
    name: policy,
    policy,
    flags: item,
    code: 3,
    history: rounds,

    reason: "unknown policy option",
  })),
  { name: "saved cap", flags: item, code: 3, history: saved },
  { name: "missing level", flags: role, code: 1 },
  {
    name: "excluded",
    flags: [...args, "--exclude-provider", "codex", "--exclude-provider", "claude"],
    code: 2,
  },
  {
    name: "invalid run",
    flags: [...item, "--run-id", "bad id"],
    code: 1,
    reason: "the run ID is refused",
  },
  ...[bound, item].map((flags) => ({
    name: flags === bound ? "bound TZ" : "unbound TZ",
    flags,
    code: 0,
    reason: "the time zone needs Python",
    zone: otherZone,
    history: "",
  })),
];
const signals: Record<string, Record<string, string>> = {
  t3: { T3CODE_THREAD_ID: "thread" },
  claude: { CLAUDECODE: "1" },
  codex: { CODEX_THREAD_ID: "thread" },
  antigravity: { ANTIGRAVITY_SESSION: "session" },
};
for (const harness of Object.keys(signals))
  for (const source of ["inline", "file", "cache", "state", "offline", "override"])
    for (const spec of cases)
      await test([source, harness, spec.name].join(" "), () =>
        fixture((b) => {
          const offline = source === "offline";
          const env = {
            ...b.env.env,
            AO_ENGINE: "ts",
            T3CODE_THREAD_ID: undefined,
            ...signals[harness],
            TZ: "zone" in spec ? spec.zone : process.env.TZ,
            AO_OFFLINE: offline ? "1" : undefined,
            AO_DISCOVERY_FILE: source === "state" ? undefined : b.env.env.AO_DISCOVERY_FILE,
            AGENT_ORCHESTRATION_HARNESS: source === "override" ? "custom" : undefined,
          };
          const path = discoveryCachePath({ harness, env });
          writeDiscoveryCache(
            path,
            buildDiscoveryCache({
              harness,
              source: "file",
              now: offline ? new Date(0) : new Date(),
              assets: tryLoadAssetsMap(env, b.work, b.env.assetsPath),
              providers: [
                { id: "claude", can_run_child: true, models: ["claude-opus-5-5"] },
                { id: "codex", can_run_child: true, models: ["gpt-6-2-sol"] },
              ],
            }),
          );
          writeFileSync(b.work + "/offers", offers.replace(",", "\n"));
          if ("policy" in spec)
            appendFileSync(
              b.work + "/AGENTS.md",
              '- Review-options: {"on_cap":"' + spec.policy + '"}\n',
            );
          const history = spec.history ?? "";
          if (spec.code === 2) rmSync(b.ledger);
          else writeFileSync(b.ledger, history);
          const argv = [...spec.flags];
          if (source === "file" || source === "inline")
            argv.push("--available", source === "file" ? "@offers" : offers);
          let note = "";
          const bridge = prepareBridgeArgv(["select", ...argv], {
            env,
            cwd: b.work,
            stderr: (s) => {
              note += s;
            },
          });
          assert.equal(bridge.status, "run");
          assert.equal(note !== "", offline);
          const native = runSelect(argv, { ...b.env, env });
          if (spec.reason !== undefined) {
            assert.deepEqual(native, { kind: "defer", reason: spec.reason });
            assert.equal(writeGuard(["select", ...argv]), undefined);
            assert.ok(readFileSync(b.ledger, "utf8") === history);
          }
          const actual =
            native.kind === "handled" && spec.code !== 2
              ? taken(b, history, {
                  exit: native.exitCode,
                  stdout: native.stdout,
                  stderr: native.stderr,
                })
              : undefined;
          const p = spawnSync("python3", ["-I", orch, ...bridge.argv], {
            cwd: b.work,
            env,
            encoding: "utf8",
            timeout: 60000,
          });
          assert.equal(p.status, spec.code);
          if (spec.reason !== undefined) return;
          assert.equal(native.kind, "handled", native.kind === "defer" ? native.reason : "");
          if (spec.code === 2) {
            assert.equal(existsSync(b.ledger), false);
            assert.deepEqual(native, {
              kind: "handled",
              exitCode: p.status,
              stdout: p.stdout,
              stderr: note + p.stderr,
            });
            return;
          }
          const expected = taken(b, history, {
            exit: p.status,
            stdout: p.stdout,
            stderr: note + p.stderr,
          });
          assert.ok(actual);
          assert.equal(actual.exit, expected.exit);
          assert.equal(actual.stdout, expected.stdout);
          assert.equal(actual.stderr, expected.stderr);
          assert.deepEqual(actual.rows, expected.rows);
        }),
      );

for (const flags of [item, bound])
  await test("empty gate index " + (flags === bound ? "bound" : "unbound"), () =>
    fixture((b) => {
      const index = b.ledger + ".gates.json";
      const argv = [...flags, "--available", offers];
      writeFileSync(index, "{}");
      const native = runSelect(argv, b.env);
      assert.deepEqual(native, { kind: "defer", reason: "empty gate index would be removed" });
      assert.equal(writeGuard(["select", ...argv]), undefined);
      assert.equal(readFileSync(index, "utf8"), "{}");
      assert.equal(readFileSync(b.ledger, "utf8"), "");
      assert.equal(pythonSelect(b, argv).status, 0);
      assert.equal(existsSync(index), false);
    }),
  );
