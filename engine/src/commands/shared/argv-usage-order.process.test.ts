import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { skillFile } from "../../skill-dir.ts";
import { runPorted } from "../../slice-router/wire.ts";
import { parseArgparse, type ArgparseSpec } from "./argv.ts";
import { guarded, handled } from "./result.ts";
import { usageBeforeConfig } from "./usage-order.ts";

const ITEM_SPEC: ArgparseSpec = {
  command: "item",
  usage:
    "orch.py item <plan> <id-or-title> [options] | item lifecycle <plan> (--event-file JSON | --snapshot JSON) | item sync <plan> [--receipt] [--apply] | item ready <plan> | item handoff <plan>",
  valued: {
    ...Object.fromEntries(
      "--assets --now --repo --repo-dir --plans-dir --state --note --ref --needs-owner --after --thread --owner-thread --thread-harness --replace-thread --ledger --catalog"
        .split(" ")
        .map((name) => [name, null]),
    ),
    "--role": ["implementer", "reviewer", "orchestrator"],
    "--complexity": ["trivial", "standard", "hard", "frontier"],
    "--risk": ["low", "medium", "high"],
  },
  switches: ["--full", "--new", "--no-needs-owner", "--json", "--apply", "--receipt"],
  aliases: { "--repo-dir": "--repo" },
  exclusive: [["--needs-owner", "--no-needs-owner"]],
  dash: ["--ref"],
  positionals: ["plan"],
  required: [],
};

const SCRIPT = skillFile("scripts/orch.py");

function runPython(args: readonly string[], env: Record<string, string>) {
  return spawnSync("python3", [SCRIPT, ...args], {
    env: { ...process.env, ...env, AO_ENGINE: "python" },
    encoding: "utf8",
  });
}

async function runNoPython(args: readonly string[], env: Record<string, string>, cwd: string) {
  let stdout = "";
  let stderr = "";
  const exitCode = await runPorted(args, {
    native: false,
    node: true,
    allowPython: false,
    env,
    cwd,
    load: () => Promise.resolve(() => ({ status: "defer", reason: "unexpected dispatch" })),
    stdout: (chunk) => (stdout += chunk),
    stderr: (chunk) => (stderr += chunk),
  });
  return { exitCode, stdout, stderr };
}

function withHome(fn: (home: string) => void | Promise<void>) {
  const home = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "ao-argv-order-"));
  const result = fn(home);
  if (result instanceof Promise)
    return result.finally(() => rmSync(home, { recursive: true, force: true }));
  rmSync(home, { recursive: true, force: true });
  return undefined;
}

await test("invalid assets do not block help or usage errors in log, failure, retro-check", () =>
  withHome(async (home) => {
    const assets = join(home, "assets.yaml");
    for (const bad of ["- bad\n", "providers:\n  - id: dup\n  - id: dup\n"]) {
      writeFileSync(assets, bad);
      for (const explicit of [true, false]) {
        const env = { HOME: home, AGENT_ORCHESTRATION_ASSETS: assets };
        const extra = explicit ? ["--assets", assets] : [];
        for (const cmd of ["log", "failure", "retro-check"] as const) {
          const args = [cmd, "--full", "--help", ...extra];
          const py = runPython(args, env);
          const ts = await runNoPython(args, env, home);
          assert.equal(py.status, 0, py.stderr);
          assert.equal(ts.exitCode, 0, `${cmd}: ${ts.stderr}`);
          assert.ok(ts.stdout.includes("P4: Cosmetic or cleanup"), `${cmd} missing default scale`);
        }
        const badSev = ["retro-check", "--severity", "bad", ...extra];
        const pySev = runPython(badSev, env);
        const tsSev = await runNoPython(badSev, env, home);
        assert.equal(pySev.status, 2, pySev.stderr);
        assert.equal(tsSev.exitCode, 2, tsSev.stderr);
        assert.equal(tsSev.stderr, pySev.stderr);
      }
    }
  }));

