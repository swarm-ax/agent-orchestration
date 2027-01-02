// Every deferral `scope` can reach, by the phase that decides it: a status and a reason, and the
// repository, ledger folder and assets untouched. Under-lock deferrals are in scope-race.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { spawnTextExec, type Exec } from "../../core/entry.ts";
import { tree } from "../../slice-router/host-shape/tree.ts";
import { underReviewsLock } from "./reviews-lock.ts";
import { runScopeCommand } from "./scope-cli.ts";

const box = mkdtempSync(join(tmpdir(), "ao-scope-defers-"));
after(() => rmSync(box, { recursive: true, force: true }));
const home = join(box, "home");
const state = join(box, "state");
mkdirSync(home);
mkdirSync(state);
const env = {
  PATH: process.env.PATH ?? "",
  HOME: home,
  AO_HOST_ID: "fixture",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "f",
  GIT_AUTHOR_EMAIL: "f@example.invalid",
  GIT_COMMITTER_NAME: "f",
  GIT_COMMITTER_EMAIL: "f@example.invalid",
};
function repository(name: string, policy?: string): string {
  const dir = join(box, name);
  mkdirSync(dir);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, env, encoding: "utf8" });
  git("-c", "maintenance.auto=false", "-c", "gc.auto=0", "init", "-q", "-b", "main", "--template=");
  git("config", "--local", "maintenance.auto", "false");
  git("config", "--local", "gc.auto", "0");
  if (policy !== undefined) {
    mkdirSync(join(dir, ".agents"));
    writeFileSync(join(dir, ".agents/orchestration.md"), `# Orchestration policy\n\n${policy}\n`);
    git("add", "-A");
  }
  git("commit", "-q", "--allow-empty", "-m", "base");
  git("commit", "-q", "--allow-empty", "-m", "head");
  git("remote", "add", "origin", "https://github.com/acme/widget.git");
  return dir;
}
const plain = repository("widget");
const surface = (value: string) => `- Surface: ${value}`;
const delegated = '{"delegate_high_risk": true}';

function file(name: string, text: string): string {
  const path = join(state, name);
  writeFileSync(path, text);
  return path;
}
const assets = file("assets.yaml", "");
const transfers = file("transfers.yaml", "preferences:\n  review:\n    repo_transfers: {}\n");

function ledger(name: string, rows: readonly object[], locked = true): string {
  const path = file(name, rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
  if (locked) underReviewsLock(realpathSync(path), undefined, () => undefined);
  // The write lock is the same one-table guard database.
  if (locked) copyFileSync(`${path}.reviews.lock.sqlite`, `${path}.write.lock.sqlite`);
  return path;
}
const empty = ledger("empty.jsonl", []);
const inner = repository("inner");
const within = join(inner, "receipts.jsonl");
writeFileSync(within, "");
underReviewsLock(realpathSync(within), undefined, () => undefined);
copyFileSync(`${within}.reviews.lock.sqlite`, `${within}.write.lock.sqlite`);
const range = { event: "implementation", repo: "widget", ref: "topic" };
const other = ledger("identity.jsonl", [{ ...range, ref: "topic" }]);
const unreadable = file("bad.jsonl", "{bad\n");
mkdirSync(join(home, ".local/state/agent-orchestration"), { recursive: true });
writeFileSync(join(home, ".local/state/agent-orchestration/host-id"), "");

/** Two receipts for the range a receipt run would record. */
function twice(): string {
  const rev = (name: string) =>
    execFileSync("git", ["rev-parse", name], { cwd: plain, env, encoding: "utf8" }).trim();
  const row = {
    ...range,
    base: rev("HEAD~1"),
    head: rev("HEAD"),
    ref_identity: { version: 1, kind: "local", namespace: "widget", local_id: "topic" },
  };
  return ledger("twice.jsonl", [row, row]);
}

/** Two merge bases between the two heads. */
function crissCross(): { dir: string; base: string; head: string } {
  const dir = repository("criss");
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: dir, env, encoding: "utf8" }).trim();
  const commit = (message: string) => git("commit", "-q", "--allow-empty", "-m", message);
  git("switch", "-q", "-c", "side");
  commit("b");
  const b = git("rev-parse", "HEAD");
  git("switch", "-q", "main");
  commit("a");
  const a = git("rev-parse", "HEAD");
  git("merge", "-q", "--no-ff", "--no-edit", b);
  const x = git("rev-parse", "HEAD");
  git("switch", "-q", "side");
  git("merge", "-q", "--no-ff", "--no-edit", a);
  return { dir, base: x, head: git("rev-parse", "HEAD") };
}
const criss = crissCross();

