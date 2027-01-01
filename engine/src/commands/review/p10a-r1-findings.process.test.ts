// #617 B7a P10a R1 findings regression tests (F1 corrupt-ledger hold, F2 unnormalized ref_identity).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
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

import { runCliInProcess } from "../../../tooling/in-process-cli.ts";
import { PROCESS_HANG_TIMEOUT_MS } from "../../../tooling/process-timeout.fixture.ts";
import { parseReviewRound } from "../shared/namespace.ts";
import { deferralReason, deferNow } from "../shared/result.ts";
import { nodeCapDecideHooks, nodeRecordPorts, runNodeRecord } from "./entry.ts";

const ROOT = realpathSync(new URL("../../../../", import.meta.url).pathname);
const ORCH = join(ROOT, "skills/agent-orchestration/scripts/orch.py");
const TEMP = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "ao-p10a-r1-")));
after(() => rmSync(TEMP, { recursive: true, force: true }));

const BASE_ENV: Record<string, string> = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  LC_ALL: "C.UTF-8",
  AO_HOST_ID: "host-p10a-r1",
  AO_LEDGER_INDEX: "0",
  AO_NO_DAEMON: "1",
  PYTHONDONTWRITEBYTECODE: "1",
};
const COMMIT_ENV: Record<string, string> = {
  ...BASE_ENV,
  GIT_AUTHOR_NAME: "T",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "T",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
};

function makeRepo(name: string) {
  const cwd = join(TEMP, `repo-${name}`);
  mkdirSync(cwd, { recursive: true });
  const git = (...args: string[]) => {
    const res = spawnSync("git", args, { cwd, env: COMMIT_ENV, encoding: "utf8" });
    assert.equal(res.status, 0, res.stderr);
    return res.stdout.trim();
  };
  git("init", "-b", "main");
  writeFileSync(join(cwd, "AGENTS.md"), "## Orchestration\n- Repo-name: demo\n");
  writeFileSync(join(cwd, "app.ts"), "export const v = 1;\n");
  git("add", ".");
  git("commit", "-m", "base");
  const base = git("rev-parse", "HEAD");
  writeFileSync(join(cwd, "app.ts"), "export const v = 2;\n");
  git("add", ".");
  git("commit", "-m", "c1");
  const head = git("rev-parse", "HEAD");
  writeFileSync(join(cwd, "app.ts"), "export const v = 3;\n");
  git("add", ".");
  git("commit", "-m", "c2");
  return { cwd, base, head, head2: git("rev-parse", "HEAD") };
}

function makeBox(name: string, assetsYaml: string) {
  const dir = join(TEMP, `box-${name}`);
  const home = join(dir, "home");
  mkdirSync(home, { recursive: true });
  const assets = join(dir, "assets.yaml");
  writeFileSync(assets, assetsYaml);
  const ledger = join(dir, "ledger.jsonl");
  const env = {
    ...BASE_ENV,
    HOME: home,
    XDG_STATE_HOME: join(home, "state"),
    AGENT_ORCHESTRATION_ASSETS: assets,
  };
  return { dir, assets, ledger, env };
}

function runPy(cwd: string, ledger: string, env: Record<string, string>, args: readonly string[]) {
  return spawnSync(
    "python3",
    [
      "-B",
      ORCH,
      "review-round",
      ...args,
      "--repo-dir",
      cwd,
      "--ledger",
      ledger,
      "--now",
      "2026-12-25T10:00:00Z",
    ],
    {
      cwd,
      env: { ...env, AO_ENGINE: "python" },
      encoding: "utf8",
      timeout: PROCESS_HANG_TIMEOUT_MS,
    },
  );
}

function runTs(cwd: string, ledger: string, env: Record<string, string>, args: readonly string[]) {
  return runCliInProcess(
    [
      "review-round",
      ...args,
      "--repo-dir",
      cwd,
      "--ledger",
      ledger,
      "--now",
      "2026-12-25T10:00:00Z",
    ],
    { cwd, env: { ...env, AO_ENGINE: "ts" }, timeout: PROCESS_HANG_TIMEOUT_MS },
  );
}

const readRows = (ledger: string): Record<string, unknown>[] =>
  !existsSync(ledger)
    ? []
    : readFileSync(ledger, "utf8")
        .split("\n")
        .filter((l) => l !== "")
        .map((l) => JSON.parse(l) as Record<string, unknown>);

