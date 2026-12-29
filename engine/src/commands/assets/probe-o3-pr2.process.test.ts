import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import type { CommandResult } from "../shared/result.ts";
import { runProbeCapabilities } from "./probe-capabilities.ts";
import { runLiveProbeCommand } from "./probe-live.ts";

const ORCH = fileURLToPath(
  new URL("../../../../skills/agent-orchestration/scripts/orch.py", import.meta.url),
);
const NOW = "2026-12-25T12:00:00+00:00";
const MANUAL = `version: 1
providers:
  - id: manual
    status: exhausted
    exhausted_until: 2026-12-01T00:00:00+00:00
  - id: claude
    probe: {kind: claude, config_dir: "~/.claude_other"}
    policy: avoid
`;
const GRANTS = `preferences:
  approved_emergency:
    - gpt-6-3-astra
    - {target: "claude-opus-5-5@max", when: {complexity: [frontier]}}
    - {target: gpt-6-3-astra, until: "2027-01-01T00:00:00Z"}
  approved_fast: [manual]
`;
const DATED = `followups:
  - {kind: review, ref: a, needs: any, recorded_at: "2026-12-24T00:00:00+00:00"}
`;

type Files = Readonly<Record<string, string>>;

function sandbox(t: TestContext, files: Files): string {
  const dir = mkdtempSync(join(tmpdir(), "ao-probe-o3-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), body, { mode: 0o600 });
  }
  return dir;
}

const envFor = (home: string, harness: string | undefined): Record<string, string> => ({
  HOME: home,
  PATH: "/usr/bin:/bin",
  TZ: "UTC",
  LC_ALL: "C",
  AO_LEDGER_CACHE: "0",
  ...(harness === undefined ? {} : { AGENT_ORCHESTRATION_HARNESS: harness }),
});

function tree(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name);
    if (entry.isFile() && !entry.name.includes(".lock"))
      out[path.slice(root.length)] = readFileSync(path, "utf8").replaceAll(root, "<D>");
  }
  return out;
}

// Includes lock files and directories: a deterministic defer must leave no trace at all.
const layout = (root: string): string[] =>
  readdirSync(root, { recursive: true, encoding: "utf8" }).sort();

const argsFor = (dir: string, extra: readonly string[]): string[] => [
  ...extra,
  "--assets",
  join(dir, "assets.yaml"),
  "--now",
  NOW,
];

function native(dir: string, extra: readonly string[], harness: string | undefined): CommandResult {
  const env = envFor(dir, harness);
  const args = argsFor(dir, extra);
  return extra.includes("--capabilities")
    ? runProbeCapabilities(args, { cwd: dir, env, home: dir })
    : runLiveProbeCommand(args, { env, home: dir });
}

function parity(t: TestContext, files: Files, extra: readonly string[] = []): string {
  const py = sandbox(t, files);
  const ts = sandbox(t, files);
  const oracle = spawnSync("python3", [ORCH, "probe", ...argsFor(py, extra)], {
    cwd: py,
    env: envFor(py, "t3"),
    encoding: "utf8",
  });
  const got = native(ts, extra, "t3");
  assert.ok(got.status === "handled");
  assert.equal(got.exitCode, oracle.status);
  assert.equal(got.stdout.replaceAll(ts, "<D>"), oracle.stdout.replaceAll(py, "<D>"));
  assert.equal(got.stderr, oracle.stderr);
  assert.deepEqual(tree(ts), tree(py));
  return got.stdout;
}

function defers(t: TestContext, files: Files, extra: readonly string[] = [], harness = "t3"): void {
  const dir = sandbox(t, files);
  const before = [layout(dir), tree(dir)];
  assert.equal(native(dir, extra, harness || undefined).status, "defer");
  assert.deepEqual([layout(dir), tree(dir)], before);
}

const assets = (...parts: string[]): Files => ({ "assets.yaml": parts.join("") });

void test("live probe keeps inert grants and dated follow-ups native", (t) => {
  const out = parity(t, assets(MANUAL, GRANTS, DATED));
  assert.ok(out.includes("manual: expired lockout cleared"));
});

void test("live probe stamps undated follow-ups in the same write", (t) => {
  const undated = "followups:\n  - {kind: review, ref: b, needs: any}\n";
  parity(t, assets(MANUAL, undated));
  parity(t, assets("version: 1\nproviders:\n  - id: manual\n", undated));
  parity(t, assets(MANUAL, "followups: [{kind: review, ref: c, needs: any}]\n"));
});

void test("a pool's own claude directory answers a targeted probe", (t) => {
  const out = parity(t, assets(MANUAL.replace("    policy: avoid\n", "")), [
    "--provider",
    "claude",
  ]);
  assert.ok(out.includes("no OAuth credentials in"));
  assert.ok(out.includes(".claude_other"));
  parity(t, assets(MANUAL), ["--provider", "manual"]);
});

void test("probe --capabilities ignores inert grants and dated follow-ups", (t) => {
  parity(t, assets("version: 1\nproviders:\n", GRANTS, DATED), ["--capabilities"]);
});

void test("grants a probe would rewrite defer with zero writes", (t) => {
  for (const until of ['"2026-12-01T00:00:00Z"', "next-reset", '"reset:week"', '"2027-01-01"']) {
    const grant = `preferences:\n  approved_emergency:\n    - {target: gpt-6-3-astra, until: ${until}}\n`;
    defers(t, assets(MANUAL, grant));
    defers(t, assets("version: 1\nproviders:\n", grant), ["--capabilities"]);
  }
  const scoped = `harnesses:
  t3:
    preferences:
      approved_fast:
        - {target: manual, until: "2026-12-01T00:00:00Z"}
`;
  defers(t, assets(MANUAL, scoped));
});

void test("follow-ups Python lists, and undated ones without a write, still defer", (t) => {
  defers(t, assets(MANUAL, DATED), [], "");
  defers(t, assets(MANUAL, "followups:\n  - {needs: any, after: later}\n"));
  defers(t, assets("providers:\nfollowups:\n  - {needs: any}\n"), ["--capabilities"]);
});

void test("a fast default in a pool's claude directory defers", (t) => {
  defers(t, { ...assets(MANUAL), ".claude_other/settings.json": '{"fastMode": true}\n' }, [
    "--provider",
    "manual",
  ]);
});