/** Real git, except that `diff` throws. */
const thrownDiff: Exec = (request) =>
  request.args.includes("diff") ? assert.fail("diff unavailable") : spawnTextExec(request);

type Flags = Readonly<Record<string, string>>;
/** A receipt run on `HEAD~1`, with `flags` replacing or adding options. */
function receipt(flags: Flags = {}): string[] {
  const all: Record<string, string> = {
    "--base": "HEAD~1",
    "--assets": assets,
    "--ledger": empty,
    "--author": "claude:claude-opus-5-5@high",
    "--author-role": "implementer",
    "--ref": "topic",
    ...flags,
  };
  return Object.entries(all).flat();
}
void test("identical incomplete receipts conflict with the requested author only once", () => {
  const path = twice();
  const before = tree(box);
  const result = runScopeCommand(receipt({ "--ledger": path }), { cwd: plain, env });
  assert.deepEqual(result, {
    status: "handled",
    exitCode: 1,
    stdout:
      "action: use the original effective author for this range or reconcile its scope receipt\n",
    stderr: "",
  });
  assert.deepEqual(tree(box), before);
});
const task = ["--task", "implementation", "--role", "orchestrator", "--risk", "high"];
const brief = ["--base", "HEAD", ...task, "--outcome", "done", "--stop", "blocked"];

const delegatedRepo = repository("delegated", surface(delegated));
const HEAD = ["--base", "HEAD"];
type Case = readonly [
  phase: string,
  reason: string,
  argv: string[],
  cwd?: string,
  overrides?: { exec?: Exec; host?: string },
];

const CASES: readonly Case[] = [
  ["parse", "blank path option", [...HEAD, "--repo", " "]],
  ["parse", "expanduser needs argparse", [...HEAD, "--repo", "~nobody"]],
  ["parse", "checkout missing or unreadable", [...HEAD, "--repo", join(box, "absent")]],
  ["parse", "--ref URL needs argparse", [...HEAD, "--ref", "https://h/o/r"]],
  ["flags", "scope --idempotency-key needs Python", [...HEAD, "--idempotency-key", "k"]],
  ["flags", "scope unsafe base needs Python", ["--base", "a..b"]],
  ["flags", "scope invalid --expect glob needs Python", [...HEAD, "--expect", "[z-a]"]],
  ["task", "scope task policy unavailable", [...brief, "--assets", state], delegatedRepo],
  ["git", "scope diff needs Python", HEAD, plain, { exec: thrownDiff }],
  [
    "receipt",
    "scope repo transfers",
    receipt({
      "--assets": file(
        "configured-transfers.yaml",
        "preferences:\n  review:\n    repo_transfers: {github.com/acme/old: github.com/acme/widget}\n",
      ),
    }),
  ],
  ["receipt", "scope author configuration", receipt({ "--catalog": join(box, "absent.yaml") })],
  ["ledger", "scope receipt identity", receipt({ "--ledger": other })],
  [
    "ledger",
    "scope ledger inside checkout",
    receipt({ "--ref": "item 1", "--ledger": "receipts.jsonl" }),
    inner,
  ],
  ["ledger", "scope ledger preflight", receipt({ "--ledger": unreadable })],
  ["ledger", "scope ledger preflight", receipt(), plain, { host: "" }],
];

for (const [phase, reason, argv, cwd = plain, overrides = {}] of CASES)
  void test(`scope defers in ${phase}: ${reason}`, () => {
    const before = tree(box);
    const typed = [...argv];
    const result = runScopeCommand(argv, {
      cwd,
      env: overrides.host === undefined ? env : { ...env, AO_HOST_ID: overrides.host },
      exec: overrides.exec,
    });
    assert.deepEqual(result, { status: "defer", reason });
    assert.deepEqual(argv, typed);
    assert.deepEqual(tree(box), before);
  });

