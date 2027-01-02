import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";

import { refIdentity } from "../ledger/attempt.ts";
import { runReviewRoundCommand } from "./review-round-cli.ts";

const orch = resolve(import.meta.dirname, "../../../../skills/agent-orchestration/scripts/orch.py");
const cwd = mkdtempSync(join(tmpdir(), "cap-query-"));
after(() => rmSync(cwd, { recursive: true, force: true }));
const env = {
  HOME: cwd,
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Test",
  GIT_COMMITTER_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
  AO_HOST_ID: "test-cap",
  AO_LEDGER_INDEX: "0",
  AO_NO_DAEMON: "1",
  LC_ALL: "C.UTF-8",
};
const git = (...args: string[]) =>
  execFileSync("git", args, { cwd, env, encoding: "utf8", stdio: "pipe" }).trim();
function commit(path: string, value: string) {
  writeFileSync(join(cwd, path), value);
  git("add", path);
  git("commit", "-m", path);
  return git("rev-parse", "HEAD");
}
git("init", "-b", "main");
git("remote", "add", "origin", join(cwd, "origin.git"));
git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
const base = commit(
  "AGENTS.md",
  '## Orchestration\n- Repo-name: demo\n- Review-options: {"on_cap":"final-review","max_rounds":1}\n',
);
const head = commit("app", "old\n");
const same = commit("app", "new\n");
git("checkout", "--detach", base);
const next = commit("upstream", "unrelated\n");
git("update-ref", "refs/remotes/origin/main", next);
git("cherry-pick", head);
const kept = git("rev-parse", "HEAD");
const crlf = commit("app", "old\r\n");
git("checkout", "--detach", kept);
const extra = commit("extra", "new\n");
const changed = commit("app", "new\n");
const quoted = commit("ñ", "new\n");
git("checkout", "--detach", head);
git("merge", "--no-edit", next);
const merged = git("rev-parse", "HEAD");
git("checkout", "--detach", kept);
const assets = join(cwd, "assets.yaml");
writeFileSync(
  assets,
  "version: 1\nproviders:\n  codex:\n    type: codex\n    models: [gpt-6-2-sol]\n",
);
const ref = "feature";
const common = {
  repo: "demo",
  ref,
  base,
  head,
  ts: "2026-12-25T09:00:00+00:00",
  ref_identity: refIdentity("demo", ref),
};
const review = {
  ...common,
  event: "review-round",
  role: "reviewer",
  dirty: false,
  implementer: "claude-opus-5-5",
};
function seed(pin: boolean, label: string, name: string) {
  const rows = [
    { ...review, run_id: "r1", charge_v1: 1, result: "findings", finding_classes: { security: 1 } },
    {
      ...common,
      event: "review-cap",
      decision: "final-review",
      cycle: "cy",
      worker_run: pin ? undefined : "final",
    },
  ];
  return (
    [
      ...rows,
      ...(pin
        ? []
        : [{ ...review, run_id: "final", result: "clean", cap_decision: "land", exact_run: true }]),
    ]
      .map(
        (r) =>
          JSON.stringify({ ...r, ref: label, ref_identity: refIdentity("demo", label) }) + "\n",
      )
      .join("") +
    (name === "numbered"
      ? JSON.stringify({
          ...common,
          ref: label,
          ref_identity: refIdentity("demo", label),
          event: "select",
          role: "reviewer",
          run_id: "review-" + kept + "-1",
        }) + "\n"
      : "")
  );
}

