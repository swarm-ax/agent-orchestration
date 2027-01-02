import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";

import { loadGovernanceArchives } from "../../host/ledger-cache.ts";
import { Defer } from "../review/report-text.ts";
import { runWithoutPython } from "../shared/standalone.ts";
import { landCheckCmd, nodeCompositorPorts } from "./entry-p9b.ts";
import {
  cleanRow,
  github,
  makeAdapter,
  makeRepoFixture,
  runPy,
} from "./node-compositor-fixture.test.ts";

const TARGET = "github.com/org/demo#7";
const POLICY = "## Orchestration\n- Repo-name: demo\n- Land: squash merge\n";

function setup(t: test.TestContext, kind: "exec" | "github" = "exec") {
  const fx = makeRepoFixture(POLICY);
  t.after(() => rmSync(fx.dir, { recursive: true, force: true }));
  const state = JSON.stringify({
    repo: "github.com/org/demo",
    target: TARGET,
    base: fx.base,
    head: fx.head,
    base_ref: "main",
    draft: false,
    merge_queue: false,
  });
  const calls = join(fx.dir, "calls");
  const ledger = join(fx.dir, "state/ledger.jsonl");
  const receipt = join(fx.dir, "receipt.json");
  let env = fx.env;
  let adapter: string;
  if (kind === "github") {
    const bin = join(fx.dir, "bin");
    mkdirSync(bin);
    env = github({ ...fx, calls, bin }, false, true);
    adapter = "github";
  } else {
    const log = `open(${JSON.stringify(calls)}, "a").write("read\\n")`;
    adapter = makeAdapter(join(fx.dir, "read.py"), `${log}\nprint(${JSON.stringify(state)})`);
  }
  const args = [
    "--repo-dir",
    fx.repo,
    "--ref",
    TARGET,
    "--target",
    TARGET,
    "--risk",
    "low",
    "--assets",
    fx.assets,
    "--ledger",
    ledger,
    "--adapter",
    adapter,
    "--write-receipt",
    receipt,
  ];
  const writeLedger = (active: string, archive?: string) => {
    mkdirSync(dirname(ledger), { recursive: true });
    writeFileSync(ledger, active);
    if (archive !== undefined) writeFileSync(ledger + ".archive-0000000000000001", archive);
  };
  const callCount = () => (existsSync(calls) ? readFileSync(calls, "utf8") : "");
  const clean = JSON.stringify(cleanRow(TARGET, fx.base, fx.head, "rev-7")) + "\n";
  return { fx, env, ledger, receipt, calls, args, writeLedger, callCount, clean };
}

for (const [label, kind, active, archive, reason] of [
  [
    "active row with executable adapter",
    "exec",
    JSON.stringify({ event: "identity-correction", repo: "demo", ref: TARGET }) + "\n",
    undefined,
    "identity-correction",
  ],
  [
    "active row with github adapter",
    "github",
    JSON.stringify({ event: "identity-correction", repo: "demo", ref: TARGET }) + "\n",
    undefined,
    "identity-correction",
  ],
  [
    "archived row with executable adapter",
    "exec",
    "",
    JSON.stringify({ event: "identity-correction", repo: "demo", ref: TARGET }) + "\n",
    "identity-correction",
  ],
  [
    "unicode-escaped event with executable adapter",
    "exec",
    '{"event":"\\u0069dentity-correction","repo":"demo"}\n',
    undefined,
    "identity-correction",
  ],
  [
    "malformed correction line fails closed before adapter",
    "exec",
    '{"event":"identity-correction", broken\n',
    undefined,
    "malformed ledger row",
  ],
  [
    "duplicate event key with correction fails closed before adapter",
    "exec",
    '{"event":"identity-correction","event":"review-round","repo":"demo"}\n',
    undefined,
    "malformed ledger row",
  ],
] as const) {
  void test(`early defer before live adapter: ${label}`, (t) => {
    const s = setup(t, kind);
    const body = active + s.clean;
    s.writeLedger(body, archive);
    const reply = landCheckCmd(s.args, { cwd: s.fx.repo, env: s.env });
    assert.deepEqual(reply, { status: "defer", reason });
    assert.equal(s.callCount(), "");
    assert.equal(readFileSync(s.ledger, "utf8"), body);
    assert.equal(existsSync(s.ledger + ".gates.json"), false);
    assert.equal(existsSync(s.receipt), false);
    assert.equal(existsSync(s.ledger + ".write.lock.sqlite"), false);
  });
}

void test("withoutPython ignores identity-correction and calls the live adapter", (t) => {
  const s = setup(t, "exec");
  const correction = JSON.stringify({ event: "identity-correction", repo: "demo", ref: TARGET });
  s.writeLedger(correction + "\n" + s.clean);
  const reply = runWithoutPython(() => landCheckCmd(s.args, { cwd: s.fx.repo, env: s.env }));
  assert.equal(reply.status, "handled");
  assert.equal(reply.exitCode, 0, reply.stdout);
  assert.equal(s.callCount(), "read\n");
  assert.equal(existsSync(s.receipt), true);
});

