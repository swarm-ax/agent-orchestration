import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { runOpsCommand, type OpsCommandResult } from "./entry.ts";

const root = new URL("../../../../", import.meta.url).pathname;
const orchScript = join(root, "skills/agent-orchestration/scripts/orch.py");
const CFG = "home/.config/agent-orchestration/";
const STATE = "home/.local/state/agent-orchestration/";
const LEDGER = `${CFG}ledger.jsonl`;
const ENABLED = "preferences:\n  ledger:\n    usage_enabled: true\n";
const DISABLED = "preferences:\n  ledger:\n    usage_enabled: false\n";
const NOW = ["--now", "2026-12-21T10:00:00+01:00"];
const ID = ["--from", "manual", "--run-id", "r1", "--role", "reviewer"];
const U = (...more: string[]): string[] => [...ID, ...NOW, ...more];

type Sandbox = {
  dir: string;
  cwd: string;
  env: Record<string, string>;
};

function makeSandbox(files: Record<string, string>): Sandbox {
  const dir = mkdtempSync(join(tmpdir(), "usage-flags-"));
  mkdirSync(join(dir, "work"), { recursive: true });
  mkdirSync(join(dir, STATE), { recursive: true });
  writeFileSync(join(dir, `${STATE}host-id`), "0123456789abcdef\n");
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  return {
    dir,
    cwd: join(dir, "work"),
    env: { HOME: join(dir, "home"), PATH: process.env.PATH ?? "" },
  };
}

function runPython(box: Sandbox, args: string[]) {
  const got = spawnSync("python3", [orchScript, "usage", ...args], {
    cwd: box.cwd,
    env: box.env,
    encoding: "utf8",
  });
  assert.equal(got.error, undefined);
  return {
    code: got.status ?? -1,
    stdout: got.stdout,
    stderr: got.stderr,
  };
}

function runEngine(box: Sandbox, args: string[]): OpsCommandResult {
  return runOpsCommand("usage", args, { cwd: box.cwd, env: box.env });
}

function parseRow(path: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(readFileSync(path, "utf8").trim());
  assert.equal(typeof parsed, "object");
  assert.notEqual(parsed, null);
  return parsed as Record<string, unknown>;
}

function compareParity(
  name: string,
  files: Record<string, string>,
  args: string[],
  checkLedger?: { path: string; absent?: string[] },
) {
  void test(`parity: ${name}`, () => {
    const pyBox = makeSandbox(files);
    const tsBox = makeSandbox(files);
    try {
      const py = runPython(pyBox, args);
      const ts = runEngine(tsBox, args);
      assert.equal(ts.status, "handled", `expected handled, got ${ts.status}`);
      assert.equal(ts.exitCode, py.code, `exit code mismatch: py=${py.code} ts=${ts.exitCode}`);
      assert.equal(ts.stdout, py.stdout, "stdout mismatch");
      assert.equal(ts.stderr, py.stderr, "stderr mismatch");
      if (checkLedger !== undefined) {
        const pyRow = parseRow(join(pyBox.dir, checkLedger.path));
        const tsRow = parseRow(join(tsBox.dir, checkLedger.path));
        assert.equal(typeof tsRow.idempotency_key, "string");
        delete pyRow.idempotency_key;
        delete tsRow.idempotency_key;
        assert.deepEqual(tsRow, pyRow);
        for (const absent of checkLedger.absent ?? []) {
          assert.equal(existsSync(join(pyBox.dir, absent)), false, `py created ${absent}`);
          assert.equal(existsSync(join(tsBox.dir, absent)), false, `ts created ${absent}`);
        }
      }
    } finally {
      rmSync(pyBox.dir, { recursive: true, force: true });
      rmSync(tsBox.dir, { recursive: true, force: true });
    }
  });
}

