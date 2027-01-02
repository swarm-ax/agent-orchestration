// R1 F1/F2 CLI writeGuard + gate-ordering tests for review-round --land (O18-3, Part of #618).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import { initHermeticGit } from "../../../tooling/git-hermetic.fixture.ts";
import { checkMergeDeferrals } from "./merge-land-guard-fixture.test.ts";
import { runReviewRoundCommand } from "./review-round-cli.ts";

const ROOT = realpathSync(new URL("../../../../", import.meta.url).pathname);
const NATIVE = fileURLToPath(new URL("../../native.ts", import.meta.url));
const ORCH = join(ROOT, "skills/agent-orchestration/scripts/orch.py");
const TEMP = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "ao-round-land-guard-")));
after(() => rmSync(TEMP, { recursive: true, force: true }));

const BASE_ENV: Record<string, string> = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  GIT_CONFIG_NOSYSTEM: "1",
  LC_ALL: "C.UTF-8",
};
const COMMIT_ENV: Record<string, string> = {
  ...BASE_ENV,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "T",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "T",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
};

function makeFixture(name: string, extraPrefs = "") {
  const dir = join(TEMP, name);
  const [repo, home] = [join(dir, "repo"), join(dir, "home")];
  const cfg = join(home, ".config/agent-orchestration");
  mkdirSync(repo, { recursive: true });
  mkdirSync(cfg, { recursive: true });
  const git = (...args: string[]) => {
    const res = spawnSync("git", args, { cwd: repo, env: COMMIT_ENV, encoding: "utf8" });
    assert.equal(res.status, 0, res.stderr);
    return res.stdout.trim();
  };
  initHermeticGit(repo, { args: ["-b", "main"], env: COMMIT_ENV });
  git("remote", "add", "origin", "https://github.com/org/demo.git");
  writeFileSync(
    join(repo, "AGENTS.md"),
    "## Orchestration\n- Repo-name: demo\n- Land: squash merge\n",
  );
  writeFileSync(join(repo, "app.ts"), "export const v = 1;\n");
  git("add", ".");
  git("commit", "-m", "base");
  const base = git("rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/main", base);
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  writeFileSync(join(repo, "app.ts"), "export const v = 2;\n");
  git("add", ".");
  git("commit", "-m", "feature");
  const head = git("rev-parse", "HEAD");

  const ref = "github.com/org/demo#42";
  const [assets, catalog] = [join(cfg, "assets.yaml"), join(cfg, "catalog.yaml")];
  const [tsLedger, pyLedger] = [join(cfg, "ts.jsonl"), join(cfg, "py.jsonl")];
  writeFileSync(
    assets,
    "providers:\n  - id: pool-a\n    models: [engine-a]\n  - id: pool-b\n    models: [engine-b]\n" +
      "preferences:\n  runtime:\n    engine: ts\n    native: true\n  review:\n    max_rounds: 3\n" +
      extraPrefs,
  );
  writeFileSync(
    catalog,
    "models:\n  - id: engine-a\n    family: fam-a\n    tier: high\n  - id: engine-b\n    family: fam-b\n    tier: high\n",
  );
  writeFileSync(tsLedger, "");
  writeFileSync(pyLedger, "");

  const forgeFile = join(dir, "forge.json");
  const adapter = join(dir, "adapter.sh");
  writeFileSync(
    forgeFile,
    JSON.stringify({
      repo: "github.com/org/demo",
      target: ref,
      base,
      base_ref: "main",
      head,
      draft: false,
      merge_queue: true,
      checks: [{ name: "Validate", status: "passed", required: true }],
    }),
  );
  writeFileSync(
    adapter,
    '#!/bin/sh\nset -eu\nREQ="$(cat)"\ncase "$REQ" in\n' +
      `  *'"operation": "read"'*|*'"operation":"read"'*) cat ${JSON.stringify(forgeFile)} ;;\n` +
      '  *\'"operation": "status"\'*|*\'"operation":"status"\'*) printf \'{"status":"not admitted"}\\n\' ;;\n' +
      '  *\'"operation": "queue"\'*|*\'"operation":"queue"\'*) printf \'{"status":"queued"}\\n\' ;;\n' +
      `  *'"operation": "merge"'*|*'"operation":"merge"'*) printf '{"status":"merged","sha":"%s"}\\n' ${JSON.stringify(head)} ;;\n` +
      "  *) exit 2 ;;\nesac\n",
  );
  chmodSync(adapter, 0o755);

  const env: Record<string, string> = {
    ...BASE_ENV,
    HOME: home,
    XDG_STATE_HOME: join(home, "state"),
    AGENT_ORCHESTRATION_ASSETS: assets,
    AO_HOST_ID: "host-guard",
    AO_LEDGER_INDEX: "0",
    AO_NO_DAEMON: "1",
    AO_ENGINE: "ts",
    AO_PYTHON_CLI: ORCH,
    PYTHONDONTWRITEBYTECODE: "1",
  };
  const cleanArgs = (runId: string, ledger: string, extra: readonly string[] = []) => [
    "review-round",
    "--repo-dir",
    repo,
    "--ref",
    ref,
    "--run-id",
    runId,
    "--result",
    "clean",
    "--evidence",
    "unit:ok",
    "--base",
    base,
    "--head",
    head,
    "--reviewer",
    "pool-b:engine-b@high",
    "--implementer",
    "engine-a",
    "--land",
    "--risk",
    "high",
    "--adapter",
    adapter,
    "--target",
    ref,
    "--assets",
    assets,
    "--catalog",
    catalog,
    "--ledger",
    ledger,
    ...extra,
  ];
  return { dir, repo, ref, base, head, assets, catalog, tsLedger, pyLedger, env, cleanArgs };
}