const oracle = new URL("../../../../skills/agent-orchestration/scripts/orch.py", import.meta.url)
  .pathname;
const harnessBrief = [
  ...brief,
  "--assets",
  file(
    "harness.yaml",
    `preferences:
  owner_language: en
  tick:
    interval_minutes: 15
harnesses:
  codex:
    preferences:
      owner_language: fr
      tick:
        interval_minutes: 25
      surface:
        delegate_high_risk: true
    routines:
      tick:
        interval_minutes: 20
`,
  ),
];
const duplicates = "providers:\n  - id: codex\n  - id: CODEX\n";
const duplicateBrief = [...brief, "--assets", file("duplicate.yaml", duplicates)];
const duplicateScoped = [
  ...brief,
  "--assets",
  file(
    "duplicate-scoped.yaml",
    duplicates + "harnesses:\n  codex:\n    preferences:\n      owner_language: fr\n",
  ),
];
const codex = { CODEX_THREAD_ID: "t-123" };
const native: [string, string[], string, typeof codex?][] = [
  ["duplicate providers", duplicateBrief, plain],
  ["duplicate providers with Surface", duplicateBrief, delegatedRepo],
  ["duplicate providers with harness", duplicateScoped, plain, codex],
  ["duplicate providers with Surface and harness", duplicateScoped, delegatedRepo, codex],
  ["harness language and interval", harnessBrief, delegatedRepo, codex],
  ["harness delegation without Surface", harnessBrief, plain, codex],
  ["inactive harness", harnessBrief, plain],
  ["incomplete", [...HEAD, "--task", "implementation"], plain],
  ["malformed", brief, repository("nope", surface("nope"))],
  [
    "sibling",
    brief,
    repository("sibling", surface('{"delegate_high_risk": true, "orchestrator_min_phases": 3}')),
  ],
  ["invalid bool", brief, repository("option", surface('{"delegate_high_risk": "yes"}'))],
  ["invalid sibling", brief, repository("zero", surface('{"orchestrator_min_hours":0}'))],
  [
    "custom tick options",
    brief,
    repository(
      "custom-tick",
      surface(delegated) +
        '\n- Tick: {"interval_minutes":12,"jitter_seconds":0,"stall_minutes_by_work_type":{"reviewer":7},"signals":["check-memory"]}',
    ),
  ],
  [
    "invalid tick sibling restores local interval",
    harnessBrief,
    repository(
      "invalid-tick",
      surface(delegated) + '\n- Tick: {"interval_minutes":12,"signals":["bad name"]}',
    ),
    codex,
  ],
  ["empty brief field", brief, repository("invalid", `${surface(delegated)}\n- Owner-language: `)],
  ["outdated install", HEAD, repository("outdated", "- Skill-version: >=999.0.0")],
  [
    "unknown policy options before delegated brief",
    brief,
    repository(
      "unknown",
      surface(delegated) + '\n- Board: {"state_prefixes":{"z":[],"a":[]},"future":7}',
    ),
  ],
  ["tick", brief, repository("tick", surface(delegated) + '\n- Tick: {"interval_minutes":12}')],
  [
    "local settings",
    [
      ...brief,
      "--assets",
      file("tick.yaml", "preferences:\n  owner_language: es\n  tick:\n    interval_minutes: 17\n"),
    ],
    delegatedRepo,
  ],
  ["language", brief, repository("language", surface(delegated) + "\n- Owner-language: !!")],
  ["Unicode", brief.with(-3, "terminó ✓"), delegatedRepo],
  ["nonprinting", brief.with(-1, "a\u00a0b"), delegatedRepo],
  ["criss-cross", ["--base", criss.base, "--head", criss.head], criss.dir],
  ["ledger flag without receipt author", [...HEAD, "--ledger", empty], plain],
];
for (const [name, argv, cwd, caller] of native)
  void test(`scope matches Python without writes: ${name}`, () => {
    const before = tree(box);
    const py = spawnSync("python3", [oracle, "scope", ...argv], {
      cwd,
      env: {
        ...env,
        ...caller,
        LANG: "C.UTF-8",
        AO_ENGINE: "python",
        _AO_HANDED_OFF: "1",
        PYTHONDONTWRITEBYTECODE: "1",
      },
      encoding: "utf8",
    });
    assert.deepEqual(
      runScopeCommand(argv, {
        cwd,
        env: { ...env, ...caller, AO_ENGINE: "ts", AO_ALLOW_PYTHON: "0" },
      }),
      {
        status: "handled",
        exitCode: py.status,
        stdout: py.stdout,
        stderr: py.stderr,
      },
    );
    assert.deepEqual(tree(box), before);
  });