await test("valid severity_scale and harness overlay appear in help and retro-check errors", () =>
  withHome(async (home) => {
    const assets = join(home, "assets.yaml");
    const scale = (indent: string, label: string) =>
      [0, 1, 2, 3, 4].map((i) => `${indent}P${i}: ${label} ${i}\n`).join("");
    writeFileSync(
      assets,
      `preferences:\n  severity_scale:\n${scale("    ", "Base")}harnesses:\n  demo:\n    preferences:\n      severity_scale:\n${scale("        ", "Overlay")}`,
    );
    const baseEnv = { HOME: home, AGENT_ORCHESTRATION_ASSETS: assets };
    for (const [env, expected] of [
      [baseEnv, "P4: Base 4"],
      [{ ...baseEnv, AGENT_ORCHESTRATION_HARNESS: "demo" }, "P4: Overlay 4"],
    ] as const) {
      for (const cmd of ["log", "failure", "retro-check"] as const) {
        const ts = await runNoPython([cmd, "--full", "--help"], env, home);
        assert.equal(ts.exitCode, 0, ts.stderr);
        assert.ok(ts.stdout.includes(expected), `${cmd} missing ${expected}`);
      }
      const tsErr = await runNoPython(["retro-check", "--severity", "bad"], env, home);
      assert.equal(tsErr.exitCode, 2);
      assert.ok(tsErr.stderr.includes(expected), `retro-check missing ${expected}`);
    }
  }));

await test("usage errors win over invalid assets; valid usage still surfaces config error", () =>
  withHome(async (home) => {
    const assets = join(home, "assets.yaml");
    writeFileSync(assets, "- bad\n");
    const env = { HOME: home, AGENT_ORCHESTRATION_ASSETS: assets };
    const cases: string[][] = [
      ["log", "--event", "bogus"],
      ["log", "--eve", "bogus"],
      ["log", "--rol", "bogus"],
      ["log", "--r=x"],
      ["log", "--bogus", "--refx=x"],
      ["log", "--unknown=1", "--event", "bogus"],
      ["log", "-h=1"],
      ["--harness", "t3", "log", "--event", "bogus"],
      ["failure", "boom", "--ref", "x", "--bogus"],
      ["failure", "boom", "--ref", "x", "--repo"],
      ["failure", "boom", "--rol", "bogus", "--ref", "x"],
      ["failure", "boom", "--re", "x"],
      ["failure", "--bogus"],
      ["retro-check", "--repo", "r", "--bogus"],
      ["retro-check", "--he"],
      ["retro-check", "--repo", "r", "--catalog", "x"],
      ["retro-check", "--repo", "r", "--r", "x"],
      ["retro-check", "--repo", "r", "--paths", "--", "x"],
      ["retro-check", "--repo", "r", "--severity", "P"],
      ["log", "--ui=true"],
      ["log", "--findings", "abc"],
      ["log", "--issue", "#1", "--unlinked"],
      ["log", "--event"],
      ["failure", "--dry-run=1", "msg", "--ref", "x"],
      ["failure", "--ref", "x"],
      ["failure", "msg"],
      ["failure", "msg", "--ref", "x", "--role", "bogus"],
      ["retro-check"],
      ["retro-check", "--severity", "P4"],
      ["retro-check", "--dispatch", "a", "--file", "b"],
      ["retro-check", "--rows", "1", "--issue", "#2"],
    ];
    for (const args of cases) {
      const py = runPython(args, env);
      const ts = await runNoPython(args, env, home);
      assert.equal(py.status, 2, `python ${args.join(" ")}: ${py.stderr}`);
      assert.equal(ts.exitCode, 2, `ts ${args.join(" ")}: ${ts.stderr}`);
      assert.equal(ts.stderr, py.stderr, `mismatch on ${args.join(" ")}`);
    }
    const pyHelp = runPython(["retro-check", "--hel"], env);
    const tsHelp = await runNoPython(["retro-check", "--hel"], env, home);
    assert.equal(pyHelp.status, 0, pyHelp.stderr);
    assert.equal(tsHelp.exitCode, 0, tsHelp.stderr);
    assert.ok(tsHelp.stdout.includes("usage: orch.py retro-check"));
    for (const args of [
      ["log", "--assets=", "--bogus"],
      ["failure", "boom", "--ref", "x", "--ledger", "", "--bogus"],
    ]) {
      const py = runPython(args, env);
      const ts = await runNoPython(args, env, home);
      assert.equal(py.status, 1);
      assert.equal(ts.exitCode, py.status);
      assert.equal(ts.stdout, py.stdout);
      assert.equal(ts.stderr, py.stderr);
    }
    for (const valid of [
      ["log", "--repo", "r", "--eve", "select"],
      ["log", "--note", "- did a thing"],
      ["log", "--note", "--not-an-option with spaces"],
      ["log", "--findings", " ١_٢"],
      ["failure", "boom", "--ref", "- item one"],
      ["failure", "boom", "--ref", "x", "--select", "--available a:b --risk low"],
      ["retro-check", "--repo", "r", "--owner-approved", "- yes ok"],
      ["retro-check", "--repo", "r", "--signature", "- k: s: r"],
      ["failure", "boom", "--ref", "x"],
      ["retro-check", "--repo", "r"],
      ["retro-check", "--repo", "r", "--paths", "a", "b"],
    ]) {
      const pre = usageBeforeConfig(valid[0] ?? "", valid.slice(1), env, home, assets);
      assert.equal(pre, undefined, `valid usage should pass through: ${valid.join(" ")}`);
      const ts = await runNoPython(valid, env, home);
      assert.equal(
        ts.exitCode,
        1,
        `invalid assets should fail after valid usage: ${valid.join(" ")}`,
      );
      assert.ok(ts.stderr.includes("expected a top-level mapping"), ts.stderr);
    }
  }));

