import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { guardDefer } from "../../../tooling/parity/write-guard.ts";
import { runClassify, runPolicy } from "./entry.ts";

const orch = new URL("../../../../skills/agent-orchestration/scripts/orch.py", import.meta.url)
  .pathname;
const rubric = [
  "--size",
  "0",
  "--uncertainty",
  "0",
  "--deps",
  "0",
  "--consequences",
  "0",
  "--verification",
  "0",
  "--coordination",
  "1",
];
const tiers = "harnesses: {codex: {preferences: {orchestrator: {tiers: {1: T4}}}}}\n";
const models = "- Models: ui → family:local\n";
const localCatalog = "models: [{id: local-model, family: local, context_window: 200}]\n";
const policyFile = "work/.agents/orchestration.md";

type Route = {
  name: string;
  command?: "policy" | "classify";
  args?: string[];
  files?: Record<string, string>;
  harness?: string;
  defer?: string;
  exit: number;
  includes: string;
  receipt?: boolean;
};

// Each supported query answers with the oracle's streams and exit, even on a refusal.
// Every native route must leave both trees intact: neither ledger nor lock nor receipt.
// The deferred routes keep their original argv, including the key the oracle must record.
const routes: Route[] = [
  {
    name: "local catalog supplies a family",
    files: { [policyFile]: models, "home/catalog.local.yaml": localCatalog },
    args: ["--check"],
    exit: 0,
    includes: "ui → family:local",
  },
  {
    name: "custom catalog replaces bundled families",
    files: { [policyFile]: "- Models: ui → family:openai\n", "work/custom.yaml": localCatalog },
    args: ["--catalog", "custom.yaml"],
    exit: 1,
    includes: "known: local",
  },
  {
    name: "missing custom catalog skips the local merge",
    files: { [policyFile]: models, "home/catalog.local.yaml": "models: [{family: other}]\n" },
    args: ["--catalog", "absent.yaml"],
    exit: 0,
    includes: "ui → family:local",
  },
  ...["", "null", "0", "false"].flatMap((value): Route[] =>
    [
      { label: "prints", args: [], contents: "- Implement: a\n" },
      { label: "checks", args: ["--check"], contents: models },
      { label: "reports publish mode", args: ["--review-required", "yes"], contents: models },
    ].map(({ label, args, contents }) => ({
      name: `policy ${label} with catalog models ${JSON.stringify(value)}`,
      files: { [policyFile]: contents, "work/custom.yaml": `models: ${value}\n` },
      args: ["--catalog", "custom.yaml", ...args],
      defer: "policy catalog models need Python",
      exit: 1,
      includes: "object is not iterable",
    })),
  ),
  ...['""', "{}", "[]"].map((value): Route => ({
    name: `policy accepts iterable empty catalog models ${value}`,
    files: { [policyFile]: models, "work/custom.yaml": `models: ${value}\n` },
    args: ["--catalog", "custom.yaml", "--check"],
    exit: 0,
    includes: "ui → family:local",
  })),
  {
    name: "context windows accept null catalog models",
    files: { "work/custom.yaml": "models: null\n" },
    args: ["--catalog", "custom.yaml", "--context-tokens", "150", "--context-model", "local-model"],
    exit: 0,
    includes: "keep context (unknown window",
  },
  {
    name: "catalog overlay replaces null models before policy validates families",
    files: {
      [policyFile]: models,
      "work/custom.yaml": "models: null\n",
      "home/catalog.local.yaml": localCatalog,
    },
    args: ["--catalog", "custom.yaml", "--check"],
    exit: 0,
    includes: "ui → family:local",
  },
  {
    name: "context uses custom catalog for the window",
    files: { "work/custom.yaml": localCatalog },
    args: ["--catalog", "custom.yaml", "--context-tokens", "150", "--context-model", "local-model"],
    exit: 0,
    includes: "refresh context (reached 150 input tokens)",
  },
  {
    name: "token limit does not open the selected catalog",
    files: { "work/broken.yaml": "models: [not a model]\n" },
    args: ["--catalog", "broken.yaml", "--context-tokens", "5", "--context-window", "8"],
    exit: 0,
    includes: "keep context (below 6 input tokens)",
  },
  {
    name: "path expansion uses the caller home",
    files: { "home/.agents/orchestration.md": "- Implement: home\n" },
    args: ["--repo", "~"],
    exit: 0,
    includes: "Implement: home",
  },
  {
    name: "missing checkout keeps the earlier selector in the corrected example",
    args: ["--repo", ".", "--repo-dir=absent", "--check"],
    exit: 2,
    includes: "policy --repo . --repo-dir '<checkout>' --check",
  },
  {
    name: "Unicode escapes in JSON choices",
    files: {
      [policyFile]: String.raw`- Review-options: {"post_cap_fix_review": "\u006fnce"}` + "\n",
    },
    args: ["--check"],
    exit: 0,
    includes: "policy: .agents/orchestration.md",
  },
  {
    name: "policy renders a Python named group in AGENTS.md",
    files: { "work/AGENTS.md": "## Orchestration\n- Known failures: /(?P<key>ok)/ => rerun\n" },
    args: ["--check"],
    exit: 0,
    includes: "Known failures: /(?P<key>ok)/ => rerun",
  },
  {
    name: "recognized Python groups",
    files: { [policyFile]: "- Known failures: /(?<=pre)(?P<signal>ET)/ => rerun\n" },
    args: ["--check"],
    exit: 0,
    includes: "(?<=pre)(?P<signal>ET)",
  },
  {
    name: "invalid regex with stable diagnostic",
    files: { [policyFile]: "- Known failures: /(/ => rerun\n" },
    args: ["--check"],
    exit: 1,
    includes: "unterminated subpattern at position 0",
  },
  {
    name: "variable-width lookbehind keeps Python diagnostics",
    files: { [policyFile]: "- Known failures: /(?<=a+)b/ => rerun\n" },
    args: ["--check"],
    defer: "Known failures diagnostics or Python re",
    exit: 1,
    includes: "look-behind requires fixed-width pattern",
  },
  {
    name: "classify reads the active preference overlay",
    command: "classify",
    harness: "codex",
    files: { "home/assets.yaml": tiers },
    exit: 0,
    includes: "orchestrator: T4",
  },
  {
    name: "classify keeps the base with an inactive preference overlay",
    command: "classify",
    harness: "t3",
    files: { "home/assets.yaml": tiers },
    exit: 0,
    includes: "orchestrator: T2",
  },
  {
    name: "classify passes a null harnesses section to Python",
    command: "classify",
    harness: "codex",
    files: { "home/assets.yaml": "harnesses:\n" },
    defer: "harness preference overlays",
    exit: 0,
    includes: "orchestrator: T2",
  },
  {
    name: "keyed policy continues to use Python receipts",
    args: ["--idempotency-key", "policy-query"],
    defer: "flag needs argparse",
    exit: 0,
    includes: "ok: no policy found",
    receipt: true,
  },
];