void test("R1 F1: corrupt ledger rows hold with rc 3 matching Python across ordinary, --self, and --cap with 0 writes/locks", async () => {
  const repo = makeRepo("f1");
  const assetsYaml = "preferences:\n  review:\n    max_rounds: 1\n    max_self_passes: 2\n";
  const cases: readonly [string, Buffer][] = [
    ["truncated", Buffer.from('{"event":"review-round"')],
    ["garbage", Buffer.from("not json\n")],
    ["array", Buffer.from("[1]\n")],
    ["bom-only", Buffer.from("\ufeff\n")],
    ["bom-lf", Buffer.from('\ufeff{"event":"usage"}\n')],
    ["bom-crlf", Buffer.from('\ufeff{"event":"usage"}\r\n')],
    ["nul-line", Buffer.from("\x00\n")],
    ["nul-in-str", Buffer.from('{"event":"review-round","ref":"\x00"}\n')],
  ];
  const modes: readonly [string, readonly string[]][] = [
    [
      "ordinary",
      [
        "--ref",
        "PR-1",
        "--run-id",
        "r9",
        "--result",
        "clean",
        "--base",
        repo.base,
        "--head",
        repo.head,
        "--evidence",
        "ev1",
      ],
    ],
    ["self", ["--ref", "PR-1", "--self", "--run-id", "s1"]],
    ["cap", ["--ref", "PR-1", "--cap"]],
  ];
  for (const [kind, payload] of cases) {
    for (const [mode, args] of modes) {
      const pyBox = makeBox(`f1-py-${kind}-${mode}`, assetsYaml);
      const tsBox = makeBox(`f1-ts-${kind}-${mode}`, assetsYaml);
      writeFileSync(pyBox.ledger, payload);
      writeFileSync(tsBox.ledger, payload);
      const py = runPy(repo.cwd, pyBox.ledger, pyBox.env, args);
      const ts = await runTs(repo.cwd, tsBox.ledger, tsBox.env, args);
      const tag = `${kind}/${mode}`;
      assert.equal(py.status, 3, `${tag}: Python oracle must return rc 3: ${py.stdout}`);
      assert.equal(ts.status, 3, `${tag}: TS must return rc 3, got ${ts.status}: ${ts.stdout}`);
      assert.equal(
        ts.stdout.replaceAll(tsBox.ledger, "<LEDGER>"),
        py.stdout.replaceAll(pyBox.ledger, "<LEDGER>"),
        `${tag}: stdout mismatch`,
      );
      assert.equal(ts.stderr, "", `${tag}: unexpected stderr: ${ts.stderr}`);
      assert.ok(
        ts.stdout.includes(
          "action: hold review; repair malformed review ledger row in ledger.jsonl line 1 and rerun land-check",
        ),
        `${tag}: missing hold action: ${ts.stdout}`,
      );
      assert.deepEqual(
        readFileSync(tsBox.ledger),
        payload,
        `${tag}: corrupt ledger must not be modified`,
      );
      assert.deepEqual(
        readdirSync(tsBox.dir).toSorted(),
        ["assets.yaml", "home", "ledger.jsonl"],
        `${tag}: must create 0 lockfiles/gates/dirs`,
      );
    }
  }
});