const runNative = (cwd: string, argv: readonly string[], env: Readonly<Record<string, string>>) =>
  spawnSync(process.execPath, [NATIVE, ...argv], { cwd, env, encoding: "utf8" });

const readRows = (path: string): Record<string, unknown>[] =>
  !existsSync(path)
    ? []
    : readFileSync(path, "utf8")
        .split("\n")
        .filter((l) => l.trim() !== "")
        .map((l) => JSON.parse(l) as Record<string, unknown>);

void test("F1 pre-write defer: prior dirty round and chain_plan: advisory defer cleanly with 0 writes", () => {
  // 1) Prior dirty round + clean round 2 --land
  const fxDirty = makeFixture("prior-dirty");
  const priorRow = {
    event: "review-round",
    repo: "demo",
    ref: fxDirty.ref,
    ref_identity: {
      version: 1,
      kind: "pr",
      authority: "github.com",
      repo_path: "org/demo",
      item_id: "42",
      proof: { fetch: "github.com/org/demo" },
    },
    run_id: "r-prior-dirty",
    role: "reviewer",
    result: "clean",
    base: fxDirty.base,
    head: fxDirty.head,
    dirty: true,
    ts: "2026-12-29T10:00:00+00:00",
  };
  const seed = `${JSON.stringify(priorRow)}\n`;
  writeFileSync(fxDirty.tsLedger, seed);
  // With AO_ALLOW_PYTHON=0, it must defer BEFORE writing (ledger unchanged, no writeGuard error).
  const noPy = runNative(fxDirty.repo, fxDirty.cleanArgs("r2", fxDirty.tsLedger), {
    ...fxDirty.env,
    AO_ALLOW_PYTHON: "0",
  });
  assert.equal(noPy.status, 1, `STDOUT:\n${noPy.stdout}\nSTDERR:\n${noPy.stderr}`);
  assert.equal(noPy.stderr.includes("engine failed after writing"), false, noPy.stderr);
  assert.equal(readFileSync(fxDirty.tsLedger, "utf8"), seed);
  // With Python fallback enabled, it falls back cleanly and queues!
  const withPy = runNative(fxDirty.repo, fxDirty.cleanArgs("r2", fxDirty.tsLedger), fxDirty.env);
  assert.equal(withPy.status, 0, `${withPy.stdout}\n${withPy.stderr}`);
  assert.equal(withPy.stdout.trim().split("\n").at(-1), "queued");

  // 1b) R2-1: Prior dirty round + non-blocking findings (--result findings --finding-class follow-up=1 --land)
  const fxNb = makeFixture("prior-dirty-nonblocking");
  const nbSeed = `${JSON.stringify({ ...priorRow, base: fxNb.base, head: fxNb.head })}\n`;
  writeFileSync(fxNb.tsLedger, nbSeed);
  const nbArgs = fxNb
    .cleanArgs("r2-nb", fxNb.tsLedger, ["--finding-class", "follow-up=1"])
    .map((arg) => (arg === "clean" ? "findings" : arg));
  const nbNoPy = runNative(fxNb.repo, nbArgs, { ...fxNb.env, AO_ALLOW_PYTHON: "0" });
  assert.equal(nbNoPy.status, 1, `STDOUT:\n${nbNoPy.stdout}\nSTDERR:\n${nbNoPy.stderr}`);
  assert.equal(nbNoPy.stderr.includes("engine failed after writing"), false, nbNoPy.stderr);
  assert.equal(readFileSync(fxNb.tsLedger, "utf8"), nbSeed);
  const nbWithPy = runNative(fxNb.repo, nbArgs, fxNb.env);
  assert.equal(nbWithPy.status, 0, `${nbWithPy.stdout}\n${nbWithPy.stderr}`);
  assert.equal(nbWithPy.stdout.trim().split("\n").at(-1), "queued");

  // 2) review.chain_plan: advisory
  const fxChain = makeFixture("chain-plan", "    chain_plan: advisory\n");
  const chainNoPy = runNative(fxChain.repo, fxChain.cleanArgs("r-chain", fxChain.tsLedger), {
    ...fxChain.env,
    AO_ALLOW_PYTHON: "0",
  });
  assert.equal(chainNoPy.status, 1, chainNoPy.stderr);
  assert.equal(chainNoPy.stderr.includes("engine failed after writing"), false, chainNoPy.stderr);
  assert.equal(readFileSync(fxChain.tsLedger, "utf8"), "");
  const chainPy = runNative(
    fxChain.repo,
    fxChain.cleanArgs("r-chain", fxChain.tsLedger),
    fxChain.env,
  );
  assert.equal(chainPy.status, 0, `${chainPy.stdout}\n${chainPy.stderr}`);
  assert.equal(chainPy.stdout.trim().split("\n").at(-1), "queued");
});

