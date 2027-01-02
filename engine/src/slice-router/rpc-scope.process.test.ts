import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";

import { direct, send, transports } from "../../tooling/tests/rpc-gate-transports.ts";
import {
  makeRepoFixture,
  appendRow,
  cleanRow,
} from "../commands/landing/node-compositor-fixture.test.ts";
import { executeRpc } from "../rpc-executor.ts";
import { cases } from "./rpc-gate-inventory.test.ts";

const fx = makeRepoFixture("## Orchestration\n- Repo-name: demo\n");
const original = process.cwd(),
  zone = process.env.TZ;
const worker = join(fx.dir, "worker");
mkdirSync(worker);
const state = join(fx.dir, "state");
const ledger = join(state, "ledger.jsonl");
const report = "VERDICT: regression\nFINDINGS: security=1\nITEMS: F1:security:real\n";
const assets =
  "preferences:\n  review: {cross_family_high_risk: true}\nproviders:\n  - {id: codex, plan: Fixture, policy: spend-first, status: ok}\n";
const catalog = "models:\n  - {id: impl-x, family: a}\n  - {id: rev-y, family: a}\n";
const zones = ["UTC", "Pacific/Auckland", undefined];
const ref = "github.com/org/demo#15";
const range = ["--base", fx.base, "--head", fx.head];
const identity = ["--reviewer", "openai:rev-y@high", "--implementer", "impl-x"];
function move(dir: string, tz: string | undefined) {
  process.chdir(dir);
  if (tz === undefined) delete process.env.TZ;
  else process.env.TZ = tz;
}
after(() => {
  move(original, zone);
  rmSync(fx.dir, { recursive: true, force: true });
});
function reset() {
  rmSync(state, { recursive: true, force: true });
  mkdirSync(state);
  writeFileSync(fx.assets, assets);
  writeFileSync(ledger, "");
}
function files(dir: string) {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter(
      (d) =>
        d.isFile() &&
        (d.name.endsWith(".jsonl") ||
          (d.parentPath.endsWith("/.idempotency") && d.name.endsWith(".json")) ||
          dir === worker),
    )
    .map((d) => {
      const path = join(d.parentPath, d.name);
      const bytes = readFileSync(path, "utf8");
      if (dir === worker || !d.name.endsWith(".jsonl")) return [path, bytes];
      // Independent writes generate fresh row IDs. Preserve timestamps and receipt bytes.
      return [
        path,
        bytes
          .split("\n")
          .filter(Boolean)
          .map((line) => {
            const row = JSON.parse(line) as Record<string, unknown>;
            delete row.idempotency_key;
            return row;
          }),
      ];
    });
}
function call(command: string, args: string[], TZ: string | undefined, ap = fx.assets) {
  const env = {
    ...fx.env,
    LANG: "C.UTF-8",
    AO_ENGINE: "ts",
    AGENT_ORCHESTRATION_ASSETS: ap,
    ...(TZ === undefined ? {} : { TZ }),
  };
  const argv = [...args, "--idempotency-key", "key"];
  const req = { jsonrpc: "2.0", id: 1, method: "mutate", params: { command, argv } };
  const caller = { env, cwd: fx.repo, umask: 63 };
  const raw = Buffer.from(JSON.stringify(req));
  return {
    rpc() {
      const before = [process.cwd(), process.env.TZ, files(worker)];
      const result = executeRpc(raw, caller);
      assert.deepEqual([process.cwd(), process.env.TZ, files(worker)], before);
      return result === undefined ? undefined : (JSON.parse(result) as { result: unknown }).result;
    },
    direct: () => direct(req, caller),
    async via(transport: (typeof transports)[number]) {
      const before = [process.cwd(), process.env.TZ, files(worker)];
      const result = await send(transport, req, caller);
      assert.deepEqual([process.cwd(), process.env.TZ, files(worker)], before);
      return result;
    },
    python() {
      const run = spawnSync("python3", ["-IB", join(import.meta.dirname, "../../bridge.py")], {
        input: raw,
        cwd: fx.repo,
        env: { ...env, AO_ENGINE: "python" },
        encoding: "utf8",
        timeout: 30000,
      });
      assert.equal(run.status, 0, run.stderr);
      return (JSON.parse(run.stdout) as { result: unknown }).result;
    },
  };
}
const base = {
  select: [
    "--role",
    "implementer",
    "--complexity",
    "standard",
    "--risk",
    "low",
    "--available",
    "codex:gpt-6-2-sol",
  ],
  "review-round": ["--ref", ref, "--run-id", "review", ...range, "--evidence", "diff-ok"],
  "land-check": ["--ref", ref, "--risk", "high", ...range],
  "dispatch-check": ["--ref", ref, "--expected", "codex:gpt-6-2-sol@low,default"],
};
for (const transport of transports)
  for (const workerZone of transport === "daemon"
    ? ["UTC", "Pacific/Auckland"]
    : ["Pacific/Auckland"])
    for (const [command, flag] of [
      ["review-round", "--from-report"],
      ["review-round", "--catalog"],
      ["land-check", "--catalog"],
    ] as const)
      void test(
        transport +
          " " +
          (flag === "--from-report" ? "F6" : "F7") +
          " " +
          command +
          " reads caller " +
          flag +
          " from " +
          workerZone,
        async () => {
          const name = "input.yaml";
          const cat = flag === "--catalog";
          writeFileSync(join(fx.repo, name), cat ? catalog : report);
          writeFileSync(
            join(worker, name),
            cat ? catalog.replace("rev-y, family: a", "rev-y, family: b") : "VERDICT: clean\n",
          );
          const land = command === "land-check";
          const args = [
            ...base[command],
            flag,
            name,
            ...(land ? [] : cat ? [...identity, "--result", "clean"] : []),
          ];
          const seed = () => {
            reset();
            if (land)
              appendRow(ledger, {
                ...cleanRow(ref, fx.base, fx.head, "impl"),
                event: "implementation",
                role: "implementer",
                model: "impl-x",
                family: "a",
                provider: "openai",
                effort: "high",
                ref_identity: {
                  version: 1,
                  kind: "pr",
                  authority: "github.com",
                  repo_path: "org/demo",
                  item_id: "15",
                  proof: { fetch: "github.com/org/demo" },
                },
              });
            if (land)
              appendRow(ledger, {
                ...cleanRow(ref, fx.base, fx.head, "review"),
                role: "reviewer",
                model: "rev-y",
                family: "b",
                provider: "openai",
                effort: "high",
                author_family: "a",
                implementer: "impl-x",
                relation: "cross-family",
                ref_identity: {
                  version: 1,
                  kind: "pr",
                  authority: "github.com",
                  repo_path: "org/demo",
                  item_id: "15",
                  proof: { fetch: "github.com/org/demo" },
                },
              });
          };
          const run = call(command, args, "UTC");
          seed();
          const expected = run.python();
          const rows = readFileSync(ledger, "utf8");
          if (land) assert.partialDeepStrictEqual(expected, { status: 3 });
          if (!cat)
            assert.ok(
              rows.includes("regression") && rows.includes("security"),
              JSON.stringify(expected),
            );
          seed();
          move(worker, workerZone);
          const actual = await run.via(transport);
          assert.deepEqual(actual, expected);
          const saved = files(state);
          assert.deepEqual(run.python(), expected);
          assert.deepEqual(files(state), saved);
          if (!cat) assert.ok(readFileSync(ledger, "utf8").includes("regression"));
        },
      );