void test("R1 F2: unnormalized refs (feat/x, fix login) keep raw ref_identity.local_id across TS->TS, TS->Python, Python->TS, and --cap", async () => {
  const repo = makeRepo("f2");
  const assetsYaml = "preferences:\n  review:\n    max_rounds: 3\n    max_self_passes: 2\n";
  for (const [rawRef, expectedClean, expectedLocalId] of [
    ["feat/x", "feat-x", "feat/x"],
    ["fix login", "fix-login", "fix login"],
    [" feat/x ", "feat-x", "feat/x"],
  ] as const) {
    const slug = expectedClean + (rawRef.startsWith(" ") ? "-sp" : "");
    // 1. Two-call --self sequence: Py->Py vs TS->TS vs TS->Py vs Py->TS
    const s1 = ["--ref", rawRef, "--self", "--run-id", "s1"];
    const s2 = ["--ref", rawRef, "--self", "--run-id", "s2"];
    const pyBox = makeBox(`f2-self-py-${slug}`, assetsYaml);
    const py1 = runPy(repo.cwd, pyBox.ledger, pyBox.env, s1);
    const py2 = runPy(repo.cwd, pyBox.ledger, pyBox.env, s2);
    assert.equal(py1.status, 0);
    assert.equal(py2.status, 0);

    for (const [label, first, second] of [
      ["TS->TS", runTs, runTs],
      ["TS->Py", runTs, runPy],
      ["Py->TS", runPy, runTs],
    ] as const) {
      const box = makeBox(`f2-self-${label}-${slug}`, assetsYaml);
      const r1 = await first(repo.cwd, box.ledger, box.env, s1);
      const r2 = await second(repo.cwd, box.ledger, box.env, s2);
      assert.equal(r1.status, py1.status, `${rawRef} ${label} s1 rc`);
      assert.equal(r1.stdout, py1.stdout, `${rawRef} ${label} s1 stdout`);
      assert.equal(r2.status, py2.status, `${rawRef} ${label} s2 rc`);
      assert.equal(r2.stdout, py2.stdout, `${rawRef} ${label} s2 stdout`);
      const rows = readRows(box.ledger);
      assert.equal(rows.length, 2, `${rawRef} ${label}: expected 2 rows`);
      for (const row of rows) {
        assert.equal(row.ref, expectedClean, `${rawRef} ${label}: stored ref`);
        assert.deepEqual(
          row.ref_identity,
          { version: 1, kind: "local", namespace: "demo", local_id: expectedLocalId },
          `${rawRef} ${label}: ref_identity`,
        );
      }
    }

    // 2. Two-call findings on same range (TS->Py and TS->TS) must charge 1/3, not 2/3
    const f1 = [
      "--ref",
      rawRef,
      "--run-id",
      "r1",
      "--result",
      "findings",
      "--finding-class",
      "security=1",
      "--base",
      repo.base,
      "--head",
      repo.head,
      "--evidence",
      "ev1",
    ];
    const f2 = [
      "--ref",
      rawRef,
      "--run-id",
      "r2",
      "--result",
      "findings",
      "--finding-class",
      "security=1",
      "--base",
      repo.base,
      "--head",
      repo.head,
      "--evidence",
      "ev2",
    ];
    const pyFind = makeBox(`f2-find-py-${slug}`, assetsYaml);
    const pf1 = runPy(repo.cwd, pyFind.ledger, pyFind.env, f1);
    const pf2 = runPy(repo.cwd, pyFind.ledger, pyFind.env, f2);
    for (const [label, second] of [
      ["TS->Py", runPy],
      ["TS->TS", runTs],
    ] as const) {
      const box = makeBox(`f2-find-${label}-${slug}`, assetsYaml);
      const tf1 = await runTs(repo.cwd, box.ledger, box.env, f1);
      const tf2 = await second(repo.cwd, box.ledger, box.env, f2);
      assert.equal(tf1.status, pf1.status, `${rawRef} findings ${label} r1 rc`);
      assert.equal(tf1.stdout, pf1.stdout, `${rawRef} findings ${label} r1 stdout`);
      assert.equal(tf2.status, pf2.status, `${rawRef} findings ${label} r2 rc`);
      assert.equal(tf2.stdout, pf2.stdout, `${rawRef} findings ${label} r2 stdout`);
    }
  }

  // 3. Cap close-and-redesign on feat/x matches Python and stamps raw local_id
  const capAssets = "preferences:\n  review:\n    max_rounds: 1\n    on_cap: final-review\n";
  const round1 = [
    "--ref",
    "feat/x",
    "--run-id",
    "r1",
    "--result",
    "findings",
    "--finding-class",
    "security=1",
    "--base",
    repo.base,
    "--head",
    repo.head,
    "--evidence",
    "ev1",
  ];
  const closeArgs = ["--ref", "feat/x", "--cap", "--close-and-redesign"];
  const pyCapBox = makeBox("f2-cap-py", capAssets);
  const tsCapBox = makeBox("f2-cap-ts", capAssets);
  assert.equal(runPy(repo.cwd, pyCapBox.ledger, pyCapBox.env, round1).status, 0);
  assert.equal((await runTs(repo.cwd, tsCapBox.ledger, tsCapBox.env, round1)).status, 0);
  const pyClose = runPy(repo.cwd, pyCapBox.ledger, pyCapBox.env, closeArgs);
  const tsClose = await runTs(repo.cwd, tsCapBox.ledger, tsCapBox.env, closeArgs);
  assert.equal(tsClose.status, pyClose.status);
  assert.equal(
    tsClose.stdout.replaceAll(tsCapBox.ledger, "<LEDGER>"),
    pyClose.stdout.replaceAll(pyCapBox.ledger, "<LEDGER>"),
  );
  const capRow = readRows(tsCapBox.ledger).find((r) => r.event === "review-cap");
  assert.deepEqual(capRow?.ref_identity, {
    version: 1,
    kind: "local",
    namespace: "demo",
    local_id: "feat/x",
  });

  // 4. Real spelling collision (feat-x then feat/x — both clean to feat-x): TS matches Python
  const pyCol = makeBox("f2-col-py", assetsYaml);
  const tsCol = makeBox("f2-col-ts", assetsYaml);
  assert.equal(
    runPy(repo.cwd, pyCol.ledger, pyCol.env, ["--ref", "feat-x", "--self", "--run-id", "s1"])
      .status,
    0,
  );
  assert.equal(
    (
      await runTs(repo.cwd, tsCol.ledger, tsCol.env, [
        "--ref",
        "feat-x",
        "--self",
        "--run-id",
        "s1",
      ])
    ).status,
    0,
  );
  const pyCol2 = runPy(repo.cwd, pyCol.ledger, pyCol.env, [
    "--ref",
    "feat/x",
    "--self",
    "--run-id",
    "s2",
  ]);
  const tsCol2 = await runTs(repo.cwd, tsCol.ledger, tsCol.env, [
    "--ref",
    "feat/x",
    "--self",
    "--run-id",
    "s2",
  ]);
  assert.equal(tsCol2.status, pyCol2.status);
  assert.equal(tsCol2.stdout, pyCol2.stdout);
});