void test("review-round --land queues natively with AO_DAEMON_STATE_STORE configured", () => {
  const fxStore = makeFixture("state-store");
  const storeNoPy = runNative(fxStore.repo, fxStore.cleanArgs("r-store", fxStore.tsLedger), {
    ...fxStore.env,
    AO_DAEMON_STATE_STORE: join(fxStore.dir, "state.db"),
    AO_ALLOW_PYTHON: "0",
  });
  assert.equal(storeNoPy.status, 0, `${storeNoPy.stdout}\n${storeNoPy.stderr}`);
  assert.equal(storeNoPy.stdout.trim().split("\n").at(-1), "queued");
  assert.ok(readRows(fxStore.tsLedger).some((row) => row.run_id === "r-store"));
});

void test("F1 pre-write defer: --available @unreadable and non-ASCII exit cleanly with 0 rows written", () => {
  const fx = makeFixture("avail-unreadable");
  const missing = join(fx.dir, "does-not-exist.txt");
  const res = runNative(
    fx.repo,
    fx.cleanArgs("r-unreadable", fx.tsLedger, ["--available", `@${missing}`]),
    fx.env,
  );
  assert.equal(res.status, 1, `${res.stdout}\n${res.stderr}`);
  assert.equal(res.stderr.includes("engine failed after writing"), false, res.stderr);
  assert.equal(readFileSync(fx.tsLedger, "utf8"), "");

  const nonAscii = runNative(
    fx.repo,
    fx.cleanArgs("r-nonascii", fx.tsLedger, ["--available", "pool-a:eng\u00e9"]),
    { ...fx.env, AO_ALLOW_PYTHON: "0" },
  );
  assert.equal(nonAscii.status, 1, nonAscii.stderr);
  assert.equal(nonAscii.stderr.includes("engine failed after writing"), false, nonAscii.stderr);
  assert.equal(readFileSync(fx.tsLedger, "utf8"), "");
});