const input = join(fx.repo, "inputs");
function prepare(command: string, flag: string, place: string) {
  reset();
  if (command === "select" && flag === "clock") {
    const until = new Date(Date.now() + 6 * 3600000).toISOString().slice(0, 19);
    writeFileSync(
      fx.assets,
      assets.replace("status: ok", "status: exhausted, resets_at: " + until),
    );
  }
  rmSync(input, { recursive: true, force: true });
  mkdirSync(input);
  const path = join(input, flag === "--ledger" ? "ledger.jsonl" : "file");
  if (place !== "worker") {
    if (flag === "--repo" || flag === "--repo-dir" || flag === "--plans-dir") mkdirSync(path);
    else
      writeFileSync(
        path,
        flag === "--ledger"
          ? ""
          : flag === "--from-report"
            ? report
            : flag === "--catalog"
              ? catalog
              : assets,
      );
  }
}
function matrixArgs(command: keyof typeof base, flag: string, path: string) {
  const args = [...base[command]];
  if (command === "review-round" && flag !== "--from-report") args.unshift("--self");
  if (flag === "--available" && command === "select") args.splice(-2);
  if (flag === "--selection" && command === "dispatch-check") args.splice(-2);
  if (flag === "env" || flag === "clock") return args;
  if (flag === "--text-only") return [...args, flag, "--from-report", path];
  return [
    ...args,
    flag,
    flag === "--available" ? "@" + path : flag === "--now" ? "2026-12-29T16:37:19+13:00" : path,
  ];
}
for (const { command, flags } of cases) {
  for (const flag of [...flags, "env", "clock"])
    void test(command + " caller scope " + flag, (t) => {
      t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
      const failures: string[] = [];
      const time = flag === "--now" || flag === "clock";
      const name = flag === "--ledger" ? "ledger.jsonl" : "file";
      const stale = join(worker, "inputs");
      for (const place of time ? ["both"] : ["both", "worker", "caller"]) {
        rmSync(stale, { recursive: true, force: true });
        mkdirSync(stale);
        if (place !== "caller") writeFileSync(join(stale, name), "VERDICT: clean\n");
        for (const absolute of time ? [false] : [false, true]) {
          const path = join(absolute ? fx.repo : "", "inputs", name);
          for (const tz of time ? zones : ["UTC"]) {
            const check = call(
              command,
              matrixArgs(command, flag, path),
              tz,
              flag === "env" ? path : fx.assets,
            );
            move(fx.repo, tz);
            prepare(command, flag, place);
            const expected = check.direct();
            const saved = [files(state), files(input)];
            for (const cwd of time ? [worker, fx.repo] : [worker])
              for (const from of time ? zones : ["Pacific/Auckland"]) {
                move(cwd, from);
                prepare(command, flag, place);
                const result = check.rpc();
                try {
                  assert.deepEqual(result, expected);
                  assert.deepEqual([files(state), files(input)], saved);
                } catch (error) {
                  if (!(error instanceof assert.AssertionError)) throw error;
                  failures.push(
                    JSON.stringify({ place, path, tz, cwd, from, error: error.message }),
                  );
                }
              }
          }
        }
      }
      assert.equal(failures.length, 0, failures[0]);
    });
}