void test("scope handles o/r natively with exact Python parity and AO_ALLOW_PYTHON=0", () => {
  const tsLedger = file("or-ts.jsonl", "");
  const pyLedger = file("or-py.jsonl", "");
  const flags = (path: string) =>
    receipt({ "--ledger": path, "--ref": "o/r", "--now": "2026-12-01T00:00:00Z" });
  const ts = runScopeCommand(flags(tsLedger), {
    cwd: plain,
    env: { ...env, AO_ENGINE: "ts", AO_ALLOW_PYTHON: "0" },
  });
  const py = spawnSync("python3", [oracle, "scope", ...flags(pyLedger)], {
    cwd: plain,
    env: {
      ...env,
      LANG: "C.UTF-8",
      AO_ENGINE: "python",
      _AO_HANDED_OFF: "1",
      PYTHONDONTWRITEBYTECODE: "1",
    },
    encoding: "utf8",
  });
  assert.deepEqual(ts, {
    status: "handled",
    exitCode: py.status,
    stdout: py.stdout,
    stderr: py.stderr,
  });
});

const nodeCli = new URL("../../cli.ts", import.meta.url).pathname;

function output(command: string, argv: string[], cwd: string, extra: NodeJS.ProcessEnv) {
  const result = spawnSync(command, argv, {
    cwd,
    env: { ...env, LANG: "C.UTF-8", PYTHONDONTWRITEBYTECODE: "1", ...extra },
    encoding: "utf8",
  });
  assert.ifError(result.error);
  return [result.status, result.stdout, result.stderr];
}

for (const failDiff of [false, true])
  void test(`scope CLI matches Python with an empty transfer map and diff failure=${failDiff}`, () => {
    const bin = join(box, "git-bin");
    if (failDiff) {
      mkdirSync(bin);
      writeFileSync(
        join(bin, "git"),
        '#!/bin/sh\nif [ "$2" = diff ]; then exit 1; fi\nexport PATH="${PATH#*:}"\nexec git "$@"\n',
        { mode: 0o755 },
      );
    }
    const path = failDiff ? `${bin}:${env.PATH}` : env.PATH;
    const flags = (engine: string) =>
      receipt({
        "--assets": transfers,
        "--ledger": file(`diff-${failDiff}-${engine}.jsonl`, ""),
        "--ref": "o/r",
        "--now": "2026-12-01T00:00:00Z",
      });
    const expected = output("python3", [oracle, "scope", ...flags("py")], plain, {
      AO_ENGINE: "python",
      _AO_HANDED_OFF: "1",
      PATH: path,
    });
    assert.equal(expected[0], failDiff ? 1 : 0, expected.join("\n"));
    assert.ok(String(expected[1]).startsWith("implementation receipt:"));
    const actual = output(process.execPath, [nodeCli, "scope", ...flags("ts")], plain, {
      AO_ENGINE: "ts",
      AO_ALLOW_PYTHON: "0",
      PATH: path,
    });
    assert.deepEqual(actual, expected);
  });

void test("scope CLI prints project-installed compatibility warnings with Python disabled", () => {
  const dir = repository(
    "project's repo",
    '- Tick: {"new_option":true}\n- Skill-version: >=999.0.0',
  );
  writeFileSync(join(dir, "skills-lock.json"), '{"skills":{"agent-orchestration":{}}}');
  const argv = ["scope", ...HEAD];
  const expected = output("python3", [oracle, ...argv], dir, {
    AO_ENGINE: "python",
    _AO_HANDED_OFF: "1",
  });
  assert.equal(expected[0], 0, expected.join("\n"));
  assert.ok(String(expected[1]).includes("npx skills update agent-orchestration -p"));
  assert.deepEqual(
    output(process.execPath, [nodeCli, ...argv], dir, {
      AO_ENGINE: "ts",
      AO_ALLOW_PYTHON: "0",
    }),
    expected,
  );
});