function expectDefer(name: string, files: Record<string, string>, args: string[]) {
  void test(`defer: ${name}`, () => {
    const box = makeSandbox(files);
    try {
      const got = runEngine(box, args);
      assert.equal(got.status, "defer");
    } finally {
      rmSync(box.dir, { recursive: true, force: true });
    }
  });
}

// ── lastWins with telemetry enabled ──────────────────────────────────────────

const enabledFiles = { [`${CFG}assets.yaml`]: ENABLED };

compareParity(
  "repeated --from uses last value (claude -> manual)",
  enabledFiles,
  ["--from", "claude", "--from", "manual", "--run-id", "r1", "--role", "reviewer", ...NOW],
  { path: LEDGER },
);
compareParity("repeated --run-id uses last value", enabledFiles, U("--run-id", "r2"), {
  path: LEDGER,
});
compareParity(
  "repeated --run-id mixes glued and spaced forms",
  enabledFiles,
  ["--from", "manual", "--run-id=first", "--run-id", "second", "--role", "reviewer", ...NOW],
  { path: LEDGER },
);
compareParity("repeated --role uses last value", enabledFiles, U("--role", "implementer"), {
  path: LEDGER,
});
compareParity(
  "repeated --now uses last value",
  enabledFiles,
  [...ID, "--now", "2026-12-20T10:00:00+01:00", "--now", "2026-12-21T10:00:00+01:00"],
  { path: LEDGER },
);
compareParity(
  "repeated --now ignores earlier invalid timestamp",
  enabledFiles,
  [...ID, "--now", "not-a-timestamp", "--now", "2026-12-21T10:00:00+01:00"],
  { path: LEDGER },
);
compareParity(
  "repeated --ledger writes only to last ledger",
  enabledFiles,
  U("--ledger", "first.jsonl", "--ledger", "second.jsonl"),
  { path: "work/second.jsonl", absent: ["work/first.jsonl"] },
);
compareParity(
  "repeated --assets selects enabled file last",
  { "work/off.yaml": DISABLED, "work/on.yaml": ENABLED },
  U("--assets", "off.yaml", "--assets", "on.yaml", "--ledger", "out.jsonl"),
  { path: "work/out.jsonl" },
);
compareParity(
  "repeated --assets selects disabled file last",
  { "work/off.yaml": DISABLED, "work/on.yaml": ENABLED },
  U("--assets", "on.yaml", "--assets", "off.yaml"),
);
compareParity(
  "repeated --plans-dir uses last value",
  enabledFiles,
  U("--plans-dir", "p1", "--plans-dir", "p2"),
  { path: LEDGER },
);
compareParity("repeated --full switch is accepted", enabledFiles, U("--full", "--full"), {
  path: LEDGER,
});

// ── telemetry disabled with --repo and repeated flags ────────────────────────

const disabledFiles = { [`${CFG}assets.yaml`]: DISABLED };

for (const [label, extra] of [
  ["repeated --skip-incomplete", ["--skip-incomplete", "--skip-incomplete"]],
  ["repeated --since", ["--since", "2026-01-01T00:00:00Z", "--since", "2026-02-01T00:00:00Z"]],
  ["repeated --catalog", ["--catalog", "c1", "--catalog", "c2"]],
  ["repeated --refresh", ["--refresh", "--refresh"]],
  ["repeated --refresh-from", ["--refresh-from", "a", "--refresh-from", "b"]],
  ["repeated --sessions", ["--sessions", "s1", "--sessions", "s2"]],
  ["repeated --input", ["--input", "i1", "--input", "i2"]],
  ["repeated --model", ["--model", "m1", "--model", "m2"]],
] as const) {
  compareParity(`telemetry disabled with ${label}`, disabledFiles, U(...extra));
}

// ── fail-closed defers ───────────────────────────────────────────────────────