function approveLanding() {
  appendRow(ledger, {
    ...cleanRow(ref, fx.base, fx.head, "first"),
    ref_identity: {
      version: 1,
      kind: "pr",
      authority: "github.com",
      repo_path: "org/demo",
      item_id: "15",
      proof: { fetch: "github.com/org/demo" },
    },
  });
  return ref;
}

for (const transport of transports)
  for (const scenario of ["F1", "F2", "F3", "F4", "F5"]) {
    void (
      // quarantine: #2771 landing Date drops explicit offset
      test(
        transport + " " + scenario + " caller outcome",
        {
          todo:
            scenario === "F3"
              ? "https://github.com/swarm-ax/agent-orchestration/issues/2771: landing Date drops explicit offset"
              : false,
        },
        async () => {
          const select = scenario === "F4";
          const review = scenario === "F1" || scenario === "F5";
          const command = select ? "select" : review ? "review-round" : "land-check";
          const args = review
            ? ["--self", "--ref", "beds", "--run-id", "review"]
            : [...base[command]];
          if (scenario === "F5") args.push("--ledger", "relative.jsonl");
          if (scenario === "F3")
            args.push(
              "--available",
              "antigravity:gemini-4-neon",
              "--now",
              "2026-12-29T16:37:19+13:00",
            );
          const relative = join(fx.repo, "relative.jsonl");
          const until = new Date(Date.now() + 6 * 3600000).toISOString().slice(0, 19);
          const run = call(command, args, "UTC");
          function seed() {
            reset();
            writeFileSync(relative, "");
            if (select)
              writeFileSync(
                fx.assets,
                assets.replace("status: ok", "status: exhausted, resets_at: " + until),
              );
            if (scenario === "F2") {
              writeFileSync(fx.assets, assets.replace("high_risk: true", "high_risk: false"));
              approveLanding();
              assert.partialDeepStrictEqual(run.python(), { status: 0 });
              appendRow(ledger, {
                ...cleanRow(ref, fx.base, fx.head, "second"),
                result: "findings",
                ts: "2026-12-26T10:00:00Z",
              });
            }
            if (scenario === "F3") {
              approveLanding();
              writeFileSync(
                fx.assets,
                `preferences:
  review: {cross_family_high_risk: false}
providers:
  - id: antigravity
    status: ok
    probe: {kind: antigravity}
    groups:
      - name: Gemini Models
        models: [gemini-4-neon, gemini-4-hydrogen]
        status: exhausted
        window: 7d
        resets_at: 2026-12-29T17:00:00
followups:
  - {kind: preferred-review, ref: "${ref}", needs: "!anthropic/T4"}
`,
              );
            }
          }
          move(worker, "Pacific/Auckland");
          seed();
          const expected = run.python();
          assert.partialDeepStrictEqual(expected, { status: review ? 0 : select ? 4 : 3 });
          seed();
          const actual = await run.via(transport);
          if (select && actual === undefined) {
            assert.equal(readFileSync(ledger, "utf8"), "");
            assert.deepEqual(run.python(), expected);
            return;
          }
          assert.deepEqual(actual, expected);
          if (review) {
            const rows = readFileSync(scenario === "F5" ? relative : ledger, "utf8");
            assert.ok(rows.includes("review") && rows.includes("+00:00"), rows);
          }
          const saved = files(state);
          assert.deepEqual(run.python(), expected);
          assert.deepEqual(files(state), saved);
        },
      )
    );
  }

// Cross the actual transport boundaries once per path. The executor matrix above varies
// presence, spelling and clocks without starting thousands of separate child processes.
for (const { command, flags } of cases)
  for (const flag of [...flags.filter((f) => f !== "--now"), "env"])
    void test(command + " path across transports " + flag, async () => {
      const name = flag === "--ledger" ? "ledger.jsonl" : "file";
      const path = join("inputs", name);
      const stale = join(worker, "inputs");
      mkdirSync(stale, { recursive: true });
      writeFileSync(join(stale, name), "VERDICT: clean\n");
      const check = call(
        command,
        matrixArgs(command, flag, path),
        "UTC",
        flag === "env" ? path : fx.assets,
      );
      move(fx.repo, "UTC");
      prepare(command, flag, "both");
      const expected = check.direct() ?? check.python();
      for (const transport of transports) {
        move(worker, "Pacific/Auckland");
        prepare(command, flag, "both");
        const actual = await check.via(transport);
        assert.deepEqual(actual ?? check.python(), expected, transport);
      }
    });
