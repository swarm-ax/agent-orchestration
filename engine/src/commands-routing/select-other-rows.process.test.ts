// CLI-level differential parity for `select` when plain non-cap ledger rows share a ref.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const orch = join(import.meta.dirname, "../../../skills/agent-orchestration/scripts/orch.py");
const cli = join(import.meta.dirname, "../cli.ts");
const AVAILABLE = "claude:claude-opus-5-5,codex:gpt-6-2-sol";

type Row = Record<string, unknown>;

function runCli(
  mode: "python" | "ts" | "hybrid",
  ref: string,
  rows: readonly (Row | string)[],
): {
  status: number | null;
  stdout: string;
  stderr: string;
  ledgerAfter: string;
  ledgerBefore: string;
} {
  const root = mkdtempSync(join(tmpdir(), `select-other-${mode}-`));
  const [home, work] = [join(root, "home"), join(root, "work")];
  mkdirSync(home, { recursive: true });
  mkdirSync(work, { recursive: true });
  const assets = join(home, "assets.yaml");
  const ledger = join(home, "ledger.jsonl");
  writeFileSync(
    assets,
    [
      "version: 1",
      "providers:",
      "  - id: claude",
      "    status: ok",
      "  - id: codex",
      "    status: ok",
      "",
    ].join("\n"),
  );
  const ledgerBefore = rows
    .map((row) => `${typeof row === "string" ? row : JSON.stringify(row)}\n`)
    .join("");
  writeFileSync(ledger, ledgerBefore);
  const baseEnv: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: home,
    XDG_STATE_HOME: join(home, "state"),
    AGENT_ORCHESTRATION_ASSETS: assets,
    LANG: "C.UTF-8",
    PYTHONDONTWRITEBYTECODE: "1",
    AO_HOST_ID: "h",
    GIT_CONFIG_NOSYSTEM: "1",
    AO_OFFLINE: "1",
    AO_LEDGER_CACHE: "0",
  };
  const git = (...args: string[]) =>
    spawnSync("git", args, { cwd: work, env: baseEnv, encoding: "utf8" });
  git("init", "-q");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.invalid");
  git("remote", "add", "origin", "https://github.com/acme/orchard.git");
  writeFileSync(join(work, "a.txt"), "hi\n");
  git("add", ".");
  git("commit", "-qm", "init");

  const args = [
    "select",
    "--role",
    "reviewer",
    "--complexity",
    "standard",
    "--risk",
    "low",
    "--ref",
    ref,
    "--implementer",
    "claude:claude-opus-5-5",
    "--ledger",
    ledger,
    "--available",
    AVAILABLE,
  ];
  const env =
    mode === "python"
      ? { ...baseEnv, AO_ENGINE: "python", AO_NATIVE: "0", _AO_HANDED_OFF: "1" }
      : mode === "ts"
        ? { ...baseEnv, AO_ENGINE: "ts", AO_ALLOW_PYTHON: "0" }
        : { ...baseEnv, AO_ENGINE: "hybrid" };
  const result =
    mode === "python"
      ? spawnSync("python3", [orch, ...args], { cwd: work, env, encoding: "utf8" })
      : spawnSync(process.execPath, [cli, ...args], { cwd: work, env, encoding: "utf8" });
  const ledgerAfter = readFileSync(ledger, "utf8");
  rmSync(root, { recursive: true, force: true });
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    ledgerAfter,
    ledgerBefore,
  };
}

const summaryLines = (stdout: string): string[] =>
  stdout
    .split("\n")
    .filter(
      (line) =>
        line.startsWith("action:") || line.startsWith("advisory:") || line.startsWith("error:"),
    );

const PR7_URL: Row = {
  version: 1,
  authority: "github.com",
  repo_path: "acme/orchard",
  kind: "pr",
  item_id: "7",
  proof: { fetch: "github.com/acme/orchard", route: "pull" },
};
const PR7: Row = {
  version: 1,
  authority: "github.com",
  repo_path: "acme/orchard",
  kind: "pr",
  item_id: "7",
  proof: { fetch: "github.com/acme/orchard" },
};
const FORMER_PR7: Row = {
  version: 1,
  authority: "github.com",
  repo_path: "former/orchard",
  kind: "pr",
  item_id: "7",
  proof: { fetch: "github.com/former/orchard" },
};

const rounds = (count: number, ref: string, identity: Row): Row[] =>
  Array.from({ length: count }, (_, at) => ({
    event: "review-round",
    ts: `2026-03-01T1${at}:00:00+00:00`,
    repo: "orchard",
    ref,
    run_id: `run-${at}`,
    ref_identity: identity,
    round: at + 1,
    outcome: "findings",
  }));

const acceptedCases: Array<{ name: string; ref: string; rows: readonly Row[] }> = [
  {
    name: "pull URL beside same-repo select row",
    ref: "https://github.com/acme/orchard/pull/7",
    rows: [
      {
        event: "select",
        repo: "orchard",
        ref: "https://github.com/acme/orchard/pull/7",
        ref_identity: PR7_URL,
        ts: "2026-03-01T10:00:00+00:00",
      },
    ],
  },
  {
    name: "pull URL beside same-repo complete row with flattened ref",
    ref: "https://github.com/acme/orchard/pull/7",
    rows: [
      {
        event: "complete",
        repo: "orchard",
        ref: "github.com-acme-orchard#7",
        ref_identity: PR7,
        ts: "2026-03-01T10:00:00+00:00",
      },
    ],
  },
  {
    name: "PR ref beside same-repo complete row without identity",
    ref: "github.com/acme/orchard#7",
    rows: [
      {
        event: "complete",
        repo: "orchard",
        ref: "github.com/acme/orchard#7",
        ts: "2026-03-01T10:00:00+00:00",
      },
    ],
  },
  {
    name: "claim #fc-2 beside same-repo select row",
    ref: "#fc-2",
    rows: [{ event: "select", repo: "orchard", ref: "#fc-2", ts: "2026-03-01T10:00:00+00:00" }],
  },
];