void test("clean ledger calls the live adapter normally and documents #3800 write lock", (t) => {
  const s = setup(t, "exec");
  s.writeLedger(s.clean);
  const pyLedger = join(s.fx.dir, "py/ledger.jsonl");
  const pyReceipt = join(s.fx.dir, "py-receipt.json");
  mkdirSync(dirname(pyLedger), { recursive: true });
  writeFileSync(pyLedger, s.clean);
  const pyArgs = s.args.map((arg) =>
    arg === s.ledger ? pyLedger : arg === s.receipt ? pyReceipt : arg,
  );
  const python = runPy(pyArgs, s.fx.repo, s.env);
  const native = landCheckCmd(s.args, { cwd: s.fx.repo, env: s.env });
  assert.equal(native.status, "handled");
  assert.equal(native.exitCode, python.exitCode);
  assert.equal(native.stdout, python.stdout);
  assert.equal(native.stderr, python.stderr);
  assert.equal(s.callCount(), "read\nread\n");
  assert.equal(existsSync(pyLedger + ".write.lock.sqlite"), false);
  const lock = s.ledger + ".write.lock.sqlite";
  assert.equal(existsSync(lock), true);
  assert.equal(statSync(lock).mode & 0o777, 0o600);
});

void test("D-3800-receipt-write-lock is declared beside D-3823-correction-text", () => {
  const file = resolve(import.meta.dirname, "../../../tooling/parity/deliberate-diffs.json");
  const parsed = JSON.parse(readFileSync(file, "utf8")) as {
    gate_exceptions: { id: string; ref: string; commands: string[]; difference: string }[];
  };
  const lock = parsed.gate_exceptions.find((entry) => entry.id === "D-3800-receipt-write-lock");
  assert.ok(lock !== undefined);
  assert.equal(lock.ref, "#3800");
  assert.deepEqual(lock.commands, ["land-check"]);
  assert.ok(lock.difference.includes("ledger.jsonl.write.lock.sqlite"), lock.difference);
  const corr = parsed.gate_exceptions.find((entry) => entry.id === "D-3823-correction-text");
  assert.deepEqual(corr?.commands, ["land-check"]);
});

void test("direct landingInputs without withSnapshot still defers on identity-correction", (t) => {
  const s = setup(t, "exec");
  s.writeLedger(
    JSON.stringify({ event: "identity-correction", repo: "demo", ref: TARGET }) + "\n" + s.clean,
  );
  const out: string[] = [];
  const ports = nodeCompositorPorts({
    cwd: s.fx.repo,
    env: s.env,
    out: (line) => void out.push(line),
  });
  assert.throws(
    () =>
      ports.landingInputs({
        repo: s.fx.repo,
        ledger: s.ledger,
        assets: s.fx.assets,
        ref: TARGET,
        target: TARGET,
        risk: "low",
        adapter: s.args[s.args.indexOf("--adapter") + 1],
        write_receipt: s.receipt,
      }),
    (error: unknown) => error instanceof Defer && error.message === "identity-correction",
  );
  assert.equal(s.callCount(), "");
  assert.equal(existsSync(s.receipt), false);
});

void test("R1-1: --entry 1 without --clear-followup defers before recordGate on identity-correction", (t) => {
  const s = setup(t, "exec");
  const body =
    JSON.stringify({ event: "identity-correction", repo: "demo", ref: TARGET }) + "\n" + s.clean;
  s.writeLedger(body);
  const reply = landCheckCmd([...s.args, "--entry", "1"], { cwd: s.fx.repo, env: s.env });
  assert.deepEqual(reply, { status: "defer", reason: "identity-correction" });
  assert.equal(readFileSync(s.ledger, "utf8"), body);
  assert.equal(existsSync(s.ledger + ".gates.json"), false);
  assert.equal(existsSync(s.ledger + ".gates.lock"), false);
  assert.equal(existsSync(s.ledger + ".write.lock.sqlite"), false);
  assert.equal(s.callCount(), "");
  assert.equal(existsSync(s.receipt), false);
});

void test("R1-1: clean ledger with --entry 1 without --clear-followup keeps preflight hold", (t) => {
  const s = setup(t, "exec");
  s.writeLedger(s.clean);
  const reply = landCheckCmd([...s.args, "--entry", "1"], { cwd: s.fx.repo, env: s.env });
  assert.equal(reply.status, "handled");
  assert.equal(reply.exitCode, 3);
  assert.equal(s.callCount(), "");
  assert.equal(existsSync(s.ledger + ".gates.json"), true);
});

for (const [label, line] of [
  [
    "duplicate literal event key",
    '{"event":"identity-correction","event":"review-round","repo":"demo"}\n',
  ],
  [
    "unicode-escaped second event key targeting usage",
    '{"event":"identity-correction","ev\\u0065nt":"usage","repo":"demo"}\n',
  ],
] as const) {
  void test(`R1-2: rotated archive with ${label} fails closed before adapter (cold and warm cache)`, (t) => {
    const s = setup(t, "exec");
    s.writeLedger(s.clean, line);
    const archive = s.ledger + ".archive-0000000000000001";
    // Simulate a pre-existing lossy v2 governance-summary cache file from before this fix.
    const cacheDir = join(s.fx.dir, "home/.cache/agent-orchestration/ledger-summary");
    mkdirSync(cacheDir, { recursive: true });
    loadGovernanceArchives([archive], s.env);
    const cold = landCheckCmd(s.args, { cwd: s.fx.repo, env: s.env });
    assert.deepEqual(cold, { status: "defer", reason: "malformed ledger row" });
    assert.equal(s.callCount(), "");
    assert.equal(existsSync(s.receipt), false);
    const warm = landCheckCmd(s.args, { cwd: s.fx.repo, env: s.env });
    assert.deepEqual(warm, { status: "defer", reason: "malformed ledger row" });
    assert.equal(s.callCount(), "");
    assert.equal(existsSync(s.receipt), false);
  });
}
