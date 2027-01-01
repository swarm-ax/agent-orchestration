// End-to-end & differential tests for review-round --land (O18-3, Part of #618).
// Verifies autonomous AO_ALLOW_PYTHON=0 execution (0 Python calls) and parity with AO_ENGINE=python.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../../tooling/process-timeout.fixture.ts";
import { testCliEntry } from "../../../tooling/test-cli-entry.ts";
import { runReviewRoundCommand } from "./review-round-cli.ts";

const ROOT = realpathSync(new URL("../../../../", import.meta.url).pathname);
const ORCH = join(ROOT, "skills/agent-orchestration/scripts/orch.py");
const TEMP = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "ao-round-land-")));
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

interface Fixture {
  readonly dir: string;
  readonly repo: string;
  readonly ref: string;
  readonly base: string;
  readonly head: string;
  readonly assets: string;
  readonly catalog: string;
  readonly tsLedger: string;
  readonly pyLedger: string;
  readonly adapter: string;
  readonly opsFile: string;
  readonly pyStubLog: string;
  readonly tsEnv: Record<string, string>;
  readonly pyEnv: Record<string, string>;
  readonly setForge: (data: Record<string, unknown>) => void;
}

function makeFixture(name: string, policy = ""): Fixture {
  const dir = join(TEMP, name);
  const [repo, home, stubBin] = [join(dir, "repo"), join(dir, "home"), join(dir, "stub-bin")];
  const cfg = join(home, ".config/agent-orchestration");
  mkdirSync(repo, { recursive: true });
  mkdirSync(cfg, { recursive: true });
  mkdirSync(stubBin, { recursive: true });

  const git = (...args: string[]) => {
    const res = spawnSync("git", args, { cwd: repo, env: COMMIT_ENV, encoding: "utf8" });
    assert.equal(res.status, 0, res.stderr);
    return res.stdout.trim();
  };
  git("init", "-b", "main");
  git("remote", "add", "origin", "https://github.com/org/demo.git");
  writeFileSync(
    join(repo, "AGENTS.md"),
    "## Orchestration\n- Repo-name: demo\n- Land: squash merge\n" + policy,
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
  const assets = join(cfg, "assets.yaml");
  const catalog = join(cfg, "catalog.yaml");
  const tsLedger = join(cfg, "ts-ledger.jsonl");
  const pyLedger = join(cfg, "py-ledger.jsonl");
  writeFileSync(
    assets,
    "providers:\n" +
      "  - id: pool-a\n" +
      "    models: [engine-a, engine-a2]\n" +
      "  - id: pool-b\n" +
      "    models: [engine-b]\n" +
      "preferences:\n" +
      "  review:\n" +
      "    max_rounds: 3\n",
  );
  writeFileSync(
    catalog,
    "models:\n" +
      "  - id: engine-a\n" +
      "    aliases: [first-engine]\n" +
      "    family: fam-a\n" +
      "    tier: high\n" +
      "  - id: engine-a2\n" +
      "    family: fam-a\n" +
      "    tier: high\n" +
      "  - id: engine-b\n" +
      "    family: fam-b\n" +
      "    tier: high\n",
  );
  writeFileSync(tsLedger, "");
  writeFileSync(pyLedger, "");

  // Poisoned python3/python shims prove AO_ALLOW_PYTHON=0 makes zero Python calls.
  const pyStubLog = join(dir, "python-called.log");
  const pyStub = `#!/bin/sh\necho "$0 $*" >> ${JSON.stringify(pyStubLog)}\nexit 99\n`;
  for (const bin of ["python3", "python"]) {
    const p = join(stubBin, bin);
    writeFileSync(p, pyStub);
    chmodSync(p, 0o755);
  }

  // POSIX shell landing adapter (0 Python dependency) reads forge.json and logs operations.
  const forgeFile = join(dir, "forge.json");
  const opsFile = join(dir, "ops.log");
  const adapter = join(dir, "landing-adapter.sh");
  writeFileSync(
    adapter,
    "#!/bin/sh\n" +
      "set -eu\n" +
      'REQ="$(cat)"\n' +
      `printf '%s\\n' "$REQ" >> ${JSON.stringify(opsFile)}\n` +
      'case "$REQ" in\n' +
      '  *\'"operation": "read"\'*|*\'"operation":"read"\'*)\n' +
      `    cat ${JSON.stringify(forgeFile)}\n` +
      "    ;;\n" +
      '  *\'"operation": "status"\'*|*\'"operation":"status"\'*)\n' +
      '    printf \'{"status":"not admitted"}\\n\'\n' +
      "    ;;\n" +
      '  *\'"operation": "queue"\'*|*\'"operation":"queue"\'*)\n' +
      '    printf \'{"status":"queued"}\\n\'\n' +
      "    ;;\n" +
      '  *\'"operation": "merge"\'*|*\'"operation":"merge"\'*)\n' +
      `    printf '{"status":"merged","sha":"%s"}\\n' ${JSON.stringify(head)}\n` +
      "    ;;\n" +
      "  *)\n" +
      "    exit 2\n" +
      "    ;;\n" +
      "esac\n",
  );
  chmodSync(adapter, 0o755);

  const setForge = (data: Record<string, unknown>) => {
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
        ...data,
      }),
    );
  };
  setForge({});

  const commonEnv: Record<string, string> = {
    ...BASE_ENV,
    HOME: home,
    XDG_STATE_HOME: join(home, "state"),
    AGENT_ORCHESTRATION_ASSETS: assets,
    AO_HOST_ID: "host-land",
    AO_LEDGER_INDEX: "0",
    AO_NO_DAEMON: "1",
    PYTHONDONTWRITEBYTECODE: "1",
  };
  return {
    dir,
    repo,
    ref,
    base,
    head,
    assets,
    catalog,
    tsLedger,
    pyLedger,
    adapter,
    opsFile,
    pyStubLog,
    tsEnv: {
      ...commonEnv,
      AO_ALLOW_PYTHON: "0",
      PATH: `${stubBin}:${BASE_ENV.PATH}`,
    },
    pyEnv: { ...commonEnv, AO_ENGINE: "python" },
    setForge,
  };
}

