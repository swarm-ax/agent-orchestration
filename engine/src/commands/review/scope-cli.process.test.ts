import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";

import { tree } from "../../slice-router/host-shape/tree.ts";
import { dispatchSliceB } from "../../slice-router/slice-b.ts";

// Differential parity for `scope` against real Python orch.py (>= 3,000 ops).
// Runs in a temp dir with temp HOME only; never touches ~/.config.
const root = resolve(import.meta.dirname, "../../../..");
const box = mkdtempSync(join(tmpdir(), "ao-scope-diff-"));
const home = join(box, "home");
mkdirSync(join(home, ".config/agent-orchestration"), { recursive: true });
after(() => rmSync(box, { recursive: true, force: true }));

const gitEnv = {
  PATH: process.env.PATH ?? "",
  HOME: home,
  AO_HOST_ID: "fixture",
  XDG_STATE_HOME: join(home, ".local/state"),
  LANG: "C.UTF-8",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_AUTHOR_DATE: "2026-12-01T00:00:00Z",
  GIT_COMMITTER_NAME: "fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_DATE: "2026-12-01T00:00:00Z",
};

function makeFixture(name: string, opts: { dirty?: boolean; policy?: string } = {}) {
  const dir = join(box, name);
  mkdirSync(join(dir, "src/deep"), { recursive: true });
  mkdirSync(join(dir, "docs"), { recursive: true });
  mkdirSync(join(dir, "scratch"), { recursive: true });
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: dir, env: gitEnv, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main", "--template=");
  writeFileSync(join(dir, "src/old.ts"), "export const a = 1;\nexport const b = 2;\n");
  writeFileSync(join(dir, "docs/guide.md"), "# Guide\nline 2\n");
  if (opts.policy !== undefined) {
    mkdirSync(join(dir, ".agents"), { recursive: true });
    writeFileSync(join(dir, ".agents/orchestration.md"), opts.policy);
  }
  git("add", "-A");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");

  // Commit 2: rename, edit, add manifest, add binary, add stray
  git("mv", "src/old.ts", "src/new.ts");
  writeFileSync(
    join(dir, "src/new.ts"),
    "export const a = 1;\nexport const b = 3;\nexport const c = 4;\n",
  );
  writeFileSync(join(dir, "src/deep/util.ts"), "export const u = 1;\n");
  writeFileSync(join(dir, "package.json"), '{"name":"fx"}\n');
  writeFileSync(join(dir, "icon.png"), Buffer.from([0x89, 0x50, 0x4e, 0x00, 0x0a]));
  writeFileSync(join(dir, "notes.orig"), "x\n");
  git("add", "-A");
  git("commit", "-qm", "mid");
  const mid = git("rev-parse", "HEAD");

  // Commit 3: docs change
  writeFileSync(join(dir, "docs/guide.md"), "# Guide\nline 2\nline 3\nline 4\n");
  git("add", "-A");
  git("commit", "-qm", "head");
  const head = git("rev-parse", "HEAD");

  if (opts.dirty === true) {
    writeFileSync(join(dir, "src/deep/util.ts"), "export const u = 2;\nexport const v = 3;\n");
    writeFileSync(join(dir, "untracked.txt"), "one\ntwo");
    writeFileSync(join(dir, "scratch/temp.ts"), "export {};\n");
    writeFileSync(join(dir, "empty.txt"), "");
    writeFileSync(join(dir, "bin.tmp"), Buffer.from([0x01, 0x00, 0x02, 0x0a]));
    writeFileSync(join(dir, "crlf.bak"), "a\r\nb\r\n");
  }
  return { dir, base, mid, head };
}