expectDefer("--repo with telemetry enabled", enabledFiles, U("--repo", "."));
expectDefer("--repo with telemetry disabled", disabledFiles, U("--repo", "."));
expectDefer("blank --repo with telemetry disabled", disabledFiles, U("--repo", ""));
expectDefer("whitespace --repo with telemetry disabled", disabledFiles, U("--repo", "   "));
expectDefer("invalid earlier --from choice", enabledFiles, [
  "--from",
  "bogus",
  "--from",
  "manual",
  "--run-id",
  "r1",
  "--role",
  "reviewer",
  ...NOW,
]);
expectDefer("blank earlier --ledger path", enabledFiles, U("--ledger", "", "--ledger", "b.jsonl"));
expectDefer("--refresh with --refresh-from", enabledFiles, U("--refresh", "--refresh-from", "x"));
expectDefer("--refresh-from with --refresh", enabledFiles, U("--refresh-from", "x", "--refresh"));
expectDefer(
  "repeated --estimate still defers",
  enabledFiles,
  U("--estimate", "input_tokens=1", "--estimate", "output_tokens=2"),
);
expectDefer(
  "repeated --quality still defers",
  enabledFiles,
  U("--quality", "rework=1", "--quality", "stall=2"),
);
expectDefer("unknown --json flag", enabledFiles, U("--json"));
expectDefer("empty glued --ref=", enabledFiles, [...U(), "--ref="]);
expectDefer("repeated --ref defers to Python", enabledFiles, U("--ref", "first", "--ref", "ok"));

// ── repeated --ref URL validation defers to Python (F1) ──────────────────────

function expectRefDeferMatchesPython(
  name: string,
  files: Record<string, string>,
  args: string[],
  expected: { code: number; stderrIncludes: string; ledgerAbsent?: string },
) {
  void test(`defer (F1): ${name}`, () => {
    const pyBox = makeSandbox(files);
    const tsBox = makeSandbox(files);
    try {
      const py = runPython(pyBox, args);
      assert.equal(py.code, expected.code, `py exit code mismatch: ${py.code}`);
      assert.ok(
        py.stderr.includes(expected.stderrIncludes),
        `expected stderr to include ${JSON.stringify(expected.stderrIncludes)}, got ${JSON.stringify(py.stderr)}`,
      );
      if (expected.ledgerAbsent !== undefined) {
        assert.equal(existsSync(join(pyBox.dir, expected.ledgerAbsent)), false);
      }
      const ts = runEngine(tsBox, args);
      assert.equal(ts.status, "defer", `expected defer, got ${ts.status}`);
      if (expected.ledgerAbsent !== undefined) {
        assert.equal(existsSync(join(tsBox.dir, expected.ledgerAbsent)), false);
      }
    } finally {
      rmSync(pyBox.dir, { recursive: true, force: true });
      rmSync(tsBox.dir, { recursive: true, force: true });
    }
  });
}

expectRefDeferMatchesPython(
  "invalid earlier --ref URL with active telemetry",
  enabledFiles,
  U("--ref", "https://[bad", "--ref", "ok"),
  { code: 2, stderrIncludes: "invalid --ref URL", ledgerAbsent: LEDGER },
);
expectRefDeferMatchesPython(
  "invalid earlier --ref URL with inactive telemetry",
  disabledFiles,
  U("--ref", "https://[bad", "--ref", "ok"),
  { code: 2, stderrIncludes: "invalid --ref URL", ledgerAbsent: LEDGER },
);
expectRefDeferMatchesPython(
  "credentialed earlier --ref URL with active telemetry",
  enabledFiles,
  U("--ref", "https://u:p@h/x", "--ref", "ok"),
  { code: 0, stderrIncludes: "advisory: removed URL credentials" },
);
expectRefDeferMatchesPython(
  "credentialed earlier --ref URL with inactive telemetry",
  disabledFiles,
  U("--ref", "https://u:p@h/x", "--ref", "ok"),
  { code: 0, stderrIncludes: "advisory: removed URL credentials", ledgerAbsent: LEDGER },
);
