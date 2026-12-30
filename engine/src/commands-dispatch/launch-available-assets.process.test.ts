import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { skillFile } from "../skill-dir.ts";
import { runLaunch } from "./launch.ts";

// With `--available`, Python validates assets.yaml before anything else: each answer here is either
// native with Python's bytes and exit status, or a defer. `AO_TEST_NATIVE_BINARY` adds the binary.
const provider = "providers:\n  - id: codex\n    status: ok\n";
const invalid: Record<string, string> = {
  status: "providers:\n  - id: codex\n    status: bogus\n",
  policy: provider + "    policy: bogus\n",
  "service tier": provider + "    service_tier: bogus\n",
  efforts: provider + "    efforts: []\n",
  "model efforts": provider + "    model_efforts: {gpt-6-2-sol: [bogus]}\n",
  "probe home": provider + "    probe: {home: /x}\n",
  "max concurrent": provider + "    max_concurrent: 0\n",
  "tpm limit": provider + "    tpm_limit: -1\n",
  "group status": provider + "    groups: [{name: a, models: [b], status: bogus}]\n",
  "avoided models": provider + "preferences:\n  models: bad\n",
  "tier floors": provider + "preferences:\n  tier_floors: {T1: nope}\n",
};
const brief =
  "GOAL: g\nCONTEXT: c\nDO: d\nDO-NOT: n\nDONE-WHEN: w\nVERIFY: v\nREPORT: r\nRUBRIC: u\n";
const reviewer = [
  "role: reviewer",
  "implementer: unknown-impl",
  "brief: b.txt",
  "rubric: {tier: T2, risk: medium}",
  "available: [codex:gpt-6-2-sol]",
  "",
].join("\n");

function box(t: { after: (fn: () => void) => void }, assets: string) {
  const cwd = mkdtempSync(join(tmpdir(), "ao-launch-assets-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, "state"));
  const assetsPath = join(cwd, "assets.yaml");
  writeFileSync(assetsPath, assets);
  writeFileSync(join(cwd, "b.txt"), brief);
  writeFileSync(join(cwd, "rev.launch.yaml"), reviewer);
  writeFileSync(join(cwd, "offers.txt"), "codex:gpt-6-2-sol\n");
  const env = {
    PATH: process.env.PATH ?? "",
    HOME: cwd,
    AGENT_ORCHESTRATION_ASSETS: assetsPath,
    AGENT_ORCHESTRATION_LOG: join(cwd, "state", "log.jsonl"),
  };
  return { cwd, env, assetsPath, ledger: env.AGENT_ORCHESTRATION_LOG, repoRoot: "" };
}

const offers = ["codex:gpt-6-2-sol", "@offers.txt"];
const calls = (offer: string): string[][] => [
  ["--check-brief", "b.txt", "--available", offer],
  ["rev.launch.yaml", "--print-brief", "--harness", "t3", "--available", offer],
  ["rev.launch.yaml", "--available", offer],
];

function same(ctx: ReturnType<typeof box>, args: string[], mustAnswer: boolean): void {
  const run = (command: string, argv: string[], env: Record<string, string>) =>
    spawnSync(command, argv, { cwd: ctx.cwd, env, encoding: "utf8" });
  const script = skillFile("scripts/orch.py");
  const py = run("python3", [script, "launch", ...args], { ...ctx.env, AO_ENGINE: "python" });
  const result = runLaunch(args, ctx);
  const label = args.join(" ");
  if (mustAnswer) assert.equal(result.status, "handled", `${label}: ${JSON.stringify(result)}`);
  if (result.status === "handled")
    assert.deepEqual(
      [result.exitCode, result.stdout, result.stderr],
      [py.status, py.stdout, py.stderr],
      label,
    );
  const binary = process.env.AO_TEST_NATIVE_BINARY;
  if (binary === undefined) return;
  // A defer reaches the stub, which exits 97; anything else must be Python's answer.
  const stub = join(ctx.cwd, "stub.py");
  writeFileSync(stub, "raise SystemExit(97)\n");
  const native = run(binary, ["launch", ...args], { ...ctx.env, AO_PYTHON_CLI: stub });
  if (mustAnswer) assert.notEqual(native.status, 97, label);
  if (native.status !== 97)
    assert.deepEqual(
      [native.status, native.stdout, native.stderr],
      [py.status, py.stdout, py.stderr],
      `binary: ${label}`,
    );
}

for (const [name, assets] of Object.entries(invalid)) {
  await test(`--available with invalid assets (${name}) matches Python or defers`, (t) => {
    const ctx = box(t, assets);
    for (const offer of offers) for (const args of calls(offer)) same(ctx, args, false);
  });
}

await test("--available with valid assets stays native, unknown implementer included", (t) => {
  const ctx = box(t, provider);
  for (const offer of offers) for (const args of calls(offer)) same(ctx, args, true);
});

await test("an unknown implementer without --available keeps its own wording", (t) => {
  const ctx = box(t, provider);
  same(ctx, ["rev.launch.yaml", "--print-brief", "--harness", "t3"], true);
});

await test("--available without an assets file stays native", (t) => {
  const ctx = box(t, provider);
  rmSync(ctx.assetsPath);
  same(ctx, ["--check-brief", "b.txt", "--available", "codex:gpt-6-2-sol"], true);
});
