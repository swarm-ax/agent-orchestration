import assert from "node:assert/strict";
import test from "node:test";

import { canonicalizeLine, validCwd } from "./daemon-argv.ts";

await test("validCwd accepts only non-empty absolute paths without null bytes", () => {
  assert.equal(validCwd("/tmp/worktree"), true);
  assert.equal(validCwd("/"), true);
  for (const bad of ["", "rel/path", "./here", "/tmp/bad\0path", 42, null, {}])
    assert.equal(validCwd(bad), false);
});

await test("same cwd and missing cwd preserve the original JSON line", () => {
  const line = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "query",
    params: { command: "history", argv: ["--ledger", "sub/ledger.jsonl"] },
  });
  const parsed: unknown = JSON.parse(line);
  assert.deepEqual(canonicalizeLine(line, parsed, "/daemon", "/daemon"), { line });
  assert.deepEqual(canonicalizeLine(line, parsed, undefined, "/daemon"), { line });
});

await test("relative path flags resolve against each caller cwd without leaking", () => {
  const batch = [
    {
      jsonrpc: "2.0",
      id: 1,
      method: "query",
      cwd: "/wt-a",
      params: {
        command: "history",
        argv: [
          "--ledger",
          "a/ledger.jsonl",
          "--plans-dir=./plans",
          "--repo",
          "owner/repo",
          "--",
          "--ledger",
          "ignored.jsonl",
        ],
      },
    },
    {
      jsonrpc: "2.0",
      id: 2,
      method: "query",
      params: {
        command: "scope",
        argv: ["--repo", "sub/checkout", "--assets", "../shared/assets.yaml"],
      },
    },
    {
      jsonrpc: "2.0",
      id: 3,
      method: "query",
      cwd: "/daemon",
      params: {
        command: "history",
        argv: ["--ledger", "keep-relative.jsonl"],
      },
    },
  ];
  const result = canonicalizeLine(JSON.stringify(batch), batch, "/wt-default", "/daemon");
  assert.equal(result.error, undefined);
  const out = JSON.parse(result.line) as { params: { argv: string[] } }[];
  assert.deepEqual(out[0]?.params.argv, [
    "--ledger",
    "/wt-a/a/ledger.jsonl",
    "--plans-dir=/wt-a/plans",
    "--repo",
    "owner/repo",
    "--",
    "--ledger",
    "ignored.jsonl",
  ]);
  assert.deepEqual(out[1]?.params.argv, [
    "--repo",
    "/wt-default/sub/checkout",
    "--assets",
    "/wt-default/../shared/assets.yaml",
  ]);
  assert.deepEqual(out[2]?.params.argv, ["--ledger", "keep-relative.jsonl"]);
});

await test("special values, URLs, board --json --repo, and review-round --report stay unchanged", () => {
  const cases = [
    {
      command: "handback",
      argv: ["--report", "out.txt", "--repo", "owner/repo", "--repo-dir", "repo"],
      expected: ["--report", "/wt/out.txt", "--repo", "owner/repo", "--repo-dir", "/wt/repo"],
    },
    {
      command: "handback",
      argv: ["--report", "-", "--ledger", ""],
      expected: ["--report", "-", "--ledger", ""],
    },
    {
      command: "review-round",
      argv: ["--report", "https://example.com/r", "--from-report", "r.md"],
      expected: ["--report", "https://example.com/r", "--from-report", "/wt/r.md"],
    },
    {
      command: "board",
      argv: ["--json", "--repo", "owner/repo", "--plans-dir", "plans"],
      expected: ["--json", "--repo", "owner/repo", "--plans-dir", "/wt/plans"],
    },
    {
      command: "board",
      argv: ["--repo", "checkout", "--plans-dir", "~/plans"],
      expected: ["--repo", "/wt/checkout", "--plans-dir", "~/plans"],
    },
    {
      command: "history",
      argv: ["--ledger", "/abs/ledger.jsonl", "--catalog", "//host/cat.yaml"],
      expected: ["--ledger", "/abs/ledger.jsonl", "--catalog", "//host/cat.yaml"],
    },
  ];
  for (const item of cases) {
    const req = {
      jsonrpc: "2.0",
      id: 1,
      method: "query",
      cwd: "/wt",
      params: { command: item.command, argv: item.argv },
    };
    const out = canonicalizeLine(JSON.stringify(req), req, undefined, "/daemon");
    assert.equal(out.error, undefined);
    const decoded = JSON.parse(out.line) as { params: { argv: string[] } };
    assert.deepEqual(decoded.params.argv, item.expected);
  }
});

await test("invalid per-request cwd returns a -32602 error", () => {
  const req = {
    jsonrpc: "2.0",
    id: 9,
    method: "query",
    cwd: "relative/dir",
    params: { command: "severity" },
  };
  const out = canonicalizeLine(JSON.stringify(req), req, undefined, "/daemon");
  assert.ok(out.error !== undefined);
  assert.deepEqual(JSON.parse(out.error), {
    jsonrpc: "2.0",
    id: 9,
    error: { code: -32602, message: "Invalid cwd" },
  });
});