const snapshot = (root: string) =>
  readdirSync(root, { recursive: true, encoding: "utf8", withFileTypes: true })
    .map((entry) => {
      const path = join(entry.parentPath, entry.name);
      return [path, entry.isFile() ? readFileSync(path, "base64") : ""];
    })
    .sort(([left], [right]) => (left ?? "").localeCompare(right ?? ""));

function setup(root: string, files: Record<string, string>, harness: string | undefined) {
  const cwd = join(root, "work");
  const home = join(root, "home");
  const assetsPath = join(home, "assets.yaml");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(home);
  for (const [name, value] of Object.entries(files)) {
    const file = join(root, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, value);
  }
  return {
    cwd,
    assetsPath,
    env: {
      PATH: process.env.PATH,
      HOME: home,
      AGENT_ORCHESTRATION_ASSETS: assetsPath,
      AGENT_ORCHESTRATION_HARNESS: harness,
      AO_ENGINE: "python",
      LANG: "C.UTF-8",
      PYTHONDONTWRITEBYTECODE: "1",
    },
  };
}

for (const route of routes) {
  void test(route.name, () => {
    const root = mkdtempSync(join(tmpdir(), "selection-handoff-"));
    try {
      const nativeRoot = join(root, "native");
      const pythonRoot = join(root, "python");
      const native = setup(nativeRoot, route.files ?? {}, route.harness);
      const python = setup(pythonRoot, route.files ?? {}, route.harness);
      const command = route.command ?? "policy";
      const args = route.args ?? (command === "classify" ? rubric : []);
      const beforeNative = snapshot(nativeRoot);
      const beforePython = snapshot(pythonRoot);
      const run = command === "classify" ? runClassify : runPolicy;
      const actual = guardDefer([command, ...args], () => run(args, native));
      assert.deepEqual(snapshot(nativeRoot), beforeNative);
      const oracle = spawnSync("python3", ["-I", orch, command, ...args], {
        cwd: python.cwd,
        env: python.env,
        encoding: "utf8",
      });
      assert.ifError(oracle.error);
      assert.equal(oracle.status, route.exit, oracle.stdout + oracle.stderr);
      assert.ok(
        (oracle.stdout + oracle.stderr).includes(route.includes),
        oracle.stdout + oracle.stderr,
      );
      if (route.receipt === true)
        assert.ok(
          snapshot(pythonRoot).some(
            ([path]) =>
              path !== undefined && path.includes("/.idempotency/") && path.endsWith(".json"),
          ),
        );
      else assert.deepEqual(snapshot(pythonRoot), beforePython);
      if (route.defer !== undefined)
        assert.deepEqual(actual, { kind: "defer", reason: route.defer });
      else
        assert.deepEqual(actual, {
          kind: "handled",
          exitCode: oracle.status,
          stdout: oracle.stdout.replaceAll(pythonRoot, nativeRoot),
          stderr: oracle.stderr.replaceAll(pythonRoot, nativeRoot),
        });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

void test("removing and replacing the local catalog changes the next answer", () => {
  const root = mkdtempSync(join(tmpdir(), "selection-catalog-trace-"));
  try {
    const nativeRoot = join(root, "native");
    const pythonRoot = join(root, "python");
    const files = { [policyFile]: models, "home/catalog.local.yaml": localCatalog };
    const native = setup(nativeRoot, files, undefined);
    const python = setup(pythonRoot, files, undefined);
    const args = ["--check"];
    for (const event of ["initial", "remove", "replace"] as const) {
      for (const side of [nativeRoot, pythonRoot]) {
        const local = join(side, "home/catalog.local.yaml");
        if (event === "remove") rmSync(local);
        if (event === "replace")
          writeFileSync(local, localCatalog.replace("family: local", "family: other"));
      }
      const before = snapshot(root);
      const actual = guardDefer(["policy", ...args], () => runPolicy(args, native));
      const oracle = spawnSync("python3", ["-I", orch, "policy", ...args], {
        cwd: python.cwd,
        env: python.env,
        encoding: "utf8",
      });
      assert.ifError(oracle.error);
      assert.equal(oracle.status, event === "initial" ? 0 : 1, oracle.stdout + oracle.stderr);
      assert.deepEqual(actual, {
        kind: "handled",
        exitCode: oracle.status,
        stdout: oracle.stdout,
        stderr: oracle.stderr,
      });
      assert.deepEqual(snapshot(root), before);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