const cleanRepo = makeFixture("clean");
const dirtyRepo = makeFixture("dirty", { dirty: true });
const unknownPolicyRepo = makeFixture("policy-unknown", {
  policy: '# Orchestration policy\n\n- Board: {"nope": 1}\n',
});
const outdatedPolicyRepo = makeFixture("policy-outdated", {
  policy: "# Orchestration policy\n\n- Skill-version: >=999.0.0\n",
});
const invalidPolicyRepo = makeFixture("policy-invalid", {
  policy: "# Orchestration policy\n\n- Skill-version: bogus\n",
});
function makeCrissCrossFixture() {
  const dir = join(box, "criss-cross");
  mkdirSync(dir, { recursive: true });
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: dir, env: gitEnv, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main", "--template=");
  writeFileSync(join(dir, "root.txt"), "root\n");
  git("add", "root.txt");
  git("commit", "-qm", "root");
  git("switch", "-q", "-c", "side");
  writeFileSync(join(dir, "b.txt"), "b\n");
  git("add", "b.txt");
  git("commit", "-qm", "b");
  const b = git("rev-parse", "HEAD");
  git("switch", "-q", "main");
  writeFileSync(join(dir, "a.txt"), "a\n");
  git("add", "a.txt");
  git("commit", "-qm", "a");
  const a = git("rev-parse", "HEAD");
  git("merge", "-q", "--no-edit", b);
  const x = git("rev-parse", "HEAD");
  git("switch", "-q", "side");
  git("merge", "-q", "--no-edit", a);
  return { dir, x, y: git("rev-parse", "HEAD") };
}
const crissCrossRepo = makeCrissCrossFixture();
const plainDir = join(box, "not-a-repo");
mkdirSync(plainDir, { recursive: true });

const DRIVER = String.raw`
import contextlib, io, json, os, sys
sys.path.insert(0, sys.argv[1])
sys.argv = ["orch.py"]
import orch
cases = json.load(sys.stdin)
out = []
orig = os.getcwd()
for case in cases:
    os.chdir(case["cwd"])
    stdout, stderr = io.StringIO(), io.StringIO()
    try:
        with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
            code = orch.main(case["argv"])
    except SystemExit as exc:
        code = exc.code if isinstance(exc.code, int) else 1
    except Exception as exc:
        code = -1
        stderr.write(type(exc).__name__)
    out.append([code, stdout.getvalue(), stderr.getvalue()])
os.chdir(orig)
json.dump(out, sys.stdout)
`;

type Case = { cwd: string; argv: string[]; validReadOnly: boolean; expectDefer?: boolean };

function makeRng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = <T>(rng: () => number, items: readonly T[]): T =>
  items[Math.floor(rng() * items.length)] as T;

function deferredCase(rng: () => number): Case {
  const task = pick(rng, ["implementation", "confirmation"]);
  const unsafeBase = pick(rng, ["..main", "-main", "a b"]);
  const choices: readonly Case[] = [
    {
      cwd: cleanRepo.dir,
      argv: ["scope", "--base", cleanRepo.base, "--task", task],
      validReadOnly: true,
    },
    {
      cwd: cleanRepo.dir,
      argv: ["scope", "--base", cleanRepo.base, "--ledger", join(box, "ledger.jsonl")],
      validReadOnly: false,
      expectDefer: true,
    },
    {
      cwd: cleanRepo.dir,
      argv: ["scope", "--base", cleanRepo.base, "--idempotency-key", "idem-1"],
      validReadOnly: false,
      expectDefer: true,
    },
    {
      cwd: crissCrossRepo.dir,
      argv: ["scope", "--base", crissCrossRepo.x, "--head", crissCrossRepo.y],
      validReadOnly: true,
    },
    {
      cwd: unknownPolicyRepo.dir,
      argv: ["scope", "--base", unknownPolicyRepo.base],
      validReadOnly: false,
      expectDefer: true,
    },
    {
      cwd: outdatedPolicyRepo.dir,
      argv: ["scope", "--base", outdatedPolicyRepo.base],
      validReadOnly: false,
      expectDefer: true,
    },
    {
      cwd: cleanRepo.dir,
      argv: ["scope", "--base", unsafeBase],
      validReadOnly: false,
      expectDefer: unsafeBase !== "-main",
    },
  ];
  return pick(rng, choices);
}

