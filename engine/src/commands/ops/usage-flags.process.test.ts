import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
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

function snapshotTree(dir: string): string[] {
  const entries = readdirSync(dir, { recursive: true, encoding: "utf8" }).sort();
  return entries.map((name) => {
    const full = join(dir, name);
    const info = lstatSync(full);
    const mode = (info.mode & 0o7777).toString(8);
    if (info.isSymbolicLink()) return `${name} -> ${readlinkSync(full)}`;
    if (!info.isFile()) return `${name} ${info.isDirectory() ? "dir" : "special"} ${mode}`;
    const bytes = readFileSync(full);
    return `${name} ${mode} ${createHash("sha256").update(bytes).digest("hex")}`;
  });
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
      } else {
        assert.deepEqual(snapshotTree(tsBox.dir), snapshotTree(pyBox.dir), "filesystem mismatch");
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

// ── slice 6: safe flag/option parity ─────────────────────────────────────────

compareParity(
  "--refresh with --refresh-from reports argparse clash",
  enabledFiles,
  U("--refresh", "--refresh-from", "manual:r0"),
);
compareParity(
  "--refresh-from with --refresh reports argparse clash",
  enabledFiles,
  U("--refresh-from", "manual:r0", "--refresh"),
);
compareParity("--refresh clash before blank --ledger still reports clash", enabledFiles, [
  "--from",
  "manual",
  "--run-id",
  "r1",
  "--refresh",
  "--refresh-from",
  "x",
  "--ledger",
  "",
]);
compareParity(
  "repeated --estimate writes both metrics",
  enabledFiles,
  U("--estimate", "input_tokens=10", "--estimate", "output_tokens=20"),
  { path: LEDGER },
);
compareParity(
  "duplicate --estimate field fails cleanly",
  enabledFiles,
  U("--estimate", "input_tokens=10", "--estimate", "input_tokens=20"),
);
compareParity("invalid --estimate field fails cleanly", enabledFiles, U("--estimate", "nope"));
compareParity(
  "incompatible --estimate cached > input fails cleanly",
  enabledFiles,
  U("--estimate", "input_tokens=5", "--estimate", "cached_input_tokens=10"),
);
const ORCH = ["--from", "manual", "--run-id", "r1", "--role", "orchestrator", ...NOW];
compareParity(
  "repeated --quality writes both signals for orchestrator",
  enabledFiles,
  [...ORCH, "--quality", "rework=1", "--quality", "stall=2"],
  { path: LEDGER },
);
compareParity("duplicate --quality signal fails cleanly", enabledFiles, [
  ...ORCH,
  "--quality",
  "rework=1",
  "--quality",
  "rework=2",
]);
compareParity("invalid --quality signal fails cleanly", enabledFiles, [
  ...ORCH,
  "--quality",
  "bogus=1",
]);
compareParity(
  "--quality with non-orchestrator fails cleanly",
  enabledFiles,
  U("--quality", "rework=1"),
);
compareParity(
  "--refresh with orchestrator records refresh true",
  enabledFiles,
  [...ORCH, "--refresh"],
  { path: LEDGER },
);
compareParity("--refresh with non-orchestrator fails cleanly", enabledFiles, U("--refresh"));
compareParity(
  "--refresh-from with orchestrator records refresh link",
  enabledFiles,
  [...ORCH, "--refresh-from", "manual:r0"],
  { path: LEDGER },
);
compareParity("--refresh-from same run fails cleanly", enabledFiles, [
  ...ORCH,
  "--refresh-from",
  "manual:r1",
]);
compareParity("--refresh-from invalid source fails cleanly", enabledFiles, [
  ...ORCH,
  "--refresh-from",
  "claude:r0",
]);
compareParity("--refresh-from empty id fails cleanly", enabledFiles, [
  ...ORCH,
  "--refresh-from",
  "manual:",
]);
compareParity("--refresh-from invalid id fails cleanly", enabledFiles, [
  ...ORCH,
  "--refresh-from",
  "manual:bad id",
]);
compareParity(
  "--refresh-from with non-orchestrator fails cleanly",
  enabledFiles,
  U("--refresh-from", "manual:r0"),
);
compareParity("--skip-incomplete on manual fails cleanly", enabledFiles, U("--skip-incomplete"));
compareParity("--skip-incomplete on claude without --map-from fails cleanly", enabledFiles, [
  "--from",
  "claude",
  "--skip-incomplete",
  ...NOW,
]);
compareParity("--skip-incomplete on t3 fails cleanly", enabledFiles, [
  "--from",
  "t3",
  "--input",
  "missing.json",
  "--skip-incomplete",
  ...NOW,
]);
const enabledWithLedger = { ...enabledFiles, [LEDGER]: "" };
const since = ["--since", "2026-01-01T00:00:00Z"];
const mapping = ["--map-from", "t3", "thread.json"];
for (const args of [
  since,
  mapping,
  [...mapping, ...since],
  [...mapping, "--skip-incomplete"],
  [...mapping, "--skip-incomplete", ...since],
]) {
  compareParity(
    `Codex requires --sessions even with Claude projects present (${args.join(" ")})`,
    {
      ...enabledWithLedger,
      "home/.claude/projects/project/session.jsonl": "",
      "work/thread.json": JSON.stringify({
        threads: [{ threadId: "thread-a", providerThreadId: "session-a" }],
      }),
    },
    ["--from", "codex", ...NOW, ...args],
  );
}
compareParity("--since on manual fails cleanly", enabledWithLedger, [
  "--from",
  "manual",
  "--since",
  "2026-01-01T00:00:00Z",
  ...NOW,
]);
compareParity("--since with invalid timestamp on codex fails cleanly", enabledWithLedger, [
  "--from",
  "codex",
  "--sessions",
  ".",
  "--since",
  "not-a-date",
  ...NOW,
]);
compareParity("--since with --run-id hits bulk conflict", enabledWithLedger, [
  "--from",
  "manual",
  "--run-id",
  "r1",
  "--since",
  "2026-01-01T00:00:00Z",
  ...NOW,
]);
compareParity("Claude bulk rejects --input before reading it", enabledWithLedger, [
  "--from",
  "claude",
  "--input",
  "missing.json",
  ...NOW,
]);
compareParity("Codex mapping rejects --input before loading evidence", enabledWithLedger, [
  "--from",
  "codex",
  "--input",
  "missing.json",
  "--map-from",
  "t3",
  "missing-map.json",
  ...NOW,
]);
compareParity("--from t3 with --sessions fails cleanly", enabledWithLedger, [
  "--from",
  "t3",
  "--sessions",
  ".",
  ...NOW,
]);
compareParity("--from t3 with --sessions and --map-from fails cleanly", enabledWithLedger, [
  "--from",
  "t3",
  "--sessions",
  ".",
  "--map-from",
  "t3",
  "m.json",
  ...NOW,
]);
compareParity("--from t3 with --run-id and --role without --input fails cleanly", enabledFiles, [
  "--from",
  "t3",
  "--run-id",
  "r1",
  "--role",
  "reviewer",
  ...NOW,
]);
compareParity("--from t3 bare fails cleanly", enabledFiles, ["--from", "t3", ...NOW]);
compareParity("--from manual missing --role fails cleanly", enabledFiles, [
  "--from",
  "manual",
  "--run-id",
  "r1",
  ...NOW,
]);
compareParity("--from manual missing --run-id fails cleanly", enabledFiles, [
  "--from",
  "manual",
  "--role",
  "reviewer",
  ...NOW,
]);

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
expectDefer("URL --ref still defers", enabledFiles, U("--ref", "https://user:pass@example.com/p"));
expectDefer(
  "non-safe --estimate still defers",
  enabledFiles,
  U("--estimate", "input_tokens=9007199254740993"),
);
expectDefer("non-safe --quality still defers", enabledFiles, [
  ...ORCH,
  "--quality",
  "rework=9007199254740993",
]);
compareParity(
  "missing sessions precede missing mapping file with --skip-incomplete",
  enabledFiles,
  ["--from", "claude", "--skip-incomplete", "--map-from", "t3", "map.json", ...NOW],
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
expectRefDeferMatchesPython(
  "credentialed --ref URL with --refresh clash",
  enabledFiles,
  U("--ref", "https://u:p@h/x", "--refresh", "--refresh-from", "manual:r0"),
  { code: 2, stderrIncludes: "advisory: removed URL credentials", ledgerAbsent: LEDGER },
);
expectRefDeferMatchesPython(
  "credentialed prefix --re= URL",
  enabledFiles,
  U("--re=https://u:p@h/x"),
  { code: 2, stderrIncludes: "advisory: removed URL credentials", ledgerAbsent: LEDGER },
);
compareParity(
  "percent-encoded --refresh-from ID",
  enabledFiles,
  [...ORCH, "--refresh-from", "manual:a%41"],
  { path: LEDGER },
);
expectDefer("compact ISO --since on codex (F3)", enabledWithLedger, [
  "--from",
  "codex",
  "--sessions",
  ".",
  "--since",
  "20260101T000000Z",
  ...NOW,
]);
expectDefer("ISO week --since on codex (F3)", enabledWithLedger, [
  "--from",
  "codex",
  "--sessions",
  ".",
  "--since",
  "2026-W01-1T00:00:00Z",
  ...NOW,
]);
expectDefer("--since on manual without ledger defers (F5)", enabledFiles, [
  "--from",
  "manual",
  "--since",
  "2026-01-01T00:00:00Z",
  ...NOW,
]);
expectDefer(
  "missing --run-id with unreadable --plans-dir defers (F5)",
  { ...enabledFiles, "work/not-a-dir": "x" },
  ["--from", "manual", "--role", "reviewer", "--plans-dir", "not-a-dir", ...NOW],
);

for (const id of ["a b", "%2525252541", "%20", "%ff", "%", "x".repeat(201), "a\\b"]) {
  compareParity(`invalid run id ${id.slice(0, 20)}`, enabledFiles, [
    "--from",
    "manual",
    "--run-id",
    id,
    "--role",
    "reviewer",
    ...NOW,
  ]);
}
compareParity("invalid encoded refresh", enabledFiles, [...ORCH, "--refresh-from", "manual:%20"]);
compareParity("encoded refresh cannot point to itself", enabledFiles, [
  ...ORCH,
  "--run-id",
  "%41",
  "--refresh-from",
  "manual:%41",
]);
