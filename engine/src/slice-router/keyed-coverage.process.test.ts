import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";

import contract from "../../contracts/cli-v1.json" with { type: "json" };
import {
  dispatchSliceA,
  dispatchSliceB,
  dispatchSliceC,
  isSliceB,
  PORTED_COMMANDS,
  type RouteContext,
  SLICE_A_COMMANDS,
} from "./entry.ts";
import manifest from "./host-shape/must-answer.json" with { type: "json" };
import { buildHost, tree } from "./host-shape/tree.ts";
import { runKeyed } from "./keyed-cli.ts";

// Which mutators have the `vars(args)` fingerprint of `orch_idempotency._fingerprint` in TypeScript
// (#618 B2c). Every other keyed form must defer before its first effect, for this fixed reason: a
// port of a fingerprint moves its command, or its row, here in the same change.
const ARGPARSE = "flag needs argparse";
const COVERED_ROWS = [
  "log --event friction --ref item-7 --note one line",
  "log --event friction --category navigation --severity P9 --note water",
  "log --event friction --ref sample-pruning --category navigation --severity P9 --note Check the path",
  "item harvest item-7 --state in progress",
  "item irrigation item-20 --state in progress",
  "item compost item-21 --state in progress",
];
const GATES = ["select", "dispatch-check", "review-round", "land-check"];
/** The gate rows Python still runs first; Node answers every other gate row of the manifest. */
const GATE_DEFERS: readonly string[] = [
  "select --rubric",
  "dispatch-check --ref item-7 --expected codex:gpt-6-2-sol@low,default",
  "dispatch-check --ref item-7 --expected claude:claude-opus-5-5@high",
  "dispatch-check --ref item-7 --expected claude:claude-opus-5-5@high --provider claude --model claude-opus-5-5 --effort high",
  "review-round --ref item-7 --text-only",
  "review-round --ref item-7 --forge-state forge.json",
  "review-round --ref item-7 --selection sel-fixture-1",
  "land-check --ref github.com/maintainers/orchard#7 --target github.com/maintainers/orchard#7 --risk low --plan-ref item-7 --adapter github --write-receipt {box}/receipt.json",
  "land-check --plan --ref item-7 --risk low",
  "land-check --ref item-7 --risk low --target github.com/maintainers/orchard#7 --adapter github --operation merge --assets absent.yaml",
];
const DEFERS: Record<string, readonly string[]> = {
  board: [ARGPARSE],
  check: [ARGPARSE],
  decide: [ARGPARSE, "flag with decide --reject needs Python"],
  defer: [ARGPARSE],
  digest: [ARGPARSE],
  "dispatch-check": [ARGPARSE],
  escalate: [ARGPARSE],
  exhaust: ["flag --idempotency-key=k"],
  failure: ["unsupported flag --idempotency-key=k"],
  followups: ["unsupported flag --idempotency-key"],
  handback: [ARGPARSE],
  item: [ARGPARSE],
  "land-check": ["--idempotency-key"],
  launch: [ARGPARSE],
  "ledger-check": [ARGPARSE],
  log: [ARGPARSE, "invalid choice"],
  "operator-turn": [ARGPARSE],
  pause: [ARGPARSE],
  plan: [ARGPARSE],
  policy: [ARGPARSE],
  probe: ["flag", "probe option needs argparse or the Python probe"],
  "prod-check": [ARGPARSE],
  report: [ARGPARSE],
  resume: [ARGPARSE],
  "retro-check": [ARGPARSE],
  "review-round": ["idempotency_key is not ported"],
  scope: ["scope --idempotency-key needs Python"],
  select: ["flag value needs argparse"],
  snapshot: [ARGPARSE],
  status: [ARGPARSE],
  tick: [ARGPARSE],
  usage: [ARGPARSE],
  worktrees: ["worktrees arguments need Python"],
};
/** `_READ_ONLY` in `orch_command_dispatcher.py`: a key changes nothing they could repeat. */
const READ_ONLY = ["backlog", "classify", "history", "plan-check", "severity", "surface"];
const RETIRED = ["correct-identity", "export-sessions", "rebalance", "schedule-codex"];
/** Never routed to TypeScript: Python answers them, keyed or not. */
const UNROUTED = ["hook", "runtime-evidence"];

void test("every command is a pinned mutator, read-only, retired or never routed", () => {
  const known = [...Object.keys(DEFERS), ...READ_ONLY, ...RETIRED, ...UNROUTED];
  assert.deepEqual(known.sort(), Object.keys(contract.orch).sort());
  for (const command of [...RETIRED, ...UNROUTED]) assert.ok(!PORTED_COMMANDS.includes(command));
  for (const command of [...Object.keys(DEFERS), ...READ_ONLY])
    assert.ok(PORTED_COMMANDS.includes(command), command);
});