void test("differential parity across >= 3,000 scope ops against real Python", () => {
  const rng = makeRng(0x617b7a03);
  const repos = [cleanRepo, dirtyRepo, invalidPolicyRepo];
  const maxChoices = [null, "0", "1", "2", "3", "5", "10", "100"];
  const expectChoices = [
    ["src/**"],
    ["src/*.ts", "docs/"],
    ["docs/**", "*.json"],
    ["src", "docs/guide.md"],
    ["missing/**"],
  ];
  const cases: Case[] = [
    // Targeted edge & defer rows
    { cwd: plainDir, argv: ["scope", "--base", "main"], validReadOnly: true },
    { cwd: cleanRepo.dir, argv: ["scope"], validReadOnly: false },
    {
      cwd: cleanRepo.dir,
      argv: ["scope", "--base", cleanRepo.base, "--head", ""],
      validReadOnly: true,
    },
    {
      cwd: cleanRepo.dir,
      argv: ["scope", "--base", cleanRepo.base, "--head", "not-a-sha"],
      validReadOnly: true,
    },
    { cwd: cleanRepo.dir, argv: ["scope", "--base", "missing-ref-xyz"], validReadOnly: true },
    {
      cwd: cleanRepo.dir,
      argv: ["scope", "--base", "..main"],
      validReadOnly: false,
      expectDefer: true,
    },
    {
      cwd: cleanRepo.dir,
      argv: ["scope", "--base", cleanRepo.base, "--expect", "[z-a]"],
      validReadOnly: false,
      expectDefer: true,
    },
    {
      cwd: cleanRepo.dir,
      argv: ["scope", "--base", cleanRepo.base, "--idempotency-key", "idem-targeted"],
      validReadOnly: false,
      expectDefer: true,
    },
    {
      cwd: cleanRepo.dir,
      argv: ["scope", "--base", cleanRepo.base, "--ledger", join(box, "ledger.jsonl")],
      validReadOnly: false,
      expectDefer: true,
    },
    {
      cwd: crissCrossRepo.dir,
      argv: ["scope", "--base", crissCrossRepo.x, "--head", crissCrossRepo.y],
      validReadOnly: true,
    },
    {
      cwd: cleanRepo.dir,
      argv: [
        "scope",
        "--base",
        cleanRepo.base,
        "--task",
        "implementation",
        "--role",
        "orchestrator",
        "--risk",
        "low",
      ],
      validReadOnly: true,
    },
    {
      cwd: unknownPolicyRepo.dir,
      argv: ["scope", "--base", unknownPolicyRepo.base],
      validReadOnly: false,
      expectDefer: true,
    },
    {
      cwd: outdatedPolicyRepo.dir,
      argv: ["scope", "--base", outdatedPolicyRepo.base],
      validReadOnly: false,
      expectDefer: true,
    },
  ];

  // Generate 3,000+ randomized ops
  while (cases.length < 3050) {
    if (rng() < 0.02) {
      cases.push(deferredCase(rng));
      continue;
    }

    const r = pick(rng, repos);
    const base = pick(rng, [r.base, r.mid, r.head, "HEAD", "main", "main~1", "missing-branch"]);
    const useRepoFlag = rng() < 0.4;
    const argv: string[] = ["scope", rng() < 0.5 ? "--base" : `--base=${base}`];
    if (argv[1] === "--base") argv.push(base);
    if (useRepoFlag) {
      argv.push(pick(rng, ["--repo", "--repo-dir"]), rng() < 0.5 ? "." : r.dir);
    }
    if (rng() < 0.45) {
      const head = pick(rng, [r.mid, r.head, "", "deadbeef"]);
      argv.push("--head", head);
    }
    const maxFiles = pick(rng, maxChoices);
    if (maxFiles !== null) argv.push("--max-files", maxFiles);
    const maxLines = pick(rng, maxChoices);
    if (maxLines !== null) argv.push("--max-lines", maxLines);
    if (rng() < 0.6) argv.push("--expect", ...pick(rng, expectChoices));
    if (rng() < 0.5) argv.push("--full");
    cases.push({ cwd: useRepoFlag ? plainDir : r.dir, argv, validReadOnly: true });
  }

  const pyRes = spawnSync(
    "python3",
    ["-c", DRIVER, join(root, "skills/agent-orchestration/scripts")],
    {
      input: JSON.stringify(cases.map(({ cwd, argv }) => ({ cwd, argv }))),
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      env: { ...gitEnv, AO_ENGINE: "python", PYTHONDONTWRITEBYTECODE: "1", NO_COLOR: "1" },
    },
  );
  assert.equal(pyRes.status, 0, pyRes.stderr);
  const oracle = JSON.parse(pyRes.stdout) as [number, string, string][];

  const route = {
    assets: { preferences: { runtime: { engine: "ts" } } },
    env: gitEnv,
    nativeAvailable: true,
    nodeAvailable: true,
  };

  const before = tree(box);
  let validTotal = 0;
  let validDeferred = 0;
  for (let index = 0; index < cases.length; index++) {
    const item = cases[index] as Case;
    const expected = oracle[index] as [number, string, string];
    const [command = "", ...args] = item.argv;
    const frozen = Object.freeze([...args]);
    const snap = [...frozen];
    const got = dispatchSliceB(command, frozen, { cwd: item.cwd, home, route });
    assert.deepEqual(frozen, snap, `mutated argv at #${index}`);
    if (item.validReadOnly) validTotal++;
    if (item.expectDefer === true) {
      assert.equal(got.status, "defer", `expected defer at #${index} (${item.argv.join(" ")})`);
      continue;
    }
    if (got.status === "defer") {
      if (item.validReadOnly) validDeferred++;
      continue;
    }
    assert.deepEqual(
      [got.exitCode, got.stdout, got.stderr],
      expected,
      `divergence at #${index} (${item.argv.join(" ")})`,
    );
  }
  assert.deepEqual(tree(box), before, "scope differential run must not touch the host");
  assert.ok(cases.length >= 3000, `expected >= 3000 ops, got ${cases.length}`);
  assert.ok(validDeferred / validTotal < 0.05, `deferred ${validDeferred}/${validTotal} >= 5%`);
});