void test("R2 F1: cross-project same-ref row defers cleanly before makedirs/lock and matches Python rc 3 hold on --self and --cap", async () => {
  const repo = makeRepo("r2-f1");
  const assetsYaml = "preferences:\n  review:\n    max_rounds: 1\n    max_self_passes: 2\n";
  for (const [label, rawRef, cleanRef] of [
    ["PR-1", "PR-1", "PR-1"],
    ["feat/x", "feat/x", "feat-x"],
    ["main", "main", "main"],
    ["#5", "#5", "#5"],
  ] as const) {
    const seed = `${JSON.stringify({
      event: "review-round",
      repo: "zzz",
      ref: cleanRef,
      run_id: "r0",
      role: "reviewer",
      result: "clean",
      base: repo.base,
      head: repo.head,
      dirty: false,
      evidence: ["ev0"],
      ts: "2026-12-25T09:00:00+00:00",
    })}\n`;
    for (const [mode, args] of [
      ["self", ["--ref", rawRef, "--self", "--run-id", "s1"]],
      ["cap", ["--ref", rawRef, "--cap"]],
    ] as const) {
      const slug = `${label.replaceAll("/", "_").replaceAll("#", "h")}-${mode}`;
      const pyBox = makeBox(`r2f1-py-${slug}`, assetsYaml);
      const tsBox = makeBox(`r2f1-ts-${slug}`, assetsYaml);
      writeFileSync(pyBox.ledger, seed);
      writeFileSync(tsBox.ledger, seed);
      const py = runPy(repo.cwd, pyBox.ledger, pyBox.env, args);
      const ts = await runTs(repo.cwd, tsBox.ledger, tsBox.env, args);
      const tag = `${label}/${mode}`;
      assert.equal(
        py.status,
        3,
        `${tag}: Python oracle expected rc 3, got ${py.status}: ${py.stdout}`,
      );
      assert.equal(
        ts.status,
        3,
        `${tag}: TS must defer to Python and return rc 3, got ${ts.status}: ${ts.stdout}`,
      );
      assert.equal(
        ts.stdout.replaceAll(tsBox.ledger, "<LEDGER>"),
        py.stdout.replaceAll(pyBox.ledger, "<LEDGER>"),
        `${tag}: stdout mismatch`,
      );
      assert.equal(readFileSync(tsBox.ledger, "utf8"), seed, `${tag}: ledger must not be mutated`);
      assert.deepEqual(
        readdirSync(tsBox.dir).toSorted(),
        ["assets.yaml", "home", "ledger.jsonl"],
        `${tag}: must create 0 lockfiles/gates/dirs`,
      );
    }
  }
});

