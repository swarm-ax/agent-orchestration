import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  parseYaml,
  type Exec,
  type ExecOutcome,
  type ExecRequest,
  type YamlMap,
} from "../../core/entry.ts";
import { Defer } from "../review/report-text.ts";
import {
  landCheckCmd,
  missingTarget,
  nodeCompositorPorts,
  nodePolicyFacts,
  nodePreflightFacts,
  nodeReadJson,
  nodeTargetReader,
  type NodeLandingEnv,
} from "./entry-p9b.ts";
import { PyOSError, PyValueError } from "./forge/entry.ts";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const SHA_C = "c".repeat(40);
const EMPTY_ASSETS = parseYaml("") as YamlMap;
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

void test("nodeReadJson parses JSON, raises PyOSError/PyValueError, and defers Python divergences", () => {
  withTmp((dir) => {
    const read = nodeReadJson({ HOME: dir }, dir);
    const f1 = join(dir, "ok.json");
    writeFileSync(f1, '{"version":1,"decision":"land","ratio":1.5}\n');
    assert.deepEqual(read("~/ok.json"), { version: 1, decision: "land", ratio: 1.5 });
    assert.throws(() => read(join(dir, "missing.json")), PyOSError);

    const badJson = join(dir, "bad.json");
    writeFileSync(badJson, "{nope");
    assert.throws(() => read(badJson), PyValueError);

    const badUtf8 = join(dir, "utf8.json");
    writeFileSync(badUtf8, Buffer.from([0xff, 0xfe]));
    assert.throws(() => read(badUtf8), PyValueError);

    const bom = join(dir, "bom.json");
    writeFileSync(bom, "\ufeff{}");
    assert.throws(() => read(bom), PyValueError);

    const dup = join(dir, "dup.json");
    writeFileSync(dup, '{"a":1,"a":2}');
    assert.throws(() => read(dup), Defer);

    const flt = join(dir, "flt.json");
    writeFileSync(flt, '{"v":1.0}');
    assert.throws(() => read(flt), Defer);

    const nan = join(dir, "nan.json");
    writeFileSync(nan, '{"v":NaN}');
    assert.throws(() => read(nan), Defer);

    const big = join(dir, "big.json");
    writeFileSync(big, '{"v":9007199254740993}');
    assert.throws(() => read(big), Defer);

    assert.throws(() => read("~someone/file.json"), Defer);
  });
});

void test("missingTarget suggests --target when single remote matches, else git remote -v", () => {
  withTmp((dir) => {
    const exec: Exec = (req: ExecRequest) => {
      if (req.args.includes("remote") && !req.args.includes("get-url")) return ok("origin\n");
      if (req.args.includes("get-url")) return ok("git@github.com:org/repo.git\n");
      return fail(1);
    };
    const { env } = makeEnv(dir, { exec });
    const single = missingTarget(env, dir, {
      ref: "PR-42",
      risk: "low",
      operation: "merge",
      adapter: "github",
    });
    assert.ok(single.includes("github.com/org/repo#42"));

    const execMulti: Exec = (req: ExecRequest) => {
      if (req.args.includes("remote") && !req.args.includes("get-url"))
        return ok("origin\nupstream\n");
      if (req.args.at(-1) === "origin") return ok("git@github.com:org/a.git\n");
      if (req.args.at(-1) === "upstream") return ok("git@github.com:org/b.git\n");
      return fail(1);
    };
    const { env: env2 } = makeEnv(dir, { exec: execMulti });
    const multi = missingTarget(env2, dir, { ref: "PR-42", risk: "low" });
    assert.equal(multi, `git -C ${dir} remote -v`);
  });
});

void test("nodeTargetReader and nodePreflightFacts/nodePolicyFacts construct real ports cleanly", () => {
  withTmp((dir) => {
    const exec: Exec = (req) => {
      if (req.args.includes("remote")) return ok("");
      if (req.args.includes("--is-inside-work-tree")) return ok("true\n");
      return fail(1);
    };
    const { env, lines } = makeEnv(dir, { exec });
    const reader = nodeTargetReader(env, dir, EMPTY_ASSETS, (l) => void lines.push(l));
    assert.equal(typeof reader.gather, "function");
    assert.equal(typeof reader.admit, "function");

    const pre = nodePreflightFacts(env, {
      repoDir: dir,
      assets: EMPTY_ASSETS,
      emit: (l) => void lines.push(l),
      ledgerPath: join(dir, "ledger.jsonl"),
    });
    assert.equal(typeof pre.prepare, "function");
    assert.equal(typeof pre.reconcileMergedReceipt, "function");
    assert.equal(typeof pre.identityPolicy, "function");

    const pol = nodePolicyFacts(env, {
      a: { ref: "item-1", risk: "low", now: "2026-12-25T10:00:00Z" },
      repoDir: dir,
      assets: EMPTY_ASSETS,
      rawAssets: EMPTY_ASSETS,
      targetPolicy: {},
      ledgerPath: join(dir, "ledger.jsonl"),
    });
    assert.equal(pol.isWorkTree(), true);
    assert.equal(pol.now().toISOString(), "2026-12-25T10:00:00.000Z");
    assert.equal(pol.router.admissionHold("demo"), null);
  });
});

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

void test("Check #62 / #65: --plan and repo_transfers defer silently with 0 dirs, 0 locks, 0 writes", () => {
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
    assert.equal(planRes.status, "defer");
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