const routeScope = (args: string[], cwd = cleanRepo.dir) =>
  dispatchSliceB("scope", args, {
    cwd,
    home,
    route: {
      env: gitEnv,
      nativeAvailable: true,
      nodeAvailable: true,
      assets: { preferences: { runtime: { engine: "ts" } } },
    },
  });

function compareScope(cases: string[][], cwd = cleanRepo.dir) {
  const before = tree(box);
  const py = spawnSync(
    "python3",
    ["-c", DRIVER, join(root, "skills/agent-orchestration/scripts")],
    {
      input: JSON.stringify(cases.map((args) => ({ cwd, argv: ["scope", ...args] }))),
      env: { ...gitEnv, AO_ENGINE: "python" },
      encoding: "utf8",
    },
  );
  assert.equal(py.status, 0, py.stderr);
  assert.deepEqual(tree(box), before, "Python scope must not write");
  const expected = JSON.parse(py.stdout) as [number, string, string][];
  for (const [index, args] of cases.entries()) {
    const got = routeScope(args, cwd);
    assert.equal(got.status, "handled", JSON.stringify(got));
    assert.deepEqual([got.exitCode, got.stdout, got.stderr], expected[index], args.join(" "));
  }
  assert.deepEqual(tree(box), before, "TypeScript scope must not write");
}

void test("scope task routing covers the role, task, risk and brief matrix", () => {
  const cases: string[][] = [];
  for (const role of ["orchestrator", "reviewer", "implementer"])
    for (const task of ["implementation", "confirmation"])
      for (const risk of ["low", "medium", "high"])
        for (const brief of [
          [],
          ["--outcome", "done", "--stop", "blocked"],
          ["--outcome", " ", "--stop", "bad\nline"],
        ])
          cases.push(["--base", "HEAD", "--task", task, "--role", role, "--risk", risk, ...brief]);
  cases.push(
    ["--base", "HEAD", "--task", "implementation", "--risk", "low"],
    ["--base", "HEAD", "--task", "implementation", "--role", "reviewer"],
  );
  compareScope(cases);
  const invalidArgs = [
    ["--task", "bad"],
    ["--role", "bad"],
    ["--risk", "bad"],
    ["--outcome"],
    ["--stop"],
  ];
  compareScope(invalidArgs.map((extra) => ["--base", "HEAD", ...extra]));
});

