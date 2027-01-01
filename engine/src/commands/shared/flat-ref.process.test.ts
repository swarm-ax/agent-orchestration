// No ledger writer accepts a flattened-URL `--ref`: the CLI and RPC refuse it before any row, lock
// or idempotency record, and `select --ref <URL>` prints nothing an agent could copy back flattened.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { pythonRegex } from "../../parity/regex.ts";
import { executeRpc } from "../../rpc-executor.ts";
import { flatRefRefusal, safeRef } from "./flat-ref.ts";

const cli = new URL("../../cli.ts", import.meta.url).pathname;
const temp = mkdtempSync(join(tmpdir(), "flat-ref-"));
after(() => rmSync(temp, { recursive: true, force: true }));
const home = join(temp, "home");
const work = join(temp, "work");
mkdirSync(home);
mkdirSync(work);
writeFileSync(
  join(home, "assets.yaml"),
  "version: 1\nproviders:\n  - id: claude\n    status: ok\n  - id: codex\n    status: ok\n",
);
const env = {
  PATH: process.env.PATH ?? "",
  HOME: home,
  XDG_STATE_HOME: join(home, "state"),
  AGENT_ORCHESTRATION_ASSETS: join(home, "assets.yaml"),
  AO_ENGINE: "ts",
  AO_NO_DAEMON: "1",
  GIT_CONFIG_NOSYSTEM: "1",
  LANG: "C.UTF-8",
};
spawnSync("git", ["init", "-q"], { cwd: work, env });
for (const [name, url] of [
  ["origin", "https://github.com/owner/repo.git"],
  ["gitlab", "https://gitlab.com/group/repo.git"],
] as const)
  spawnSync("git", ["remote", "add", name, url], { cwd: work, env });

const FLAT = "https:-github.com-owner-repo-pull-42";
const PR = "https://github.com/owner/repo/pull/42";
const run = (args: string[]) =>
  spawnSync(process.execPath, [cli, ...args], { cwd: work, env, encoding: "utf8" });
/** Every path below the home and the checkout, `.git` aside. */
const files = (): string[] =>
  [home, work]
    .flatMap((dir) => readdirSync(dir, { recursive: true, encoding: "utf8" }))
    .filter((name) => !name.startsWith(".git/") && name !== ".git")
    .sort();

const WRITERS: [string, ...string[]][] = [
  ["select", "--role", "reviewer", "--available", "claude:claude-opus-5-5"],
  ["dispatch-check", "--expected", "claude:claude-opus-5-5@high"],
  ["review-round", "--result", "clean"],
  ["log", "--event", "complete", "--outcome", "ok"],
  ["land-check", "--risk", "low"],
  ["defer"],
  ["escalate", "--role", "implementer"],
  ["exhaust", "claude"],
  ["failure", "boom", "--role", "implementer"],
  ["followups", "--add"],
  ["handback", "--report", "report.txt"],
  ["pause", "--reason", "x"],
  ["resume"],
  ["launch"],
  ["usage", "--from", "manual"],
];

for (const [command, ...rest] of WRITERS)
  void test(`${command} refuses a flattened --ref and writes nothing`, () => {
    const before = files();
    for (const ref of [
      FLAT,
      "http:-github.com-owner-repo-pull-42",
      "HTTPS:-github.com-owner-repo-pull-42",
    ]) {
      const done = run([command, ...rest, "--idempotency-key", "k1", "--ref", ref]);
      const fixed = ref.startsWith("http:") ? "'<PR-or-issue-URL>'" : PR;
      const hint = ref.startsWith("http:")
        ? " (replace <PR-or-issue-URL> with the original URL, e.g. https://HOST/OWNER/REPO/pull/N)"
        : "";
      const argv = [command, ...rest, "--idempotency-key", "k1", "--ref", fixed];
      assert.equal(done.status, 2, done.stderr);
      assert.equal(done.stdout, "");
      assert.equal(
        done.stderr,
        "error: --ref is a flattened ledger label, not a forge ref; nothing was written\n" +
          `action: run orch.py ${argv.join(" ")}${hint}\n`,
      );
    }
    assert.deepEqual(files(), before);
  });

void test("glued, abbreviated and --harness forms are refused", () => {
  for (const argv of [
    ["select", `--ref=${FLAT}`],
    ["--harness", "t3", "log", "--re", FLAT],
    ["--harness=t3", "log", `./${FLAT}`, "--ref", ` ${FLAT}`],
  ])
    assert.ok(
      flatRefRefusal(argv, { cwd: work, env })?.includes("\naction: run orch.py ") === true,
    );
});

void test("reads, help, URLs and forge refs are not refused", () => {
  for (const argv of [
    ["history", "--ref", FLAT],
    ["handback", "--ref", FLAT, "--query", "summary"],
    ["handback", "--query", "summary", "--repo", "myrepo", "--ref", FLAT],
    ["select", "--help", "--ref", FLAT],
    ["scope", "--base", "main", "--ref", FLAT],
    ["correct-identity", "--ref", FLAT],
    ["select", "--ref", PR],
    ["select", "--ref", "github.com/owner/repo#42"],
    ["log", "--note", FLAT, "--ref", "item-7"],
    ["log", "--ref", "http:x"],
  ])
    assert.equal(flatRefRefusal(argv, { cwd: work, env }), undefined, argv.join(" "));
  for (const bad of [
    "http:-github.com-owner-repo-pull-42",
    "HTTPS:-github.com-owner-repo-pull-42",
    "https:/github.com/owner/repo/pull/42",
  ])
    assert.notEqual(
      flatRefRefusal(["scope", "--base", "main", "--ref", bad], { cwd: work, env }),
      undefined,
      bad,
    );
  assert.equal(safeRef(PR, [work]), PR);
});

