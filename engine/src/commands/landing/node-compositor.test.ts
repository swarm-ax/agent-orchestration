import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../../tooling/process-timeout.fixture.ts";
import { runGit, spawnExec, type Exec, type ExecOutcome } from "../../core/entry.ts";
import { Defer } from "../review/report-text.ts";
import { landCheckCmd, nodeCompositorPorts, type NodeLandingEnv } from "./entry-p9b.ts";
import { nodePreflightFacts, stopHold, type GateLike } from "./entry-p9b1.ts";
import { githubMarkerPath, nodeStateFiles, pyJsonLoads, type PyObject } from "./forge/entry.ts";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const SHA_C = "c".repeat(40);
const ok = (stdout = ""): ExecOutcome => ({
  kind: "exit",
  status: 0,
  stdout: Buffer.from(stdout),
  stderr: Buffer.alloc(0),
});
const fail = (status = 1, stderr = ""): ExecOutcome => ({
  kind: "exit",
  status,
  stdout: Buffer.alloc(0),
  stderr: Buffer.from(stderr),
});

function withTmp(run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "p9b-unit-"));
  try {
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function makeEnv(
  dir: string,
  extra: Partial<NodeLandingEnv> = {},
): { env: NodeLandingEnv; lines: string[] } {
  const lines: string[] = [];
  const env: NodeLandingEnv = {
    cwd: dir,
    env: { HOME: dir, AO_HOST_ID: "host-p9b" },
    out: (l) => void lines.push(l),
    clock: { monotonic: () => 100 },
    sleep: () => undefined,
    probe: () => "runs",
    plain: () => true,
    ...extra,
  };
  return { env, lines };
}

void test("landCheckCmd handles missing/invalid args and queue-confirmation holds without writes", () => {
  withTmp((dir) => {
    const ledgerDir = join(dir, "nested-ledger");
    const ledger = join(ledgerDir, "ledger.jsonl");
    const opts = { cwd: dir, env: { HOME: dir, AO_HOST_ID: "host-p9b" }, exec: () => fail(1) };

    const missingReq = landCheckCmd(["--risk", "low"], opts);
    assert.equal(missingReq.status, "handled");
    assert.equal(missingReq.exitCode, 2);
    assert.ok(missingReq.stderr.includes("--ref"));
    assert.equal(existsSync(ledgerDir), false);

    const badQc = landCheckCmd(
      ["--ref", "item-1", "--risk", "low", "--queue-confirmation", "pending", "--ledger", ledger],
      opts,
    );
    assert.equal(badQc.status, "handled");
    assert.equal(badQc.exitCode, 3);
    assert.ok(badQc.stdout.includes("use --queue-confirmation"));
    assert.equal(existsSync(ledgerDir), false);

    const badStatus = landCheckCmd(
      ["--status", "--ref", "item-1", "--risk", "low", "--ledger", ledger],
      opts,
    );
    assert.equal(badStatus.status, "handled");
    assert.equal(badStatus.exitCode, 3);
    assert.ok(badStatus.stdout.includes("use --status --adapter"));
    assert.equal(existsSync(ledgerDir), false);
  });
});

void test("Check #62 / #65: --plan and repo_transfers write nothing with 0 dirs, 0 locks, 0 writes", () => {
  withTmp((dir) => {
    const repo = join(dir, "repo");
    mkdirSync(repo);
    const stateDir = join(dir, "state");
    const ledger = join(stateDir, "ledger.jsonl");
    const assets = join(dir, "assets.yaml");
    writeFileSync(assets, "preferences:\n  review:\n    repo_transfers:\n      old: new\n");
    const exec: Exec = (req) => {
      if (req.args.includes("remote") && !req.args.includes("get-url")) return ok("");
      if (req.args.includes("--is-inside-work-tree")) return ok("true\n");
      if (req.args.includes("rev-parse") && req.args.includes("--show-toplevel"))
        return ok(`${repo}\n`);
      if (req.args.includes("cat-file")) return ok("commit\n");
      if (req.args.includes("merge-base") && req.args.includes("--is-ancestor"))
        return req.args.at(-2) === SHA_A ? ok("") : fail(1);
      if (req.args.includes("rev-parse") && req.args.includes("--verify")) return ok(`${SHA_A}\n`);
      if (req.args.includes("merge-base")) return ok(`${SHA_A}\n`);
      return fail(1);
    };
    const baseOpts = {
      cwd: repo,
      env: { HOME: dir, AO_HOST_ID: "host-p9b" },
      exec,
    };

    const planRes = landCheckCmd(
      ["--plan", "--ref", "item-1", "--risk", "low", "--repo-dir", repo, "--ledger", ledger],
      baseOpts,
    );
    assert.equal(planRes.status === "handled" && planRes.exitCode, 1);
    assert.equal(existsSync(stateDir), false);

    const trRes = landCheckCmd(
      [
        "--ref",
        "item-1",
        "--risk",
        "low",
        "--repo-dir",
        repo,
        "--base",
        SHA_A,
        "--head",
        SHA_B,
        "--assets",
        assets,
        "--ledger",
        ledger,
      ],
      baseOpts,
    );
    assert.equal(trRes.status, "defer");
    assert.equal(existsSync(stateDir), false);
    assert.deepEqual(
      readdirSync(dir).filter((n) => n.includes("lock") || n.includes("receipt")),
      [],
    );
  });
});

function revParseVerify(arg: string): ExecOutcome {
  if (arg.includes("origin/main") || arg.startsWith(SHA_A)) return ok(`${SHA_A}\n`);
  return arg.startsWith(SHA_B) ? ok(`${SHA_B}\n`) : fail(1);
}

function makeRangeDiffExec(repo: string): Exec {
  const simple: readonly (readonly [string, string])[] = [
    ["get-url", "https://github.com/org/repo.git\n"],
    ["symbolic-ref", "refs/remotes/origin/main\n"],
    ["--is-inside-work-tree", "true\n"],
    ["--show-toplevel", `${repo}\n`],
    ["ls-tree", ""],
    ["--git-common-dir", `${join(repo, ".git")}\n`],
    ["cat-file", "commit\n"],
  ];
  return (req) => {
    const has = (x: string) => req.args.includes(x);
    if (has("remote") && !has("get-url")) return ok("origin\n");
    if (has("rev-parse") && has("--verify")) return revParseVerify(req.args.at(-1) ?? "");
    if (has("merge-base") && has("--all")) return ok(`${SHA_A}\n`);
    if (has("merge-base") && has("--is-ancestor"))
      return req.args.at(-2) === SHA_A ? ok("") : fail(1);
    const hit = simple.find(([k]) => has(k));
    return hit ? ok(hit[1]) : fail(1);
  };
}

void test("Check #62: unported --idempotency-key and range-diff ledger row defer before lockfile", () => {
  withTmp((dir) => {
    const repo = join(dir, "repo");
    mkdirSync(repo);
    const ledgerDir = join(dir, "ledger-dir");
    mkdirSync(ledgerDir);
    const ledger = join(ledgerDir, "ledger.jsonl");
    writeFileSync(
      ledger,
      JSON.stringify({
        event: "review-round",
        repo: "repo",
        ref: "item-1",
        base: SHA_A,
        head: SHA_B,
        old_base: SHA_A,
        old_head: SHA_C,
        scope: "range-diff",
        result: "clean",
        dirty: false,
        run_id: "r1",
      }) + "\n",
    );
    const assets = join(dir, "assets.yaml");
    writeFileSync(assets, "preferences: {}\n");
    const opts = {
      cwd: repo,
      env: { HOME: dir, AO_HOST_ID: "host-p9b" },
      exec: makeRangeDiffExec(repo),
    };

    const idem = landCheckCmd(
      [
        "--ref",
        "item-1",
        "--risk",
        "low",
        "--repo-dir",
        repo,
        "--ledger",
        ledger,
        "--idempotency-key",
        "k1",
      ],
      opts,
    );
    assert.equal(idem.status, "defer");
    assert.deepEqual(readdirSync(ledgerDir), ["ledger.jsonl"]);

    const rd = landCheckCmd(
      [
        "--ref",
        "item-1",
        "--risk",
        "low",
        "--repo-dir",
        repo,
        "--base",
        SHA_A,
        "--head",
        SHA_B,
        "--assets",
        assets,
        "--ledger",
        ledger,
      ],
      opts,
    );
    assert.equal(rd.status, "defer");
    assert.deepEqual(readdirSync(ledgerDir), ["ledger.jsonl"]);
  });
});

void test("nodeCompositorPorts enforces P8b F1/F2 and exposes full CompositorPorts contract", () => {
  withTmp((dir) => {
    const { env } = makeEnv(dir, { exec: () => fail(1) });
    const ports = nodeCompositorPorts(env);
    assert.equal(typeof ports.landingInputs, "function");
    assert.equal(typeof ports.landingPolicy, "function");
    assert.equal(typeof ports.precheck, "function");
    assert.equal(typeof ports.reviewEvidence, "function");
    assert.equal(typeof ports.reviewApproval, "function");
    assert.equal(typeof ports.confirmObservedStatus, "function");
    assert.equal(typeof ports.approvedLanding, "function");
    assert.equal(typeof ports.queueStatus, "function");
    assert.equal(typeof ports.withSnapshot, "function");
  });
});

void test("a backtick cannot hide an unbalanced High risk glob", () => {
  withTmp((dir) => {
    const { env } = makeEnv(dir);
    writeFileSync(join(dir, "AGENTS.md"), "## Orchestration\n- High risk: src/`[`\n");
    const facts = nodePreflightFacts(env, {
      repoDir: dir,
      assets: new Map(),
      ledgerPath: join(dir, "ledger.jsonl"),
      emit: env.out,
    });
    assert.throws(() => facts.identityPolicy(null), Defer);
  });
});

function gateProbe(events: string[]): GateLike {
  return {
    landingDecision: null,
    inputs: { head: SHA_A },
    deferReminder: () => undefined,
    hold: (reason) => {
      events.push(reason);
      return 3;
    },
    recordPassed: () => void events.push("passed"),
  };
}
void test("merged receipt reconciliation passes and emits its action without a preflight hold", () => {
  const events: string[] = [];
  const stop = { rc: 0, passed: true as const, action: "merged", recorded: null, lastReason: null };
  assert.equal(
    stopHold({}, gateProbe(events), stop, "preflight", (l) => void events.push(l)),
    0,
  );
  assert.deepEqual(events, ["passed", "action: merged"]);
});
void test("receipt holds without inputs clear the previous gate digest", () => {
  const gate = gateProbe([]);
  const cleared: unknown[] = [];
  gate.setInputs = (value) => void cleared.push(value);
  const stop = {
    rc: 3,
    action: null,
    recorded: "receipt",
    lastReason: "receipt",
    withoutInputs: true as const,
  };
  assert.equal(stopHold({}, gate, stop, "landing"), 3);
  assert.equal(gate.inputs, undefined);
  assert.deepEqual(cleared, [undefined]);
});

void test("a failed forge operation stays held when its retry detail cannot be recorded", () => {
  withTmp((dir) => {
    const { env, lines } = makeEnv(dir, { exec: makeRangeDiffExec(dir) });
    const pre = nodeCompositorPorts(env).landingInputs({
      repo: dir,
      ledger: join(dir, "ledger.jsonl"),
      ref: "item-1",
      risk: "low",
      base: SHA_A,
      head: SHA_B,
    });
    assert.ok(typeof pre !== "number");
    Object.assign(pre.gate, { repo: "repo" });
    const action =
      "hold landing; forge failed; retry with orch.py land-check --adapter /abs/päth/adapter";
    assert.equal(pre.gate.hold("receipt-or-forge", action), 3);
    assert.deepEqual(lines.slice(-2), [
      "note: gate telemetry could not be recorded; restore the local ledger and gate index",
      `action: ${action}`,
    ]);
  });
});

void test("GIT_NAMESPACE preserves the same gate identity and hold as Python", () => {
  withTmp((dir) => {
    mkdirSync(join(dir, ".git", "refs"), { recursive: true });
    mkdirSync(join(dir, ".git", "objects"));
    writeFileSync(join(dir, ".git", "HEAD"), "ref: refs/heads/main\n");
    const ledger = join(dir, "state", "ledger.jsonl");
    const args = [
      "--ref",
      "item-1",
      "--risk",
      "low",
      "--entry",
      "invalid",
      "--ledger",
      ledger,
      "--now",
      "2026-01-01T00:00:00+00:00",
    ];
    const env = { HOME: dir, GIT_NAMESPACE: "x" };
    const result = landCheckCmd(args, { cwd: dir, env });
    assert.equal(result.status, "handled");
    const state = () => ({
      files: readdirSync(join(dir, "state")).sort(),
      gates: readFileSync(ledger + ".gates.json", "utf8"),
      rows: readFileSync(ledger, "utf8")
        .trim()
        .split("\n")
        .map((line) => {
          const row = JSON.parse(line) as Record<string, unknown>;
          delete row.idempotency_key;
          return row;
        }),
    });
    const native = state();
    rmSync(join(dir, "state"), { recursive: true });
    const orch = join(
      import.meta.dirname,
      "../../../../skills/agent-orchestration/scripts/orch.py",
    );
    const py = spawnExec({
      file: "python3",
      args: [orch, "land-check", ...args],
      cwd: dir,
      env: { ...env, AO_ENGINE: "python" },
      timeoutMs: PROCESS_HANG_TIMEOUT_MS,
      input: new Uint8Array(),
    });
    assert.equal(py.kind, "exit");
    assert.equal(result.exitCode, py.status);
    assert.equal(result.stdout, Buffer.from(py.stdout).toString());
    assert.equal(result.stderr, Buffer.from(py.stderr).toString());
    assert.deepEqual(native, state());
  });
});

for (const indexed of [false, true]) {
  void test(`merged receipt on an upstream-only checkout stays handled (gate index: ${indexed})`, () => {
    withTmp((dir) => {
      const git = join(dir, ".git");
      mkdirSync(join(git, "refs"), { recursive: true });
      mkdirSync(join(git, "objects"));
      writeFileSync(join(git, "HEAD"), "ref: refs/heads/main\n");
      writeFileSync(
        join(git, "config"),
        '[remote "upstream"]\n url = https://github.com/o/r.git\n',
      );
      const target = "github.com/o/r#12";
      const ledger = join(dir, "ledger.jsonl");
      const receipt = join(dir, "receipt.json");
      const range = { target, base_ref: "main", head: SHA_A };
      const saved = {
        ...range,
        version: 1,
        decision: "land",
        queue: true,
        risk: "high",
        repo: "github.com/o/r",
        ref: target,
        base_tip: SHA_C,
        base: SHA_B,
        linked_issues: [],
      };
      const json = JSON.stringify(saved);
      writeFileSync(receipt, json);
      if (indexed)
        writeFileSync(
          ledger + ".gates.json",
          JSON.stringify({
            "land-check:other/PR-12": {
              gate: "land-check",
              ref: "other/PR-12",
              reason: "review",
              grants: {},
              followups: [],
            },
          }),
        );
      const pull = {
        headRefOid: SHA_A,
        baseRefName: "main",
        merged: true,
        state: "MERGED",
        mergeCommit: { oid: SHA_C },
      };
      const { env } = makeEnv(dir, {
        env: { HOME: dir, PATH: process.env.PATH },
        exec: (r) =>
          r.file === "gh"
            ? ok(JSON.stringify({ data: { repository: { pullRequest: pull } } }))
            : spawnExec(r),
      });
      const marker = githubMarkerPath(
        nodeStateFiles(dir),
        { ledger, adapter: "github" },
        pyJsonLoads(json) as PyObject,
        env,
      );
      writeFileSync(marker, JSON.stringify({ ...range, state: "pending", operation: "queue" }));
      const result = landCheckCmd(
        [
          "--ref",
          "PR-12",
          "--risk",
          "high",
          "--repo-dir",
          dir,
          "--target",
          target,
          "--adapter",
          "github",
          "--receipt",
          receipt,
          "--operation",
          "merge",
          "--ledger",
          ledger,
        ],
        env,
      );
      assert.deepEqual(JSON.parse(readFileSync(receipt, "utf8")), {
        ...saved,
        decision: "queued",
        merge_commit: SHA_C,
      });
      assert.equal(existsSync(marker), false);
      assert.equal(result.status, "handled", JSON.stringify(result));
      assert.equal(result.exitCode, 0);
      assert.ok(result.stdout.includes("action: merged at " + SHA_C));
      assert.equal(result.stdout.includes("note: gate telemetry could not be recorded"), false);
    });
  });
}

void test("one-call merge reports the preflight reason and retry together", () => {
  withTmp((dir) => {
    const git = join(dir, ".git");
    mkdirSync(join(git, "refs"), { recursive: true });
    mkdirSync(join(git, "objects"));
    writeFileSync(join(git, "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(git, "config"), '[remote "origin"]\n url = https://github.com/o/r.git\n');
    const result = landCheckCmd(
      [
        "--ref",
        "github.com/o/r#12",
        "--risk",
        "low",
        "--entry",
        "invalid",
        "--operation",
        "merge",
        "--adapter",
        "github",
        "--ledger",
        join(dir, "ledger.jsonl"),
      ],
      { cwd: dir, env: { HOME: dir, PATH: process.env.PATH } },
    );
    assert.equal(result.status, "handled");
    assert.equal(result.exitCode, 3);
    const prefix = "held: use --entry with --clear-followup; action: orch.py land-check --plan";
    assert.ok(result.stdout.startsWith(prefix), result.stdout);
    assert.equal(result.stdout.trimEnd().split("\n").length, 1);
  });
});

for (const [branch, tip, expected, dual = false] of [
  ["bad/name", "myrepo", "defer"],
  ["myrepo", "bad/name", "defer"],
  ["..", "myrepo", "defer"],
  ["myrepo", "myrepo", "handled"],
  ["myrepo", "myrepo", "handled", true],
  ["myrepo\n- Repo-name: myrepo", "myrepo", "handled"],
] as const) {
  const title = dual
    ? "dual policy target matches Python without discovery warnings"
    : `Repo-name branch ${JSON.stringify(branch)} and tip ${tip} => ${expected}`;
  void test(title, () => {
    withTmp((dir) => {
      const cwd = join(dir, "checkout");
      mkdirSync(cwd);
      const env = {
        HOME: dir,
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        AO_HOST_ID: "test",
        GIT_CONFIG_NOSYSTEM: "1",
      };
      const git = (...args: string[]) => {
        const r = runGit(
          spawnExec,
          ["-c", "user.name=Test", "-c", "user.email=test@example.org", ...args],
          { cwd, env },
        );
        assert.equal(r.code, 0);
        return r.text.trim();
      };
      git("init", "-b", "main");
      git("remote", "add", "origin", "https://github.com/org/myrepo.git");
      const commit = (name: string) => {
        writeFileSync(join(cwd, "AGENTS.md"), "## Orchestration\n- Repo-name: " + name + "\n");
        git("add", "AGENTS.md");
        git("commit", "--allow-empty", "-m", "policy");
        return git("rev-parse", "HEAD");
      };
      if (dual) {
        mkdirSync(join(cwd, ".agents"));
        writeFileSync(join(cwd, ".agents/orchestration.md"), "- Repo-name: myrepo\n");
        git("add", ".agents/orchestration.md");
      }
      const base = commit(tip);
      git("update-ref", "refs/remotes/origin/main", base);
      git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
      git("checkout", "-b", "feature");
      const head = commit(branch);
      const ledger = join(dir, "ledger.jsonl");
      const row =
        JSON.stringify({
          event: "review-round",
          repo: "myrepo",
          ref: "item-1",
          base,
          head,
          result: "clean",
          dirty: false,
          run_id: "review",
          evidence: ["diff-ok"],
          ts: "2026-12-25T10:00:00Z",
        }) + "\n";
      writeFileSync(ledger, row);
      const args = [
        "--ref",
        "item-1",
        "--risk",
        "low",
        "--repo-name",
        "myrepo",
        "--base",
        base,
        "--head",
        head,
        "--ledger",
        ledger,
      ];
      const result = landCheckCmd(args, { cwd, env });
      assert.equal(result.status, expected, JSON.stringify(result));
      if (result.status === "defer") {
        assert.equal(readFileSync(ledger, "utf8"), row);
        assert.equal(existsSync(ledger + ".gates.json"), false);
      } else {
        assert.equal(result.exitCode, 0, JSON.stringify(result));
        if (!dual) return;
        const orch = join(
          import.meta.dirname,
          "../../../../skills/agent-orchestration/scripts/orch.py",
        );
        writeFileSync(ledger, row);
        const py = spawnExec({
          file: "python3",
          args: [orch, "land-check", ...args],
          cwd,
          env: { ...env, AO_ENGINE: "python" },
          timeoutMs: PROCESS_HANG_TIMEOUT_MS,
          input: new Uint8Array(),
        });
        assert.equal(py.kind, "exit");
        assert.equal(py.status, 0, Buffer.from(py.stderr).toString());
        const stdout = Buffer.from(py.stdout).toString();
        assert.ok(!stdout.includes("warning: "), stdout);
        assert.equal(result.stdout, stdout);
      }
    });
  });
}