void test("Check #67: dry-run catch rethrows Deferral (deferNow) before makedirs/lock in record and cap", () => {
  const repo = makeRepo("c67-deferral");
  const assetsYaml = "preferences:\n  review:\n    max_rounds: 1\n    on_cap: final-review\n";
  const box = makeBox("c67-deferral", assetsYaml);
  const missingDir = join(TEMP, "c67-uncreated-record");
  const missingLedger = join(missingDir, "nested/ledger.jsonl");

  const parsed = parseReviewRound(
    [
      "review-round",
      "--ref",
      "PR-67",
      "--run-id",
      "r1",
      "--result",
      "clean",
      "--base",
      repo.base,
      "--head",
      repo.head,
      "--evidence",
      "ev1",
      "--repo-dir",
      repo.cwd,
      "--ledger",
      missingLedger,
      "--now",
      "2026-12-25T10:00:00Z",
    ],
    { cwd: repo.cwd, home: box.env.HOME },
  );
  assert.equal(parsed.status, "ok");
  const inp = {
    path: missingLedger,
    record: {
      event: "review-round",
      repo: "demo",
      ref: "PR-67",
      run_id: "r1",
      role: "reviewer",
      result: "clean",
      base: repo.base,
      head: repo.head,
      dirty: false,
      evidence: ["ev1"],
    },
    now: "2026-12-25T10:00:00Z",
    selfLimit: 2,
    aliases: new Map<string, string>(),
    rebaseFrom: undefined,
    mergeFrom: undefined,
    options: { max_rounds: 1, max_self_passes: 2 },
    adjudicate: false,
    coordinates: { base: repo.base, head: repo.head },
    writing: () => undefined,
    beforeWrite: () => undefined,
  };
  const basePorts = nodeRecordPorts(inp, {
    a: parsed.namespace,
    repoDir: repo.cwd,
    repo: "demo",
    assets: { map: new Map(), text: assetsYaml },
    env: box.env,
    cwd: repo.cwd,
    print: () => undefined,
    retry: () => "",
  });
  let makedirsCalls = 0;
  let lockCalls = 0;
  let recordCaught: unknown;
  try {
    runNodeRecord(inp, {
      ...basePorts,
      makedirs: () => {
        makedirsCalls++;
      },
      locks: {
        lock: (_p, w) => {
          lockCalls++;
          return w();
        },
      },
      entries: () => deferNow("simulated record Deferral"),
    });
  } catch (err) {
    recordCaught = err;
  }
  assert.equal(
    deferralReason(recordCaught),
    "simulated record Deferral",
    `expected Deferral to escape dry-run, got ${String(recordCaught)}`,
  );
  assert.equal(makedirsCalls, 0, "makedirs must never run on Deferral");
  assert.equal(lockCalls, 0, "lock must never run on Deferral");
  assert.equal(existsSync(missingDir), false, "record dir must not exist");

  const capMissingDir = join(TEMP, "c67-uncreated-cap");
  const capLedger = join(capMissingDir, "nested/ledger.jsonl");
  const capParsed = parseReviewRound(
    [
      "review-round",
      "--ref",
      "PR-67",
      "--cap",
      "--repo-dir",
      repo.cwd,
      "--ledger",
      capLedger,
      "--now",
      "2026-12-25T10:00:00Z",
    ],
    { cwd: repo.cwd, home: box.env.HOME },
  );
  assert.equal(capParsed.status, "ok");
  const hooks = nodeCapDecideHooks(
    {
      a: capParsed.namespace,
      root: repo.cwd,
      repo: "demo",
      ref: "PR-67",
      path: capLedger,
      assets: { map: new Map(), text: assetsYaml },
      options: { max_rounds: 1, on_cap: "final-review" },
      now: "2026-12-25T10:00:00Z",
      out: { print: () => undefined, write: () => undefined, commit: () => undefined },
    },
    { env: box.env, cwd: repo.cwd, print: () => undefined },
  );
  let capCaught: unknown;
  try {
    hooks.lock(() => deferNow("simulated cap Deferral"));
  } catch (err) {
    capCaught = err;
  }
  assert.equal(
    deferralReason(capCaught),
    "simulated cap Deferral",
    `expected cap Deferral to escape dry-run, got ${String(capCaught)}`,
  );
  assert.equal(existsSync(capMissingDir), false, "cap dir/lockfile must not exist on Deferral");
});