function runBoth(fx: Fixture, argv: readonly string[]) {
  const shared = ["--repo-dir", fx.repo, "--assets", fx.assets, "--catalog", fx.catalog, ...argv];
  const opsBeforeTs = existsSync(fx.opsFile) ? readFileSync(fx.opsFile, "utf8") : "";
  const ts = runReviewRoundCommand([...shared, "--ledger", fx.tsLedger], {
    cwd: fx.repo,
    env: fx.tsEnv,
    home: fx.tsEnv.HOME,
  });
  assert.equal(existsSync(fx.pyStubLog), false, "TS run must never invoke Python");
  assert.equal(ts.status, "handled", JSON.stringify(ts));
  const opsAfterTs = existsSync(fx.opsFile) ? readFileSync(fx.opsFile, "utf8") : "";
  const tsOps = opsAfterTs.slice(opsBeforeTs.length).trim().split("\n").filter(Boolean);

  const pyRes = spawnSync(
    "python3",
    ["-B", ORCH, "review-round", ...shared, "--ledger", fx.pyLedger],
    { cwd: fx.repo, env: fx.pyEnv, encoding: "utf8" },
  );
  const norm = (s: string) => s.replaceAll(fx.tsLedger, "<L>").replaceAll(fx.pyLedger, "<L>");
  assert.equal(ts.exitCode, pyRes.status ?? 1, `TS:\n${ts.stdout}\nPY:\n${pyRes.stdout}`);
  assert.equal(norm(ts.stdout), norm(pyRes.stdout));
  return { rc: ts.exitCode, stdout: ts.stdout, tsOps };
}

void test("differential: --land with --self/--cap exits 1 and without --adapter exits 3 with 0 writes", () => {
  const fx = makeFixture("arg-validation");
  for (const flag of ["--self", "--cap"]) {
    const res = runBoth(fx, ["--ref", fx.ref, flag, "--land", "--adapter", fx.adapter]);
    assert.equal(res.rc, 1);
    assert.ok(res.stdout.includes("--land requires an independent review round"), res.stdout);
  }
  const missing = runBoth(fx, [
    "--ref",
    fx.ref,
    "--run-id",
    "r-no-adapter",
    "--result",
    "clean",
    "--evidence",
    "ci:green",
    "--base",
    fx.base,
    "--head",
    fx.head,
    "--land",
  ]);
  assert.equal(missing.rc, 3);
  assert.ok(missing.stdout.startsWith("held:adapter-required:"), missing.stdout);
  assert.equal(readFileSync(fx.tsLedger, "utf8"), "");
});