void test("F2 gate row order: TS review-round --land writes gate rows in the exact same order as Python", () => {
  const fx = makeFixture("gate-order");
  // Seed an open review-round gate hold via a findings round in a scratch ledger and copy its
  // gate index to both ledgers so round 1 resolves the open review-round gate before land-check.
  const seedLedger = join(fx.dir, "seed.jsonl");
  writeFileSync(seedLedger, "");
  assert.equal(
    runNative(
      fx.repo,
      [
        "review-round",
        "--repo-dir",
        fx.repo,
        "--ref",
        fx.ref,
        "--run-id",
        "r-open-gate",
        "--result",
        "findings",
        "--finding-class",
        "security=1",
        "--evidence",
        "unit:ok",
        "--base",
        fx.base,
        "--head",
        fx.head,
        "--reviewer",
        "pool-b:engine-b@high",
        "--implementer",
        "engine-a",
        "--assets",
        fx.assets,
        "--catalog",
        fx.catalog,
        "--ledger",
        seedLedger,
      ],
      { ...fx.env, AO_ALLOW_PYTHON: "0" },
    ).status,
    0,
  );
  const openGates = readFileSync(`${seedLedger}.gates.json`, "utf8");
  writeFileSync(`${fx.tsLedger}.gates.json`, openGates);
  writeFileSync(`${fx.pyLedger}.gates.json`, openGates);
  // Make checks pending so land-check also writes a gate row.
  writeFileSync(
    join(fx.dir, "forge.json"),
    JSON.stringify({
      repo: "github.com/org/demo",
      target: fx.ref,
      base: fx.base,
      base_ref: "main",
      head: fx.head,
      draft: false,
      merge_queue: true,
      checks: [{ name: "Validate", status: "pending", required: true }],
    }),
  );

  const tsRun = runNative(fx.repo, fx.cleanArgs("r-order", fx.tsLedger), {
    ...fx.env,
    AO_ALLOW_PYTHON: "0",
  });
  assert.equal(tsRun.status, 3, `${tsRun.stdout}\n${tsRun.stderr}`);

  const pyRun = spawnSync("python3", ["-B", ORCH, ...fx.cleanArgs("r-order", fx.pyLedger)], {
    cwd: fx.repo,
    env: { ...fx.env, AO_ENGINE: "python" },
    encoding: "utf8",
  });
  assert.equal(pyRun.status, 3, `${pyRun.stdout}\n${pyRun.stderr}`);

  const gateSeq = (path: string) =>
    readRows(path)
      .filter((r) => r.event === "gate")
      .map((r) => [r.gate, r.reason ?? null]);
  const [tsGates, pyGates] = [gateSeq(fx.tsLedger), gateSeq(fx.pyLedger)];
  assert.ok(tsGates.length >= 2, JSON.stringify(tsGates));
  assert.deepEqual(tsGates, pyGates);
});

