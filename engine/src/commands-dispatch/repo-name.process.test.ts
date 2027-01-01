import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import test from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";
import { testCliEntry } from "../../tooling/test-cli-entry.ts";
import {
  lines,
  NOW,
  receipt,
  ref,
  root,
  sandbox,
  type Fields,
  type Sandbox,
} from "./verdict-harness.process.test.ts";

// `dispatch-check --repo-name ...` through the real CLI and the real bridge, against `orch.py`
// alone on the same sandbox.
const cli = testCliEntry();
const orch = join(root, "skills/agent-orchestration/scripts/orch.py");
const python = spawnSync("sh", ["-c", "command -v python3"], { encoding: "utf8" }).stdout.trim();

function spyPython(bin: string): void {
  mkdirSync(bin);
  const text = `#!/bin/sh
: >"$KEPT"
exec "${python}" "$@"
`;
  writeFileSync(join(bin, "python3"), text);
  chmodSync(join(bin, "python3"), 0o755);
}

type RepoNameCase = {
  name: string;
  repoName: string;
  extra?: string[];
  stdin?: string;
  selection?: string;
  ref?: string;
  preferences?: string;
  rows?: Fields[];
  receiptOver?: Fields;
  noReceipt?: boolean;
  defers?: boolean;
};

const claude = { id: "work", kind: "claude", model: "claude-opus-5-5" };
const rung = `${claude.id}:${claude.model}@high`;

const seen = (over: Fields = {}): string =>
  JSON.stringify({
    childRunId: "run-1",
    model: claude.model,
    options: [{ id: "effort", value: "high" }],
    providerInstanceId: claude.id,
    ...over,
  });

function build(spec: RepoNameCase, base: string): Sandbox {
  mkdirSync(base);
  const receiptRow =
    spec.noReceipt === true
      ? []
      : [
          receipt({
            rung,
            candidates: [rung],
            provider_instance: claude.id,
            score_breakdown: { [rung]: { capability: 2.0, measured_cost: [1, 2.5] } },
            ...spec.receiptOver,
          }),
        ];
  return sandbox(
    {
      name: spec.name,
      ledger: lines(...(spec.rows ?? []), ...receiptRow),
      files: {
        "assets.yaml": `version: 1
preferences:
  pay_per_use: never${spec.preferences === undefined ? "" : `\n${spec.preferences}`}
providers:
  - id: ${claude.id}
    kind: ${claude.kind}
    enabled: true
`,
        "obs.json": seen(),
      },
    },
    base,
  );
}

function argvOf(spec: RepoNameCase, box: Sandbox): string[] {
  const base =
    spec.selection === ""
      ? ["dispatch-check", "--ref", spec.ref ?? ref, "--expected", rung]
      : [
          "dispatch-check",
          "--ref",
          spec.ref ?? ref,
          "--selection",
          spec.selection ?? "sel-1",
          "--observed",
          spec.stdin === undefined ? join(box.home, "obs.json") : "-",
        ];
  return [
    ...base,
    "--repo-name",
    spec.repoName,
    "--now",
    NOW,
    "--harness",
    "t3",
    ...(spec.extra ?? []),
  ];
}

function runOne(
  cmd: string,
  args: string[],
  box: Sandbox,
  envExtra: Record<string, string>,
  stdin?: string,
) {
  const res =
    stdin === undefined
      ? spawnSync(cmd, args, {
          cwd: box.work,
          env: { ...box.env, ...envExtra },
          encoding: "utf8",
          timeout: PROCESS_HANG_TIMEOUT_MS,
        })
      : spawnSync("sh", ["-c", 'printf "%s" "$IN" | "$@"', "sh", cmd, ...args], {
          cwd: box.work,
          env: { ...box.env, ...envExtra, IN: stdin },
          encoding: "utf8",
          timeout: PROCESS_HANG_TIMEOUT_MS,
        });
  assert.equal(res.signal, null, `${cmd} timed out or died: ${res.stderr}`);
  return {
    code: res.status ?? -1,
    stdout: res.stdout,
    stderr: res.stderr,
    state: box.state(),
  };
}

const cases: RepoNameCase[] = [
  { name: "matching repo name", repoName: "r" },
  { name: "matching repo name with stdin observed", repoName: "r", stdin: seen() },
  {
    name: "aliased repo name",
    repoName: "old-r",
    preferences: "  ledger:\n    repo_aliases:\n      old-r: r",
  },
  { name: "blank repo name", repoName: "" },
  { name: "whitespace repo name defers", repoName: "   ", defers: true },
  { name: "path-shaped repo name defers", repoName: "o/r", defers: true },
  { name: "trailing-slash repo name defers", repoName: "r/", defers: true },
  {
    name: "path-shaped alias defers",
    repoName: "x/old-r",
    preferences: "  ledger:\n    repo_aliases:\n      old-r: r",
    defers: true,
  },
  { name: "mismatched repo name holds", repoName: "other-repo" },
  { name: "non-ASCII repo name defers", repoName: "café", defers: true },
  { name: "missing receipt with repo name defers", repoName: "r", noReceipt: true, defers: true },
  {
    name: "shorthand receipt with repo name defers",
    repoName: "r",
    ref: "#1",
    receiptOver: { ref: "#1", exact_shorthand: true },
    defers: true,
  },
  {
    name: "shadowed ledger with repo name defers",
    repoName: "r",
    rows: [
      {
        event: "review-round",
        ts: NOW,
        repo: "other-repo",
        ref: "#12",
        round: 1,
        verdict: "approve",
      },
    ],
    defers: true,
  },
  {
    name: "expected without selection",
    repoName: "r",
    selection: "",
  },
];

for (const spec of cases) {
  await test(`dispatch-check --repo-name: ${spec.name}`, () => {
    const dir = mkdtempSync(join(tmpdir(), "ao-dc-repo-name-"));
    try {
      const pyBox = build(spec, join(dir, "py"));
      const engBox = build(spec, join(dir, "eng"));
      const bin = join(dir, "bin");
      spyPython(bin);
      const kept = join(dir, "kept");
      const py = runOne(
        python,
        [orch, ...argvOf(spec, pyBox)],
        pyBox,
        { _AO_HANDED_OFF: "1" },
        spec.stdin,
      );
      const direct = runOne(
        process.execPath,
        [cli, ...argvOf(spec, engBox)],
        engBox,
        { KEPT: kept, _AO_RELEASED: "1", PATH: `${bin}:${engBox.env.PATH ?? ""}` },
        spec.stdin,
      );
      assert.equal(
        existsSync(kept),
        spec.defers === true,
        spec.defers === true
          ? "expected engine to defer to Python"
          : "expected engine to answer natively",
      );
      const norm = (text: string, home: string): string => text.replaceAll(home, "<HOME>");
      assert.equal(direct.code, py.code, `exit code mismatch: ${direct.stderr} vs ${py.stderr}`);
      assert.equal(
        norm(direct.stdout, engBox.home),
        norm(py.stdout, pyBox.home),
        "stdout mismatch",
      );
      assert.equal(
        norm(direct.stderr, engBox.home),
        norm(py.stderr, pyBox.home),
        "stderr mismatch",
      );
      assert.deepEqual(direct.state, py.state, "state mismatch");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