void test("differential: findings and dirty working tree record round then exit 3 held without calling adapter", () => {
  const fx = makeFixture("non-landable");
  const findings = runBoth(fx, [
    "--ref",
    fx.ref,
    "--run-id",
    "r-findings",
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
    "--land",
    "--risk",
    "high",
    "--adapter",
    fx.adapter,
    "--target",
    fx.ref,
  ]);
  assert.equal(findings.rc, 3);
  assert.equal(
    findings.stdout.trim().split("\n").at(-1)?.startsWith("held:"),
    true,
    findings.stdout,
  );
  assert.deepEqual(findings.tsOps, []);
  assert.ok(readFileSync(fx.tsLedger, "utf8").includes('"r-findings"'));

  // Dirty tracked working tree without --dirty records dirty: true and holds without calling adapter.
  writeFileSync(join(fx.repo, "app.ts"), "export const v = 999;\n");
  const dirty = runBoth(fx, [
    "--ref",
    fx.ref,
    "--run-id",
    "r-dirty",
    "--result",
    "clean",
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
    "--land",
    "--risk",
    "high",
    "--adapter",
    fx.adapter,
    "--target",
    fx.ref,
  ]);
  assert.equal(dirty.rc, 3);
  assert.equal(
    dirty.stdout.trim().split("\n").at(-1)?.startsWith("held:dirty-range:"),
    true,
    dirty.stdout,
  );
  assert.deepEqual(dirty.tsOps, []);
  assert.ok(readFileSync(fx.tsLedger, "utf8").includes('"r-dirty"'));
});

function cleanRound(fx: Fixture, run: string, reviewer = "pool-b:engine-b@high") {
  return `--ref ${fx.ref} --run-id ${run} --result clean --evidence unit:ok --base ${fx.base} --head ${fx.head} --reviewer ${reviewer} --implementer engine-a`.split(
    " ",
  );
}

