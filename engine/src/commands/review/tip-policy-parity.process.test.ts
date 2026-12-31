// The checkout and target-tip policy of `review-round` and `land-check`, each run whole against
// Python on the same checkout: stdout, exit code and ledger rows, with no Python allowed.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

const ROOT = resolve(import.meta.dirname, "../../../..");
const ORCH = join(ROOT, "skills/agent-orchestration/scripts/orch.py");
const CLI = join(ROOT, "engine/src/cli.ts");
const NOW = "2026-12-30T12:00:00+00:00";

type Outcome = { status: number | null; stdout: string; stderr: string; rows: unknown[] };
type Setup = {
  /** The policy lines of the target tip; `checkout` replaces them on the reviewed branch. */
  tip: string;
  checkout?: string;
  lock?: "global" | "project";
  remote?: boolean;
};

function rowsOf(path: string): unknown[] {
  if (!existsSync(path)) return [];
  const lines = readFileSync(path, "utf8").split("\n").filter(Boolean);
  return lines.map((line) => {
    const {
      entry_id: _id,
      ts: _ts,
      idempotency_key: _key,
      ...row
    } = JSON.parse(line) as Record<string, unknown>;
    return row;
  });
}

function outcomes(setup: Setup, command: "review-round" | "land-check"): [Outcome, Outcome] {
  const dir = mkdtempSync(join(tmpdir(), "tip-policy-"));
  try {
    const repo = join(dir, "repo");
    const home = join(dir, "home");
    mkdirSync(repo);
    mkdirSync(join(home, ".agents"), { recursive: true });
    const base: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: home, TZ: "UTC" };
    Object.assign(base, { GIT_CONFIG_NOSYSTEM: "1", AO_OFFLINE: "1", AO_NO_DAEMON: "1" });
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.org", ...args], {
        cwd: repo,
        env: base,
        encoding: "utf8",
      }).trim();
    const policy = (lines: string) =>
      writeFileSync(join(repo, "AGENTS.md"), `## Orchestration\n- Repo-name: demo\n${lines}\n`);
    const lock = JSON.stringify({ skills: { "agent-orchestration": {} } });
    if (setup.lock === "global") writeFileSync(join(home, ".agents/.skill-lock.json"), lock);
    if (setup.lock === "project") writeFileSync(join(repo, "skills-lock.json"), lock);
    git("init", "-q", "-b", "main");
    policy(setup.tip);
    git("add", ".");
    git("commit", "-qm", "base");
    const tip = git("rev-parse", "HEAD");
    if (setup.remote !== false) {
      git("remote", "add", "origin", "https://github.com/org/demo.git");
      git("update-ref", "refs/remotes/origin/main", tip);
      git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    }
    git("checkout", "-qb", "feat");
    if (setup.checkout !== undefined) policy(setup.checkout);
    mkdirSync(join(repo, "src"));
    writeFileSync(join(repo, "src/change.ts"), "change\n");
    git("add", ".");
    git("commit", "-qm", "change");
    const head = git("rev-parse", "HEAD");
    const assets = join(dir, "assets.yaml");
    writeFileSync(assets, "version: 1\npreferences: {}\n");
    const ledger = join(dir, "ledger.jsonl");
    const seeded = { event: "review-round", repo: "demo", ref: "task-7", base: tip, head };
    const seed =
      command === "review-round"
        ? ""
        : JSON.stringify({
            ...seeded,
            result: "clean",
            dirty: false,
            run_id: "rev",
            evidence: ["diff-ok"],
            ts: "2026-12-25T10:00:00Z",
          }) + "\n";
    const args = [command, "--ref", "task-7", "--repo-dir", repo, "--assets", assets];
    args.push("--ledger", ledger, "--now", NOW, "--base", tip, "--head", head);
    if (command === "review-round") args.push("--result", "clean", "--run-id", "rev-1");
    if (command === "review-round")
      args.push(
        "--reviewer",
        "codex:gpt-6.3-astra@high",
        "--implementer",
        "claude:claude-sonnet-5-6@high",
        "--evidence",
        "ok",
      );
    else args.push("--risk", "low");
    const run = (exe: string, script: string, env: NodeJS.ProcessEnv): Outcome => {
      for (const name of readdirSync(dir))
        if (name.startsWith("ledger")) rmSync(join(dir, name), { recursive: true });
      writeFileSync(ledger, seed);
      const { status, stdout, stderr } = spawnSync(exe, [script, ...args], {
        cwd: repo,
        env: { ...base, ...env },
        encoding: "utf8",
      });
      // Only the engine names the lineage that AO_NO_DAEMON turned off.
      const errors = stderr.split("\n").filter((line) => !line.startsWith("lineage: "));
      return { status, stdout, stderr: errors.join("\n"), rows: rowsOf(ledger) };
    };
    const python = { AO_ENGINE: "python", AO_NATIVE: "0", AO_LEDGER_CACHE: "0" };
    const py = run("python3", ORCH, python);
    const ts = run(process.execPath, CLI, { AO_ENGINE: "ts", AO_ALLOW_PYTHON: "0" });
    return [py, ts];
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const COMMANDS = ["review-round", "land-check"] as const;
const options = `- Context: {"refresh_tokens":1000,"refresh_percent":null}
- Usage: {"flag_unapproved_fast":true}
- Release: {"notify":"all"}
- Supervision: {"report_progress":"always","child_health":{"window_hours":2}}
- Tick: {"interval_minutes":5,"signals":["a.b"],"stall_minutes_by_work_type":{"impl":5}}
- Refusal: {"retries":1,"reword_first":true}
- Board: {"stale_hours":4,"nudge_timezone":"local","default_repo":"a/b"}
- Ledger: {"daily_min_ratio":0.5,"daily_timezone":"Europe/Madrid"}
- Worktrees: {"retire":"auto","min_idle_hours":0}
- Review-options: {"max_rounds":4,"hygiene_paths":["a/[b-c]*"]}`;
const fields = `- Skill-version: >=0.1.0
- Rebalance: auto
- Worker-self-review: cheap
- Prod-changes: ask
- Prod-window-override: allow
- Report-acks: true
- Prod: infra/**; deploy/[a-c]*
- Review-skip: codex -> docs/**
- Merged-result env: ["CI"]
- Models: ui → family:unknown (note)
- High risk: class:a:b (x; y); source:app/[id]/p.ts; lib/**`;
const unknown = `- Tick: {"zz":1,"aa":2}
- Review-options: {"max_rounds":4,"nope":1,"by_harness":{"t3":{"x":1}}}
- Board: {"b":1}`;
const newer = "- Skill-version: >=999.0.0";

