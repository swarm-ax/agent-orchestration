import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import {
  fixture,
  jsonLine,
  provenRound,
  type Box,
} from "../../tooling/parity/select-journal-fixture.ts";
import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";
import { pythonRegex } from "../parity/regex.ts";

const CLI = join(import.meta.dirname, "../cli.ts");
const ORCH_PY = join(import.meta.dirname, "../../../skills/agent-orchestration/scripts/orch.py");
const REF = "github.com/acme/orchard#7";
const OFFERS = "claude:claude-sonnet-5-5,codex:gpt-6-2-sol";

const git = (b: Box, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.invalid", ...args], {
    cwd: b.work,
    env: b.env.env,
    encoding: "utf8",
  }).trim();

function setup(b: Box, foreignRows: readonly Record<string, unknown>[]) {
  const commit = (file: string, body: string) => {
    writeFileSync(join(b.work, file), body);
    git(b, "add", ".");
    git(b, "commit", "-qm", "test");
    return git(b, "rev-parse", "HEAD");
  };
  const policy = "## Orchestration\n\n- Repo-name: orchard\n";
  const base = commit("AGENTS.md", policy + '- Review-options: {"post_cap_fix_review":"once"}\n');
  git(b, "checkout", "-qb", "feature");
  writeFileSync(join(b.work, "AGENTS.md"), policy);
  mkdirSync(join(b.work, "src"));
  const fork = commit("other", "work");
  const head = commit("src/code", "change");
  git(b, "update-ref", "refs/remotes/origin/main", base);
  git(b, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  const start =
    foreignRows.map(jsonLine).join("") +
    [0, 1, 2]
      .map((index) =>
        jsonLine(
          provenRound(index, 7, undefined, { base, head: fork, implementer: "claude-opus-5-5" }),
        ),
      )
      .join("");
  writeFileSync(b.ledger, start);
  const args = [
    "select",
    "--role",
    "reviewer",
    "--final-review",
    "--repo",
    "orchard",
    "--ref",
    REF,
    "--repo-dir",
    ".",
    "--base",
    base,
    "--head",
    head,
    "--implementer",
    "claude-opus-5-5",
    "--complexity",
    "trivial",
    "--risk",
    "low",
    "--available",
    OFFERS,
    "--run-id",
    "turn-1",
  ];
  return { args, start };
}

function stableRows(ledgerPath: string, start: string) {
  return readFileSync(ledgerPath, "utf8")
    .slice(start.length)
    .replaceAll(
      pythonRegex(String.raw`"(ts|idempotency_key|cycle)":"[^"]*"`, "g"),
      '"$1":"dynamic"',
    );
}

function runMode(b: Box, mode: "python" | "ts" | "hybrid", args: string[]) {
  const baseEnv = { ...b.env.env };
  const cmd = mode === "python" ? "python3" : "node";
  const argv = mode === "python" ? ["-I", ORCH_PY, ...args] : [CLI, ...args];
  const env =
    mode === "python"
      ? {
          ...baseEnv,
          AO_ENGINE: "python",
          AO_NATIVE: "0",
          AO_OFFLINE: "1",
          AO_LEDGER_CACHE: "0",
          _AO_HANDED_OFF: "1",
        }
      : mode === "ts"
        ? { ...baseEnv, AO_ENGINE: "ts", AO_ALLOW_PYTHON: "0" }
        : { ...baseEnv, AO_ENGINE: "hybrid" };
  const res = spawnSync(cmd, argv, {
    cwd: b.work,
    env,
    encoding: "utf8",
    timeout: PROCESS_HANG_TIMEOUT_MS,
  });
  assert.ifError(res.error);
  return { exit: res.status, stdout: res.stdout, stderr: res.stderr };
}

const CASES: ReadonlyArray<{
  name: string;
  rows: readonly Record<string, unknown>[];
  expectShadow: readonly { reader: string; current: string; shadow: string }[] | null;
}> = [
  {
    name: "foreign implementation with ref_shadow array",
    rows: [
      {
        event: "implementation",
        repo: "grove",
        ref: "#7",
        ref_shadow: [{ reader: "cap", current: "distinct", shadow: "unresolved" }],
      },
    ],
    expectShadow: [{ reader: "scope", current: "distinct", shadow: "unresolved" }],
  },
  {
    name: "foreign implementation with scope",
    rows: [{ event: "implementation", repo: "grove", ref: "#7", scope: "range-diff" }],
    expectShadow: [{ reader: "scope", current: "distinct", shadow: "unresolved" }],
  },
  {
    name: "foreign review-round with scope full",
    rows: [
      { event: "review-round", repo: "grove", ref: "#7", round: 1, result: "clean", scope: "full" },
    ],
    expectShadow: [
      { reader: "cap", current: "distinct", shadow: "unresolved" },
      { reader: "scope", current: "distinct", shadow: "unresolved" },
    ],
  },
  {
    name: "foreign implementation with unverified ref_identity",
    rows: [
      {
        event: "implementation",
        repo: "grove",
        ref: "#7",
        ref_identity: {
          version: 1,
          kind: "unverified",
          item_kind: "unknown",
          item_id: "7",
          claim: "",
        },
      },
    ],
    expectShadow: [{ reader: "scope", current: "distinct", shadow: "unresolved" }],
  },
  {
    name: "foreign implementation with verified grove pr ref_identity",
    rows: [
      {
        event: "implementation",
        repo: "grove",
        ref: "#7",
        ref_identity: {
          version: 1,
          authority: "github.com",
          repo_path: "acme/grove",
          kind: "pr",
          item_id: "7",
          proof: { fetch: "github.com/acme/grove" },
        },
      },
    ],
    expectShadow: null,
  },
];

for (const spec of CASES) {
  await test(`CLI differential: ${spec.name}`, () =>
    fixture((b) => {
      const { args, start } = setup(b, spec.rows);
      const py = runMode(b, "python", args);
      const pyRows = stableRows(b.ledger, start);
      const pyShadows = readFileSync(b.ledger, "utf8")
        .slice(start.length)
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => (JSON.parse(line) as Record<string, unknown>)["ref_shadow"] ?? null);
      assert.equal(py.exit, 0, py.stdout + py.stderr);
      assert.deepEqual(pyShadows, [spec.expectShadow, spec.expectShadow]);

      for (const mode of ["ts", "hybrid"] as const) {
        writeFileSync(b.ledger, start);
        const actual = runMode(b, mode, args);
        assert.deepEqual(actual, py, `${mode} mismatch on ${spec.name}`);
        assert.equal(
          stableRows(b.ledger, start),
          pyRows,
          `${mode} ledger mismatch on ${spec.name}`,
        );
      }
    }));
}