function seedSelection(fx: Fixture, model: string) {
  const common = ["--ref", fx.ref, "--ledger", fx.tsLedger, "--catalog", fx.catalog];
  const author = "pool-a:engine-a@high";
  const scope = [
    "scope",
    "--repo",
    fx.repo,
    "--base",
    fx.base,
    "--author",
    author,
    "--author-role",
    "orchestrator",
  ];
  const select =
    `log --event select --role implementer --run-id impl --complexity standard --risk high --provider pool-a --model ${model} --effort high`.split(
      " ",
    );
  select.push("--repo-dir", fx.repo);
  for (const command of [scope, select]) {
    const result = spawnSync("python3", [ORCH, ...command, ...common], {
      cwd: fx.repo,
      env: fx.pyEnv,
      encoding: "utf8",
      timeout: PROCESS_HANG_TIMEOUT_MS,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stdout + result.stderr);
  }
  const rows = readFileSync(fx.tsLedger, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  const row = rows.find((r) => r.event === "select" && r.run_id === "impl");
  assert.ok(row);
  if (model === "Engine-A") row.effective = "pool-a:Engine-A@high";
  else assert.equal(row.model, model);
  return rows.map((r) => JSON.stringify(r) + "\n").join("");
}

for (const model of ["engine-a", "vendor/engine-a", "engine.a", "first-engine", "Engine-A"]) {
  void test(`same-family landing inherits high risk from the engine's previous review of ${model}`, () => {
    const fx = makeFixture(
      "inherit-" + model.replace("/", "-"),
      '- Review-options: {"cross_family_high_risk": true}\n',
    );
    const initial = seedSelection(fx, model);
    const args = [
      "review-round",
      "--repo-dir",
      fx.repo,
      "--ledger",
      fx.tsLedger,
      "--catalog",
      fx.catalog,
      ...cleanRound(fx, "rev", "pool-a:engine-a2@high"),
    ];
    const replay = (bin: string, prefix: string[], env: Record<string, string>) => {
      writeFileSync(fx.tsLedger, initial);
      writeFileSync(fx.opsFile, "");
      const run = (...flags: string[]) => {
        const result = spawnSync(bin, [...prefix, ...args, ...flags], {
          cwd: fx.repo,
          env,
          encoding: "utf8",
          timeout: PROCESS_HANG_TIMEOUT_MS,
        });
        assert.ifError(result.error);
        return { rc: result.status, stdout: result.stdout, stderr: result.stderr };
      };
      const recorded = run();
      assert.equal(recorded.rc, 0, JSON.stringify(recorded));
      const review = readFileSync(fx.tsLedger, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>)
        .find((row) => row.event === "review-round");
      assert.ok(review);
      assert.deepEqual(
        [review.risk, review.complexity, review.implementer_run, review.implementer_effort],
        ["high", "standard", "impl", "high"],
      );
      const landed = run("--land", "--adapter", fx.adapter, "--target", fx.ref);
      assert.equal(landed.rc, 3, JSON.stringify(landed));
      assert.ok(landed.stdout.includes("held:review-required:"), landed.stdout);
      assert.ok(landed.stdout.includes("outside fam-a"), landed.stdout);
      assert.equal(readFileSync(fx.opsFile, "utf8").includes('"queue"'), false);
      return { recorded, landed };
    };
    const expected = replay("python3", [ORCH], fx.pyEnv);
    const env = { ...fx.tsEnv, AO_NO_DAEMON: "0" };
    assert.deepEqual(replay(process.execPath, [testCliEntry()], env), expected);
    const native = process.env.AO_TEST_NATIVE_BIN;
    if (native !== undefined) assert.deepEqual(replay(native, [], env), expected);
    assert.equal(existsSync(fx.pyStubLog), false);
  });
}

void test("differential: clean landable round queues, merges, waits for checks, or holds matching Python", () => {
  const fxQueue = makeFixture("clean-queue");
  fxQueue.setForge({ merge_queue: true });
  const queued = runBoth(fxQueue, [
    ...cleanRound(fxQueue, "r-queue"),
    "--land",
    "--risk",
    "high",
    "--adapter",
    fxQueue.adapter,
    "--target",
    fxQueue.ref,
  ]);
  assert.equal(queued.rc, 0, queued.stdout);
  assert.equal(queued.stdout.trim().split("\n").at(-1), "queued");
  assert.ok(queued.tsOps.some((line) => line.includes('"queue"')));

  const fxNonblocking = makeFixture("clean-nonblocking");
  fxNonblocking.setForge({ merge_queue: true });
  const nb = runBoth(fxNonblocking, [
    ...cleanRound(fxNonblocking, "r-nb"),
    "--finding-class",
    "follow-up=2",
    "--land",
    "--risk",
    "high",
    "--adapter",
    fxNonblocking.adapter,
    "--target",
    fxNonblocking.ref,
  ]);
  assert.equal(nb.rc, 0, nb.stdout);
  assert.ok(nb.stdout.includes("advisory: "), nb.stdout);
  assert.equal(nb.stdout.trim().split("\n").at(-1), "queued");
  assert.ok(nb.tsOps.some((line) => line.includes('"queue"')));

  const fxMerge = makeFixture("clean-merge");
  fxMerge.setForge({ merge_queue: false });
  const merged = runBoth(fxMerge, [
    ...cleanRound(fxMerge, "r-merge"),
    "--land",
    "--risk",
    "low",
    "--adapter",
    fxMerge.adapter,
    "--target",
    fxMerge.ref,
  ]);
  assert.equal(merged.rc, 0);
  assert.equal(merged.stdout.trim().split("\n").at(-1), "merged");
  assert.ok(merged.tsOps.some((line) => line.includes('"merge"')));

  const fxWait = makeFixture("pending-checks");
  fxWait.setForge({
    merge_queue: true,
    checks: [{ name: "Validate", status: "pending", required: true }],
  });
  const waiting = runBoth(fxWait, [
    ...cleanRound(fxWait, "r-wait"),
    "--land",
    "--risk",
    "high",
    "--adapter",
    fxWait.adapter,
    "--target",
    fxWait.ref,
  ]);
  assert.equal(waiting.rc, 3);
  assert.equal(
    waiting.stdout.trim().split("\n").at(-1)?.startsWith("waiting_checks:"),
    true,
    waiting.stdout,
  );
  assert.ok(!waiting.tsOps.some((line) => line.includes('"queue"')));

  const fxHold = makeFixture("stale-head-hold");
  fxHold.setForge({ merge_queue: true, head: fxHold.base });
  const held = runBoth(fxHold, [
    ...cleanRound(fxHold, "r-stale-head"),
    "--land",
    "--risk",
    "high",
    "--adapter",
    fxHold.adapter,
    "--target",
    fxHold.ref,
  ]);
  assert.equal(held.rc, 3, held.stdout);
  assert.equal(held.stdout.trim().split("\n").at(-1)?.startsWith("held:"), true, held.stdout);
  assert.ok(!held.tsOps.some((line) => line.includes('"queue"')));
});

// Fails every read of the catalog after the first, as a disk error between two reads would.
const ONE_READ = `data:text/javascript,${encodeURIComponent(
  `import fs from "node:fs"; import { syncBuiltinESMExports } from "node:module";
const read = fs.readFileSync; let reads = 0;
fs.readFileSync = (path, ...rest) => {
  if (String(path).endsWith("/catalog.yaml") && ++reads > 1)
    throw Object.assign(new Error("EIO"), { code: "EIO" });
  return read(path, ...rest);
};
syncBuiltinESMExports();`,
)}`;

const engine = (fx: Fixture, command: string, args: readonly string[], node: string[] = []) =>
  spawnSync(process.execPath, [...node, testCliEntry(), command, ...args], {
    cwd: fx.repo,
    env: fx.tsEnv,
    encoding: "utf8",
    timeout: PROCESS_HANG_TIMEOUT_MS,
  });
const files = (fx: Fixture) => ["--ledger", fx.tsLedger, "--catalog", fx.catalog];

void test("the history reuses the identity's catalog, so a second read cannot drop the risk", () => {
  const fx = makeFixture("one-read", '- Review-options: {"cross_family_high_risk": true}\n');
  writeFileSync(fx.tsLedger, seedSelection(fx, "vendor/engine-a"));
  const args = ["--repo-dir", fx.repo, ...files(fx)];
  args.push(...cleanRound(fx, "rev", "pool-a:engine-a2@high"));
  const recorded = engine(fx, "review-round", args, ["--import", ONE_READ]);
  assert.equal(recorded.status, 0, recorded.stdout + recorded.stderr);
  const row = readFileSync(fx.tsLedger, "utf8").trim().split("\n").at(-1) ?? "";
  assert.equal((JSON.parse(row) as { risk?: string }).risk, "high", row);
});

for (const [name, file, from, to] of [
  ["a numeric ID", "catalog", "models:\n", 'models:\n  - id: 7\n    family: fam-c\n  - id: "7"\n'],
  ["a float alias", "catalog", "[first-engine]", "[first-engine, 1.0]"],
  ["a numeric name", "catalog", "    family: fam-b\n", "    family: fam-b\n    name: 1.0\n"],
  ["a numeric pool model", "assets", "[engine-b]", "[engine-b, 1.0]"],
] as const) {
  void test(`${name} leaves review-round and land-check to Python before any effect`, () => {
    const fx = makeFixture("text-" + name.replaceAll(" ", "-"));
    const land = ["--land", "--adapter", fx.adapter, "--target", fx.ref];
    const common = ["--repo-dir", fx.repo, ...files(fx)];
    const round = cleanRound(fx, "rev");
    const bare = round.slice(0, round.indexOf("--reviewer"));
    const check = [
      "--risk",
      "low",
      "--repo",
      fx.repo,
      "--ref",
      fx.ref,
      "--base",
      fx.base,
      "--head",
      fx.head,
    ];
    const receipt = join(fx.dir, "receipt.json");
    check.push(
      "--write-receipt",
      receipt,
      "--adapter",
      fx.adapter,
      "--target",
      fx.ref,
      ...files(fx),
    );
    const before = readFileSync(fx[file], "utf8");
    assert.ok(before.includes(from));
    // land-check reads the catalog only for a recorded review.
    const seeded = engine(fx, "review-round", [...common, ...cleanRound(fx, "first")]);
    assert.equal(seeded.status, 0, seeded.stdout + seeded.stderr);
    const ledger = readFileSync(fx.tsLedger, "utf8");
    writeFileSync(fx[file], before.replace(from, to));
    for (const [command, args] of [
      ["review-round", [...common, ...round]],
      ["review-round", [...common, ...round, ...land]],
      ["review-round", [...common, ...bare, ...land]],
      ["land-check", check],
    ] as const) {
      const got = engine(fx, command, args);
      assert.ok(
        got.stderr.includes("a model ID, name or alias is not text"),
        got.stdout + got.stderr,
      );
      assert.equal(got.stdout, "");
      assert.equal(readFileSync(fx.tsLedger, "utf8"), ledger);
      assert.equal(
        existsSync(fx.opsFile) && readFileSync(fx.opsFile, "utf8").includes("queue"),
        false,
      );
    }
    assert.equal(existsSync(receipt), false);
    writeFileSync(fx[file], before);
    const control = engine(fx, "review-round", [...common, ...round, ...land]);
    assert.equal(control.status, 0, control.stdout + control.stderr);
    assert.ok(readFileSync(fx.opsFile, "utf8").includes('"queue"'));
  });
}