const appendedEvents = (before: string, after: string): Array<Record<string, unknown>> =>
  after
    .slice(before.length)
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      delete parsed["ts"];
      delete parsed["idempotency_key"];
      return parsed;
    });

for (const spec of acceptedCases) {
  await test(`select matches Python without Python: ${spec.name}`, () => {
    const py = runCli("python", spec.ref, spec.rows);
    const ts = runCli("ts", spec.ref, spec.rows);
    const hy = runCli("hybrid", spec.ref, spec.rows);
    assert.equal(py.status, 0, py.stdout + py.stderr);
    assert.equal(ts.status, py.status, ts.stdout + ts.stderr);
    assert.equal(hy.status, py.status, hy.stdout + hy.stderr);
    assert.equal(ts.stderr, py.stderr);
    assert.equal(hy.stderr, py.stderr);
    assert.deepEqual(summaryLines(ts.stdout), summaryLines(py.stdout));
    assert.deepEqual(summaryLines(hy.stdout), summaryLines(py.stdout));
    assert.deepEqual(
      appendedEvents(ts.ledgerBefore, ts.ledgerAfter),
      appendedEvents(py.ledgerBefore, py.ledgerAfter),
    );
    assert.deepEqual(
      appendedEvents(hy.ledgerBefore, hy.ledgerAfter),
      appendedEvents(py.ledgerBefore, py.ledgerAfter),
    );
  });
}

await test("F1: same-repo select row naming another GitHub repo still holds without Python", () => {
  const rows = [
    {
      event: "select",
      repo: "orchard",
      ref: "github.com/former/orchard#7",
      ref_identity: FORMER_PR7,
      ts: "2026-03-01T10:00:00+00:00",
    },
  ];
  const ts = runCli("ts", "github.com/acme/orchard#7", rows);
  assert.equal(ts.status, 3, ts.stdout + ts.stderr);
  assert.ok(ts.stdout.startsWith("action: hold selection; "), ts.stdout);
  assert.equal(ts.ledgerAfter, ts.ledgerBefore);
});

for (const label of ["#7-task", "pr-7-fix"]) {
  await test(`F2: 3 review rounds beside ${label} select row still hold without Python`, () => {
    const rows = [
      ...rounds(3, "github.com/acme/orchard#7", PR7),
      { event: "select", repo: "orchard", ref: label, ts: "2026-03-01T13:00:00+00:00" },
    ];
    const py = runCli("python", "github.com/acme/orchard#7", rows);
    const ts = runCli("ts", "github.com/acme/orchard#7", rows);
    assert.equal(py.status, 3, py.stdout + py.stderr);
    assert.equal(ts.status, 3, ts.stdout + ts.stderr);
    assert.equal(ts.ledgerAfter, ts.ledgerBefore);
  });
}

await test("F3: filing row with \\u00e9 still holds without Python", () => {
  const rawLine =
    '{"event":"filing","repo":"grove","ref":"github.com/acme/orchard#7","note":"caf\\u00e9","ts":"2026-03-01T10:00:00+00:00"}';
  const py = runCli("python", "github.com/acme/orchard#7", [rawLine]);
  const ts = runCli("ts", "github.com/acme/orchard#7", [rawLine]);
  assert.equal(py.status, 3, py.stdout + py.stderr);
  assert.equal(ts.status, 3, ts.stdout + ts.stderr);
  assert.equal(ts.ledgerAfter, ts.ledgerBefore);
});

await test("cross-repo forge select row still holds without Python", () => {
  const rows = [
    {
      event: "select",
      repo: "grove",
      ref: "github.com/acme/orchard#7",
      ts: "2026-03-01T10:00:00+00:00",
    },
  ];
  const py = runCli("python", "github.com/acme/orchard#7", rows);
  const ts = runCli("ts", "github.com/acme/orchard#7", rows);
  assert.equal(py.status, 3, py.stdout + py.stderr);
  assert.equal(ts.status, 3, ts.stdout + ts.stderr);
  assert.equal(ts.ledgerAfter, ts.ledgerBefore);
});

await test("claim ref with review-round still holds without Python", () => {
  const rows = [
    {
      event: "review-round",
      repo: "orchard",
      ref: "github.com-acme-orchard#fc-2",
      ref_identity: {
        version: 1,
        authority: "github.com",
        repo_path: "acme/orchard",
        kind: "pr",
        item_id: "fc-2",
        proof: { fetch: "github.com/acme/orchard" },
      },
      run_id: "prior",
      ts: "2026-03-01T10:00:00+00:00",
    },
  ];
  const ts = runCli("ts", "#fc-2", rows);
  assert.equal(ts.status, 3, ts.stdout + ts.stderr);
  assert.ok(ts.stdout.startsWith("action: hold selection; "), ts.stdout);
  assert.equal(ts.ledgerAfter, ts.ledgerBefore);
});