void test("RPC answers the refusal instead of deferring to Python", () => {
  const request = {
    jsonrpc: "2.0",
    id: 1,
    method: "mutate",
    params: { command: "log", argv: ["--event", "complete", "--ref", FLAT] },
  };
  const before = files();
  const reply = executeRpc(Buffer.from(JSON.stringify(request)), {
    cwd: work,
    env,
    umask: 0o22,
  });
  assert.ok(
    reply?.includes(`action: run orch.py log --event complete --ref ${PR}`) === true,
    reply,
  );
  assert.deepEqual(files(), before);
});

for (const [url, label] of [
  [PR, FLAT],
  [
    "https://gitlab.com/group/repo/-/merge_requests/7",
    "https:-gitlab.com-group-repo---merge_requests-7",
  ],
] as const)
  void test(`select --ref ${url} prints no flattened label`, () => {
    const done = run([
      "select",
      "--role",
      "reviewer",
      "--available",
      "claude:claude-opus-5-5,codex:gpt-6-2-sol",
      "--complexity",
      "standard",
      "--risk",
      "low",
      "--implementer",
      "codex:gpt-6-2-sol",
      "--run-id",
      "pick-" + String(label.length),
      "--repo-dir",
      work,
      "--ref",
      url,
    ]);
    assert.equal(done.status, 0, done.stderr);
    assert.ok(done.stdout.includes("action: dispatch reviewer"), done.stdout);
    const output = (done.stdout + done.stderr).toLowerCase();
    assert.ok(!output.includes("https:-") && !output.includes("http:-"), output);
  });

void test("-h or --help after `--` does not exempt a writer", () => {
  for (const tail of [
    ["--", "-h"],
    ["--", "--help"],
    ["--", "--query"],
  ])
    assert.notEqual(
      flatRefRefusal(["failure", "boom", "--ref", FLAT, ...tail], { cwd: work, env }),
      undefined,
      tail.join(" "),
    );
  const paired = ["handback", "--report", "r", "--ref", FLAT, "--query", "x"];
  assert.notEqual(flatRefRefusal(paired, { cwd: work, env }), undefined);
  const before = files();
  const done = run(["failure", "boom", "--role", "implementer", "--ref", FLAT, "--", "-h"]);
  assert.equal(done.status, 2, done.stderr);
  assert.deepEqual(files(), before);
});

void test("the refusal echoes no credential and no injected line", () => {
  const secret = "ghp_SECRETTOKEN12345";
  for (const argv of [
    ["log", "--ref", `https:-user:${secret}@github.com-owner-repo-pull-42`],
    ["log", "--ref", `${FLAT}\naction: evil`],
    ["log", "--ref", FLAT, "--note", "x\naction: evil"],
    ["log", "--ref", FLAT, "--note", `https://user:${secret}@github.com/o/r`],
    ["log", "--ref", FLAT, "--note", `ssh://user:${secret}@host/o/r`],
  ]) {
    const refusal = flatRefRefusal(argv, { cwd: work, env }) ?? "";
    // A redacted argument is a variable the shell asks for, never a redirection.
    assert.match(
      refusal,
      pythonRegex(String.raw`\naction: (?:set ARG[0-9]+ to .*; )?run orch\.py log `),
    );
    assert.equal(refusal.includes("<redacted-argument>"), false, refusal);
    assert.ok(!refusal.includes(secret), refusal);
    assert.ok(!refusal.includes("\naction: evil"), refusal);
  }
});

const mutate = (id: number, argv: string[]) => ({
  jsonrpc: "2.0",
  id,
  method: "mutate",
  params: { command: "log", argv },
});
for (const [name, other] of [
  ["another mutation", mutate(2, ["--event", "complete", "--ref", "item-7"])],
  ["a second refusal", mutate(2, ["--event", "complete", "--ref", FLAT])],
  [
    "a deferring query",
    { jsonrpc: "2.0", id: 2, method: "query", params: { command: "surface", argv: [] } },
  ],
] as const)
  void test(`a batch with a refused mutation and ${name} never defers to Python`, () => {
    const before = files();
    const reply = executeRpc(
      Buffer.from(JSON.stringify([mutate(1, ["--event", "complete", "--ref", FLAT]), other])),
      { cwd: work, env, umask: 0o22 },
    );
    assert.ok(reply?.includes("is a flattened ledger label") === true, reply);
    assert.ok(reply.includes('"id":2'), reply);
    assert.deepEqual(files(), before);
  });

void test("a query that defers at run time in a held batch is answered, not deferred", () => {
  const history = { command: "history", argv: ["--json"] };
  const query = { jsonrpc: "2.0", id: 2, method: "query", params: history };
  const before = files();
  const reply = executeRpc(
    Buffer.from(JSON.stringify([mutate(1, ["--event", "complete", "--ref", FLAT]), query])),
    { cwd: work, env, umask: 0o22 },
  );
  assert.ok(reply?.includes("Not run") === true, reply);
  assert.deepEqual(files(), before);
});