/** `[name, setup, review-round exit, land-check exit]`. */
const ANSWERED: readonly [string, Setup, number, number][] = [
  ["every option map", { tip: options }, 0, 0],
  ["the other fields", { tip: fields }, 0, 0],
  ["a target High risk rule", { tip: "- High risk: source:src/change.ts" }, 0, 0],
  ["unknown keys, global lock", { tip: unknown, lock: "global" }, 0, 0],
  ["unknown keys, project lock", { tip: unknown, lock: "project" }, 0, 0],
  ["other unknown keys", { tip: unknown, checkout: '- Tick: {"zz":1,"b":2}' }, 0, 0],
  ["an outdated install, global lock", { tip: newer, lock: "global" }, 3, 3],
  ["an outdated install, project lock", { tip: newer, lock: "project" }, 3, 3],
  ["a newer target", { tip: `${unknown}\n${newer}`, checkout: "- Land: x" }, 3, 3],
  ["a newer checkout", { tip: "- Land: x", checkout: `${unknown}\n${newer}` }, 3, 0],
  ["Known failures", { tip: "- Known failures: /ETIMEDOUT/ => rerun" }, 0, 3],
];
for (const [name, setup, review, land] of ANSWERED)
  void test(`review-round and land-check match Python for ${name}`, () => {
    for (const command of COMMANDS) {
      const [py, ts] = outcomes(setup, command);
      assert.deepEqual(ts, py, command);
      assert.equal(ts.status, command === "review-round" ? review : land, ts.stdout + ts.stderr);
    }
  });

void test("land-check reads the checkout's warnings and hold without a target tip", () => {
  for (const [tip, status] of [[unknown], [`${unknown}\n${newer}`, 3]] as const) {
    const [py, ts] = outcomes({ tip, remote: false }, "land-check");
    assert.deepEqual(ts, py);
    assert.ok(ts.stdout.startsWith("warning: AGENTS.md: unknown policy key 'Tick.aa' ignored; "));
    if (status !== undefined) assert.equal(ts.status, status);
  }
});

void test("a target field Python reports as invalid never lands nor writes a row", () => {
  for (const line of [
    'Board: {"stale_hours":0}',
    'Board: {"state_prefixes":1e2}',
    'Priority: {"thresholds":0.5}',
    'Supervision: {"child_health":-0.0}',
    'Review-options: {"by_harness":{"t3":0.5}}',
    'Tick: {"x":1,"interval_minutes":0}',
    "Known failures: free text",
    "High risk: src/a b",
    "Merged-result env: [1]",
    "Rebalance: never",
    "Skill-version: 1.2",
  ]) {
    const [py, ts] = outcomes({ tip: `- ${line}` }, "land-check");
    assert.equal(py.status, 3, line);
    assert.equal(ts.status, 1, line);
    assert.equal(ts.stdout, "");
    assert.ok(ts.stderr.includes("land-check call is not ported to the engine"));
    assert.equal(ts.rows.length, 1);
  }
});