await test("item parseArgparse matches Python usage errors and accepts argparse forms", () =>
  withHome((home) => {
    const assets = join(home, "assets.yaml");
    writeFileSync(assets, "- bad\n");
    const env = { HOME: home, AGENT_ORCHESTRATION_ASSETS: assets };
    for (const args of [
      ["item", "p", "a", "--needs-owner", "q", "--no-needs-owner"],
      ["item", "p", "a", "--role", "bogus"],
      ["item", "p", "a", "--json=yes"],
      ["item", "p", "a", "--state"],
    ]) {
      const py = runPython(args, env);
      const ts = guarded(() => {
        parseArgparse(ITEM_SPEC, args.slice(1));
        return handled(0, []);
      });
      assert.equal(py.status, 2, py.stderr);
      assert.equal(ts.status, "handled");
      assert.equal(ts.exitCode, 2);
      assert.equal(ts.stderr, py.stderr, `mismatch on ${args.join(" ")}`);
    }
    const ok = parseArgparse(ITEM_SPEC, [
      "p",
      "a",
      "--ref",
      "-",
      "--note",
      "-1",
      "--state",
      "pending",
      "--state",
      "done",
      "--repo-dir",
      ".",
      "--",
      "--not-a-flag",
    ]);
    assert.equal(ok.help, false);
    assert.equal(ok.flags.get("--ref"), "-");
    assert.equal(ok.flags.get("--note"), "-1");
    assert.equal(ok.flags.get("--state"), "done");
    assert.equal(ok.flags.get("--repo"), ".");
    assert.deepEqual(ok.positionals, ["p", "a", "--not-a-flag"]);
  }));

await test("parseArgparse resolves unique long prefixes and rejects ambiguous ones when complete", () => {
  const spec = {
    command: "demo",
    valued: { "--alpha": null, "--alpha-two": null, "--beta": null },
    switches: ["--flag"],
    required: [],
    complete: true,
  };
  assert.equal(parseArgparse(spec, ["--bet", "ok"]).flags.get("--beta"), "ok");
  assert.equal(parseArgparse(spec, ["--fl"]).flags.get("--flag"), true);
  const ambig = guarded(() => {
    parseArgparse(spec, ["--al", "x"]);
    return handled(0, []);
  });
  assert.equal(ambig.status, "handled");
  assert.equal(ambig.exitCode, 2);
  assert.ok(ambig.stderr.includes("ambiguous option: --al could match --alpha, --alpha-two"));
  const unknown = guarded(() => {
    parseArgparse(spec, ["--nope"]);
    return handled(0, []);
  });
  assert.equal(unknown.status, "handled");
  assert.equal(unknown.exitCode, 2);
  assert.ok(unknown.stderr.includes("unrecognized arguments: --nope"));
});