function run(name: string, b: string, hd: string, pin: boolean, expected: string, writes: number) {
  const home = join(cwd, "home-" + name);
  mkdirSync(home);
  const ledger = join(home, "ledger.jsonl");
  const trace = join(home, "commands");
  writeFileSync(
    join(home, "git"),
    '#!/bin/sh\necho "$@" >> "$HOME/commands"\nPATH="${PATH#*:}" exec git "$@"\n',
    { mode: 0o755 },
  );
  const options = {
    ...env,
    HOME: home,
    PATH: home + ":" + env.PATH,
    AGENT_ORCHESTRATION_ASSETS: assets,
  };
  const label = name === "numbered" ? "PR-4" : ref;
  const args = [
    "--ref",
    label,
    "--cap",
    "--base",
    b,
    "--head",
    hd,
    "--repo-dir",
    cwd,
    "--assets",
    assets,
    "--ledger",
    ledger,
    "--now",
    "2026-12-25T10:00:00Z",
  ];
  const raw = seed(pin, label, name);
  const original = name === "unprovenAuthor" ? raw.replaceAll("claude-opus-5-5", "réviseur") : raw;
  writeFileSync(ledger, original);
  const py = spawnSync("python3", [orch, "review-round", ...args], {
    cwd,
    env: { ...options, AO_ENGINE: "python", _AO_HANDED_OFF: "1" },
    encoding: "utf8",
  });
  const calls = () => readFileSync(trace, "utf8").trim().split("\n");
  const python = calls();
  const read = () => readFileSync(ledger, "utf8");
  const oracle = read();
  assert.ok(py.stdout.includes(expected), py.stdout + py.stderr);
  rmSync(ledger + ".reviews.lock.sqlite", { force: true });
  writeFileSync(ledger, original);
  writeFileSync(trace, "");
  const native = () =>
    runReviewRoundCommand(args, { cwd, env: { ...options, AO_ALLOW_PYTHON: "0" }, home });
  const ts = native();
  const actual = calls();
  console.log(name, python.length, actual.length);
  if (name.startsWith("quoted") || name === "unprovenAuthor") {
    assert.equal(ts.status, "defer");
    assert.equal(read(), original);
    assert.equal(existsSync(ledger + ".reviews.lock.sqlite"), false);
    return;
  }
  assert.equal(ts.status, "handled", JSON.stringify(ts));
  assert.deepEqual([ts.exitCode, ts.stdout, ts.stderr], [py.status, py.stdout, py.stderr]);
  const normalize = (s: string) =>
    s
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const row = JSON.parse(line) as Record<string, unknown>;
        delete row.idempotency_key;
        return row;
      });
  assert.deepEqual(normalize(read()), normalize(oracle));
  assert.equal(normalize(read()).length, normalize(original).length + writes);
  if (!writes) assert.equal(read(), original);
  if (writes) {
    const once = read();
    assert.equal(native().status, "handled");
    assert.equal(read(), once);
  }
  const subcommand = (line: string): string => {
    const tokens = line.split(" ");
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i] ?? "";
      if (tok === "-c" || tok === "-C" || tok === "--config-env") i += 1;
      else if (tok === "" || tok.startsWith("-")) continue;
      else return tok;
    }
    return "";
  };
  for (const operation of ["merge-tree", "patch-id", "rev-list", "diff"]) {
    const count = (xs: string[]) => xs.filter((x) => subcommand(x) === operation).length;
    assert.ok(count(actual) <= count(python), operation + " repeated in " + name);
  }
}

const cases: readonly [string, string, string, boolean, string, number][] = [
  ["preserved", next, kept, false, "--final-review", 0],
  ["unprovenAuthor", next, kept, false, "--final-review", 0],
  ["numbered", next, kept, false, "review-" + kept + "-2", 0],
  ["merged", next, merged, false, "--final-review", 0],
  ["crlf", next, crlf, false, "(app)", 0],
  ["quotedPin", next, quoted, true, "changed after the cap", 0],
  ["extra", next, extra, false, "(extra)", 0],
  ["changed", next, changed, false, "(app, extra)", 0],
  ["missing", next, "a".repeat(40), false, "missing", 0],
  ["included", head, same, false, "includes the reviewed head", 0],
  ["same", base, same, false, "(app)", 0],
  ["quoted", next, quoted, false, "changed after the cap", 0],
  ["repin", next, kept, true, "final-review", 1],
  ["blocked", next, changed, true, "(app, extra)", 0],
];
for (const args of cases) void test("cap query " + args[0], () => run(...args));