void test("--merge-from with --land matches Python on first attempt and retry", () => {
  const fx = makeFixture("merge-from-land");
  const git = (...args: string[]) => {
    const res = spawnSync("git", args, { cwd: fx.repo, env: COMMIT_ENV, encoding: "utf8" });
    assert.equal(res.status, 0, res.stderr);
    return res.stdout.trim();
  };
  const [b0, h0] = [fx.base, fx.head];
  git("checkout", "-b", "feat", h0);
  git("checkout", "main");
  git("reset", "--hard", b0);
  writeFileSync(join(fx.repo, "other.ts"), "export const other = 1;\n");
  git("add", ".");
  git("commit", "-m", "main-advance");
  const b1 = git("rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/main", b1);
  git("checkout", "feat");
  git("merge", "--no-ff", "-m", "merge main", "main");
  const h1 = git("rev-parse", "HEAD");
  writeFileSync(
    join(fx.dir, "forge.json"),
    JSON.stringify({
      repo: "github.com/org/demo",
      target: fx.ref,
      base: b1,
      base_ref: "main",
      head: h1,
      draft: false,
      merge_queue: true,
      checks: [{ name: "Validate", status: "passed", required: true }],
    }),
  );
  const prId = {
    version: 1,
    kind: "pr",
    authority: "github.com",
    repo_path: "org/demo",
    item_id: "42",
    proof: { fetch: "github.com/org/demo" },
  };
  const impl = (base: string, head: string) => ({
    event: "implementation",
    repo: "demo",
    ref: fx.ref,
    ref_identity: prId,
    role: "implementer",
    provider: "pool-a",
    model: "engine-a",
    effort: "high",
    family: "fam-a",
    base,
    head,
    ts: "2026-12-29T09:00:00+00:00",
  });
  writeFileSync(fx.tsLedger, `${JSON.stringify(impl(b0, h0))}\n${JSON.stringify(impl(b1, h1))}\n`);

  const r1Args = [
    "review-round",
    "--repo-dir",
    fx.repo,
    "--ref",
    fx.ref,
    "--run-id",
    "r1",
    "--result",
    "clean",
    "--evidence",
    "unit:ok",
    "--base",
    b0,
    "--head",
    h0,
    "--reviewer",
    "pool-b:engine-b@high",
    "--implementer",
    "engine-a",
    "--assets",
    fx.assets,
    "--catalog",
    fx.catalog,
    "--ledger",
    fx.tsLedger,
  ];
  const r1 = native(r1Args);
  assert.equal(r1.status, 0, `${r1.stdout}\n${r1.stderr}`);
  const seed = readFileSync(fx.tsLedger, "utf8");

  const r2Args = fx
    .cleanArgs("r2-merge", fx.tsLedger, ["--merge-from", `${b0}..${h0}`])
    .map((arg) => (arg === b0 ? b1 : arg === h0 ? h1 : arg));

  // Invalid --land args (missing --adapter) must still be rejected natively without deferring.
  const noAdapterIdx = r2Args.indexOf("--adapter");
  const missingAdapterArgs = [...r2Args.slice(0, noAdapterIdx), ...r2Args.slice(noAdapterIdx + 2)];
  const badLand = native(missingAdapterArgs);
  assert.equal(badLand.status, 3, `${badLand.stdout}\n${badLand.stderr}`);
  assert.ok(badLand.stdout.includes("held:adapter-required"), badLand.stdout);
  assert.equal(readFileSync(fx.tsLedger, "utf8"), seed);

  const calls = join(fx.dir, "calls");
  const adapter = join(fx.dir, "adapter.sh");
  writeFileSync(
    adapter,
    readFileSync(adapter, "utf8").replace('case "$REQ"', `echo "$REQ" >> "${calls}"\ncase "$REQ"`),
  );
  function native(args: string[]) {
    const answer = runReviewRoundCommand(args.slice(1), { cwd: fx.repo, env: fx.env });
    assert.equal(answer.status, "handled", JSON.stringify(answer));
    return { ...answer, status: answer.exitCode };
  }
  const cfg = join(fx.dir, "home", ".config/agent-orchestration");
  const receipts = () =>
    readdirSync(cfg)
      .filter((f) => f.startsWith("land-attempt.") || f.includes(".landing-"))
      .sort();
  const lateFile = join(fx.dir, "late.jsonl");
  const script = readFileSync(adapter, "utf8");
  const prior = readRows(fx.tsLedger).at(-1);
  function trace(python: boolean, block = false) {
    rmSync(fx.tsLedger + ".gates.json", { force: true });
    if (block) {
      const late = {
        ...prior,
        base: b1,
        head: h1,
        run_id: "late",
        result: "findings",
        finding_classes: { security: 1 },
      };
      writeFileSync(lateFile, JSON.stringify(late) + "\n");
      writeFileSync(
        adapter,
        script.replace(
          'case "$REQ"',
          `if [ -f "${lateFile}" ]; then cat "${lateFile}" >> "${fx.tsLedger}"; rm "${lateFile}"; fi\ncase "$REQ"`,
        ),
      );
    }
    for (const f of receipts()) rmSync(join(cfg, f));
    writeFileSync(fx.tsLedger, seed);
    return [1, 2].map(() => {
      writeFileSync(calls, "");
      const { status, stdout, stderr } = python
        ? spawnSync("python3", [ORCH, ...r2Args], {
            cwd: fx.repo,
            env: { ...fx.env, AO_ENGINE: "python" },
            encoding: "utf8",
          })
        : native(r2Args);
      return {
        status,
        stdout,
        stderr,
        receipts: receipts().map((f) => JSON.parse(readFileSync(join(cfg, f), "utf8")) as unknown),
        rows: readRows(fx.tsLedger).map(({ ts: _ts, idempotency_key: _key, ...r }) => r),
        calls: readFileSync(calls, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as unknown),
      };
    });
  }
  // Unsupported admission must leave the prior round and adapter untouched.
  for (const flags of [["--dirty"], []]) {
    if (!flags.length) writeFileSync(join(fx.repo, ".git/shallow"), h0 + "\n");
    const result = runReviewRoundCommand([...r2Args.slice(1), ...flags], {
      cwd: fx.repo,
      env: fx.env,
    });
    assert.equal(result.status, "defer", JSON.stringify(result));
    assert.equal(readFileSync(fx.tsLedger, "utf8"), seed);
    assert.equal(existsSync(calls), false);
    assert.deepEqual(receipts(), []);
  }
  rmSync(join(fx.repo, ".git/shallow"));
  const actual = trace(false);
  const expected = trace(true);
  assert.deepEqual(actual, expected);
  for (const result of actual) {
    assert.equal(result.status, 0);
    assert.equal(result.rows.filter((r) => r.event === "merge-review-chain").length, 1);
    assert.equal(result.stdout.trim().split("\n").at(-1), "queued");
  }
  rmSync(calls, { force: true });
  checkMergeDeferrals(fx, git, r2Args, seed);
  const held = trace(false, true);
  assert.deepEqual(held, trace(true, true));
  for (const result of held) {
    assert.equal(result.status, 3);
    assert.ok(result.stdout.includes("held:review-findings"));
    assert.deepEqual(result.receipts, []);
  }
});