const authorFlags = [
  "--ref",
  "item-7",
  "--author",
  "claude:claude-opus-5-5@high",
  "--author-role",
  "implementer",
];
void test("scope receipt errors and pre-lock deferrals leave no ledger or locks", () => {
  const before = tree(home);
  const blob = execFileSync("git", ["rev-parse", "HEAD:docs/guide.md"], {
    cwd: cleanRepo.dir,
    encoding: "utf8",
  }).trim();
  compareScope([
    ["--base", blob, ...authorFlags],
    ["--base", "HEAD", "--head", blob, ...authorFlags],
    ["--base", "HEAD", "--ref", "item-7"],
    ...["bad", "claude:claude-opus-5-5", "example:absent@high"].map((author) => [
      "--base",
      "HEAD",
      ...authorFlags.with(3, author),
    ]),
  ]);
  compareScope([["--base", "HEAD", ...authorFlags]], dirtyRepo.dir);
  const url = "https://u:pass@host/path?token=synthetic#part";
  const result = routeScope(["--base", "HEAD", ...authorFlags.with(1, url)]);
  assert.equal(result.status, "defer");
  for (const secret of ["pass", "synthetic"]) assert.ok(!JSON.stringify(result).includes(secret));
  assert.deepEqual(tree(home), before);
});

void test("scope writes the Python implementation row once and refuses a different author", () => {
  const path = join(home, ".config/agent-orchestration/ledger.jsonl");
  const args = [
    "--base",
    cleanRepo.base,
    "--head",
    cleanRepo.head,
    "--now",
    "2026-12-01T00:00:00Z",
    ...authorFlags,
  ];
  const first = routeScope(args);
  assert.equal(first.status, "handled");
  const row = readFileSync(path, "utf8");
  assert.deepEqual(routeScope(args), first);
  const conflict = routeScope(args.with(-3, "claude:claude-opus-5-5@low"));
  assert.equal(readFileSync(path, "utf8"), row);
  rmSync(path);
  const key = (JSON.parse(row) as { idempotency_key: string }).idempotency_key;
  const driver = DRIVER.replace(
    "sys.path.insert",
    "import uuid\nuuid.uuid4 = lambda key=sys.argv[2]: uuid.UUID(hex=key)\nsys.path.insert",
  );
  const py = spawnSync(
    "python3",
    ["-c", driver, join(root, "skills/agent-orchestration/scripts"), key],
    {
      input: JSON.stringify(
        [args, args, args.with(-3, "claude:claude-opus-5-5@low")].map((flags) => ({
          cwd: cleanRepo.dir,
          argv: ["scope", ...flags],
        })),
      ),
      encoding: "utf8",
      env: { ...gitEnv, AO_ENGINE: "python" },
    },
  );
  assert.equal(py.status, 0, py.stderr);
  assert.equal(readFileSync(path, "utf8"), row);
  assert.deepEqual(
    [first, first, conflict].map((got) =>
      got.status === "handled" ? [got.exitCode, got.stdout, got.stderr] : got,
    ),
    JSON.parse(py.stdout),
  );
});

void test("delegated high risk validates the brief before Git and honors policy text", () => {
  const repo = makeFixture("delegated", {
    policy:
      '# Orchestration policy\n\n- Surface: {"delegate_high_risk": true}\n- Implement: test first\n- Review: check the diff\n',
  });
  const args = [
    "--base",
    "absent",
    "--task",
    "implementation",
    "--role",
    "orchestrator",
    "--risk",
    "high",
  ];
  compareScope(
    [
      [],
      ["--outcome", "done"],
      ["--stop", "blocked"],
      ["--outcome", " ", "--stop", "ok"],
      ["--outcome", "ok", "--stop", "bad\nline"],
      ["--outcome", " done ", "--stop", " blocked "],
    ].map((flags) => [...args, ...flags]),
    repo.dir,
  );
});

void test("scope preflights ambiguous identity and malformed ledgers before locking", () => {
  for (const [index, data] of [
    '{"event":"implementation","repo":"other","ref":"item-7"}\n',
    "{bad\n",
  ].entries()) {
    const path = join(home, `ambiguous-${index}.jsonl`);
    writeFileSync(path, data);
    const before = tree(home);
    const result = routeScope(["--base", "HEAD", "--ledger", path, ...authorFlags]);
    assert.equal(result.status, "defer");
    assert.deepEqual(tree(home), before);
  }
});