const base = mkdtempSync(join(tmpdir(), "keyed-coverage-"));
after(() => rmSync(base, { recursive: true, force: true }));
const box = join(base, "box");
const home = join(box, "home");
const bin = join(base, "bin");
mkdirSync(bin);
writeFileSync(join(bin, "gh"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
const env: Record<string, string> = {
  PATH: `${bin}:/usr/local/bin:/usr/bin:/bin`,
  HOME: home,
  XDG_STATE_HOME: join(home, ".local/state"),
  XDG_CONFIG_HOME: join(home, ".config"),
  LANG: "C.UTF-8",
  T3CODE_THREAD_ID: "t-1",
};
// The handlers run in this process and some read its environment.
for (const name of Object.keys(process.env)) delete process.env[name];
Object.assign(process.env, env);

/** The host without the permanent lock files a gate opens before its handler defers. */
const unlocked = () =>
  Object.fromEntries(
    Object.entries(tree(box)).filter(
      ([path]) => !path.endsWith("/.idempotency") && !path.includes("/.idempotency/lock-"),
    ),
  );

type Dispatch = Parameters<typeof runKeyed>[2];
const sliceA = new Set<string>(SLICE_A_COMMANDS);
const dispatch: Dispatch = (command, argv, ctx) =>
  sliceA.has(command)
    ? dispatchSliceA(command, argv, ctx)
    : isSliceB(command)
      ? dispatchSliceB(command, argv, ctx)
      : dispatchSliceC(command, argv, ctx);

type EngineChoice = Pick<RouteContext, "assets" | "defaultEngine" | "allowPython">;

function checkKeyedForms(choice: EngineChoice) {
  const now = `${new Date(Date.now() - 60_000).toISOString().slice(0, 19)}+00:00`;
  const route = {
    ...choice,
    env,
    nativeAvailable: false,
    nodeAvailable: true,
  };
  const build = () => {
    process.chdir(base);
    const built = buildHost(box, now, env.PATH ?? "");
    process.chdir(join(box, "orchard"));
    return built;
  };
  let shas = build();
  let before = tree(box);
  const answered: string[] = [];
  const gateDefers: string[] = [];
  const seen = new Map<string, Set<string>>();
  for (const { args, retired } of manifest as { args: string[]; retired?: string }[]) {
    const label = args.join(" ");
    if (retired !== undefined || args.includes("--help")) continue;
    const [command = "", ...rest] = args.map((arg) =>
      arg.replaceAll("{base}", shas.base).replaceAll("{head}", shas.head).replaceAll("{box}", box),
    );
    const argv = [...rest, "--idempotency-key=k"];
    const context = { cwd: join(box, "orchard"), route };
    // An empty key is still a key: whatever handler it falls into leaves it to Python.
    const empty = dispatch(command, [...rest, "--idempotency-key="], context);
    assert.equal(empty.status, "defer", `${label} with an empty key`);
    assert.deepEqual(unlocked(), before, `${label} with an empty key`);
    // Without Python a gate's own defer comes back from the keyed flow: still unanswered.
    const keyed = runKeyed(command, argv, dispatch, context);
    if (keyed !== undefined && keyed.status !== "defer") {
      if (!GATES.includes(command)) answered.push(label);
      shas = build();
      before = tree(box);
      continue;
    }
    if (GATES.includes(command)) gateDefers.push(label);
    const plain = dispatch(command, argv, context);
    assert.ok(plain.status === "defer", `${label} ran without its receipt`);
    seen.set(command, (seen.get(command) ?? new Set()).add(plain.reason));
    assert.deepEqual(unlocked(), before, label);
  }
  assert.deepEqual(answered.sort(), COVERED_ROWS.sort());
  assert.deepEqual(gateDefers, GATE_DEFERS);
  for (const [command, reasons] of seen)
    if (!READ_ONLY.includes(command))
      assert.deepEqual([...reasons].sort(), [...(DEFERS[command] ?? [])].sort(), command);
}

void test("a keyed form answers once or defers for its pinned reason with nothing written", () => {
  checkKeyedForms({ assets: { preferences: { runtime: { engine: "ts" } } } });
});

void test("TypeScript-only routing preserves keyed answers and deferrals without an engine pin", () => {
  checkKeyedForms({ assets: {}, defaultEngine: "ts", allowPython: false });
});

void test("keyed Python pins and deferred forms leave no effects with either bridge policy", async () => {
  const { runNodePorted } = await import("./wire-node.ts");
  const { base: ref } = buildHost(box, new Date().toISOString(), env.PATH ?? "");
  const before = tree(box);
  const log = ["log", "--event", "friction", "--ref", "item-7", "--note", "one line"];
  const migration =
    "error: Python is unavailable in this release\naction: install the last Python release with " +
    "npx skills add swarm-ax/agent-orchestration@v0.0.0-fixture or see references/no-python.md\n";
  for (const [args, runtime, diagnostic] of [
    [log, "engine: python", migration],
    [log, "slice_overrides: {log: python}", migration],
    [["scope", "--base", ref], "", "error: scope --idempotency-key needs Python\n"],
  ] as const) {
    for (const allowPython of [false, true]) {
      let stderr = "";
      const status = await runNodePorted([...args, "--idempotency-key=k"], {
        env,
        cwd: join(box, "orchard"),
        defaultEngine: "ts",
        allowPython,
        lastPython: { tag: "v0.0.0-fixture", migrationReference: "references/no-python.md" },
        read: () => Buffer.from(`preferences: {runtime: {${runtime}}}\n`),
        stdout: (text) => assert.fail(text),
        stderr: (text) => (stderr += text),
      });
      assert.deepEqual(tree(box), before, runtime);
      assert.deepEqual([status, stderr], allowPython ? [undefined, ""] : [1, diagnostic], runtime);
    }
  }
});
