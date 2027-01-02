import assert from "node:assert/strict";
import fs, { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";

import { PROCESS_HANG_TIMEOUT_MS, spawnSync } from "../../../tooling/process-timeout.fixture.ts";
import { landCheckCmd } from "./entry-p9b.ts";
import { cleanRow, git, github, makeRepoFixture } from "./node-compositor-fixture.test.ts";

const SCRIPTS = resolve(import.meta.dirname, "../../../../skills/agent-orchestration/scripts");
const ORIGIN = "refs/remotes/origin";
const REF = `${ORIGIN}/main`;
const TARGET = "github.com/org/demo#7";
const STALE = "existing";

const PYTHON = `import os, subprocess, sys
scripts, gitdir, change = sys.argv[1:4]
sys.path.insert(0, scripts)
import orch
admission = orch._sibling_module("orch_identity_admission")
validate = admission.validate_effect
def changed(core):
    validate(core)
    subprocess.run(["sh", "-c", change], cwd=gitdir, check=True)
admission.validate_effect = changed
sys.argv = [os.path.join(scripts, "orch.py"), "land-check", *sys.argv[4:]]
sys.exit(orch.main())
`;

// Shell commands for the Git directory. $S is the approved tip and $T another commit.
const MOVE = `mv ${REF} ${ORIGIN}/end`;
const PACK = "git pack-refs --all";
const symref = (from: string, to: string) => `echo "ref: "${to} > ${from}`;
const link = (from: string, to: string) => `ln -sf ${to} ${from}`;
function chain(length: number, step = symref): string {
  const name = (n: number) => `${ORIGIN}/${n === 0 ? "main" : n === length ? "end" : n}`;
  const steps = Array.from({ length }, (_, n) => step(name(n), name(n + 1)));
  return [MOVE, ...steps].join("; ");
}
const write = (text: string) => `printf "${text}" > ${REF}`;
const packed = (edit: string) => `${PACK}; ${edit}`;
const entry = `$S ${REF}`;
const tagged = (commit: string) =>
  `git update-ref ${REF} $(printf 'object %s\\ntype commit\\ntag t\\ntagger a <a@b> 0 +0000\\n\\n' ${commit} | git mktag)`;
const sorted = (next: string) =>
  `printf "# pack-refs with: sorted \\n${entry}\\n${next}\\n" > packed-refs`;
// The byte E9, and what a lossy UTF-8 reader makes of it.
const BYTE = `"$(printf 'refs/heads/abc\\351')"`;
const REPLACED = `"$(printf 'refs/heads/abc\\357\\277\\275')"`;

/** Whether Git still resolves the ref to the approved tip, which decides the receipt. */
const FORMS: readonly (readonly [string, string, boolean])[] = [
  ["the same loose tip", `echo $S > ${REF}`, true],
  ["a packed tip", PACK, true],
  ["a loose tip over a stale packed one", `${write("$T")}; ${PACK}; echo $S > ${REF}`, true],
  ["another loose tip over the packed one", packed(`echo $T > ${REF}`), false],
  ["another tip", `echo $T > ${REF}`, false],
  ["no tip", `git update-ref -d ${REF}`, false],
  ["4 symbolic refs, Git's limit", chain(4), true],
  ["4 symbolic refs to a packed tip", `${chain(4)}; ${PACK}`, true],
  ["4 symbolic refs to another tip", `${chain(4)}; echo $T > ${ORIGIN}/end`, false],
  ["5 symbolic refs", chain(5), false],
  ["link retargeted", `echo $T > moved; ${link(REF, "$PWD/moved")}`, false],
  ["linked directory", `mv ${ORIGIN} moved; ${link(ORIGIN, "$PWD/moved")}`, true],
  ["dangling over packed", packed(link(REF, "$PWD/none")), false],
  ["loop", symref(REF, REF), false],
  ["broken packed file", packed("echo garbage >> packed-refs"), false],
  ["tolerated disorder", `${sorted("$S refs/a")}; rm ${REF}`, true],
  ["odd bytes", packed(`printf "$S refs/tags/z\\351\\n" >> packed-refs`), true],
  ["different byte name", `echo $T > ${BYTE}; echo $S > ${REPLACED}; ${link(REF, BYTE)}`, false],
];

function fixture(t: TestContext, plan: boolean, worktree = false) {
  const fx = makeRepoFixture("## Orchestration\n- Repo-name: demo\n- Land: squash merge\n");
  const { dir, repo, assets, base, head } = fx;
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const [bin, work, out] = [join(dir, "bin"), join(dir, "work"), join(dir, "out")];
  for (const each of [bin, work, out]) mkdirSync(each);
  writeFileSync(assets, "  landing:\n    merge_queue: off\n", { flag: "a" });
  const calls = join(dir, "calls");
  const forge = github({ ...fx, bin, calls }, false, true);
  const env = { ...forge, AO_NO_DAEMON: "1", LANG: "C.UTF-8" };
  const root = worktree ? join(dir, "linked") : repo;
  if (worktree) git(repo, ["worktree", "add", "-q", "--detach", root, head]);
  const gitDir = join(repo, ".git");
  const [ledger, receipt] = [join(work, "ledger.jsonl"), join(out, "receipt")];
  const args = ["--repo", root, "--ledger", ledger, "--assets", assets, "--write-receipt", receipt];
  args.push("--target", TARGET, "--adapter", "github", "--ref", TARGET, "--risk", "low");
  if (plan) args.push("--plan-ref", "plan-x");
  else args.push("--repo-name", "demo", "--base", base, "--head", head);
  const ref = plan ? "plan-x" : TARGET;
  const local = { kind: "local", version: 1, namespace: "demo", local_id: ref };
  const common = { repo: "demo", ref, ...(plan ? { ref_identity: local } : {}) };
  const author = { event: "implementation", role: "implementer", model: "gpt-5.4", base, head };
  const rows = [
    { ...common, ...author },
    { ...cleanRow(ref, base, head, "r"), ...common },
  ];
  const tip = git(repo, ["commit-tree", `${base}^{tree}`, "-p", base, "-m", "other lane"]);
  const values = { S: base, T: tip };
  const kept = join(dir, "kept");
  fs.cpSync(gitDir, kept, { recursive: true, preserveTimestamps: true });
  const reset = () => {
    for (const name of [
      "config",
      "HEAD",
      "reftable",
      "refs",
      "packed-refs",
      "FETCH_HEAD",
      "moved",
      "d",
      "myref",
    ]) {
      rmSync(join(gitDir, name), { recursive: true, force: true });
      if (fs.existsSync(join(kept, name)))
        fs.cpSync(join(kept, name), join(gitDir, name), { recursive: true });
    }
    rmSync(work, { recursive: true });
    mkdirSync(work);
    writeFileSync(receipt, STALE);
    writeFileSync(ledger, rows.map((row) => JSON.stringify(row) + "\n").join(""));
  };
  const apply = (change: string) => {
    const options = { cwd: gitDir, encoding: "utf8", env: { ...env, ...values } } as const;
    const res = spawnSync("sh", ["-c", change], options);
    assert.equal(res.status, 0, res.stderr);
  };
  /** Python's answer, with `change` after its effect check. */
  const python = (change: string) => {
    const argv = ["-c", PYTHON, SCRIPTS, gitDir, change, ...args];
    const options = { cwd: root, encoding: "utf8", timeout: 40_000 } as const;
    const all = { ...env, ...values, AO_ENGINE: "python" };
    const res = spawnSync("python3", argv, { ...options, env: all });
    return { exitCode: res.status, stdout: res.stdout };
  };
  const resolves = () => {
    const peel = ["rev-parse", "--verify", "--quiet", "--end-of-options", REF + "^{commit}"];
    const res = spawnSync("git", ["-C", root, ...peel], { encoding: "utf8", env });
    return res.status === 0 && res.stdout.trim() === base;
  };
  const native = () => landCheckCmd(["land-check", ...args], { cwd: root, env });
  const written = () => readFileSync(receipt, "utf8") !== STALE;
  return {
    apply,
    base,
    config: join(gitDir, "config"),
    head,
    native,
    python,
    receipt,
    reset,
    resolves,
    root,
    work,
    written,
  };
}

/** The last reading of the Git configuration is under the locks, after the effect check; `onRead`
 * runs after each stat. */
function observed(t: TestContext, fx: ReturnType<typeof fixture>, onRead: (n: number) => void) {
  const { lstatSync, renameSync } = fs;
  let [reads, last] = [0, 0];
  const opened = t.mock.method(fs, "lstatSync", (...args: Parameters<typeof lstatSync>) => {
    const st = lstatSync(...args);
    if (args[0] === fx.config) onRead(++reads);
    return st;
  });
  const renamed = t.mock.method(fs, "renameSync", (...args: Parameters<typeof renameSync>) => {
    if (args[1] === fx.receipt) last = reads;
    renameSync(...args);
  });
  syncBuiltinESMExports();
  try {
    return { result: fx.native(), last };
  } finally {
    opened.mock.restore();
    renamed.mock.restore();
    syncBuiltinESMExports();
  }
}

const migrate = (operation: string) =>
  `git refs migrate --ref-format=reftable && ${operation} && sed -i 's/= reftable/= ref"table"/' config && mkdir -p ${ORIGIN} && echo $S > ${REF}`;
const matrix: typeof FORMS = [
  ...FORMS,
  [
    "shared main-worktree prefix",
    `${MOVE}; ${symref(REF, "main-worktree/" + ORIGIN + "/end")}`,
    false,
  ],
  ["odd unrelated packed entry", packed('echo "$S refs/tags/z.lock" >> packed-refs'), true],
  [
    "unrelated settings",
    "git config demo.refStorage other; git config demo.objectformat other",
    true,
  ],
  ["annotated tag", tagged("$S"), true],
  ["packed annotated tag", `${tagged("$S")}; ${PACK}`, true],
  ["tag pointing elsewhere", tagged("$T"), false],
  ["reftable with stale loose copy", migrate(`git update-ref -d ${REF}`), false],
  ["reftable moved", migrate(`git update-ref ${REF} $T`), false],
  ["reftable unchanged", migrate("true"), true],
  [
    "reftable plain deleted",
    `git refs migrate --ref-format=reftable && git update-ref -d ${REF}`,
    false,
  ],
  [
    "reftable plain moved",
    `git refs migrate --ref-format=reftable && git update-ref ${REF} $T`,
    false,
  ],
];

// The base vetoes changing the raw plan tip to a tag even if Git peels it to A.
// Preserve that refusal in this phase only. Both routes admit an existing tag.
for (const plan of [true, false])
  void test(`existing tracking forms ${plan ? "with" : "without"} a plan`, async (t) => {
    const fx = fixture(t, plan);
    for (const [name, change] of matrix) {
      if (
        ![
          "annotated tag",
          "packed annotated tag",
          "odd bytes",
          "unrelated settings",
          "linked directory",
          "odd unrelated packed entry",
          "5 symbolic refs",
        ].includes(name)
      )
        continue;
      await t.test(name, () => {
        fx.reset();
        fx.apply(change);
        const oracle = fx.python("true");
        const written = fx.written();
        fx.reset();
        fx.apply(change);
        const result = fx.native();
        assert.ok(result.status === "handled", JSON.stringify(result));
        assert.equal(result.exitCode, oracle.exitCode);
        assert.equal(fx.written(), written);
      });
    }
  });

void test("the plan rechecks Git after validating the effect", async (t) => {
  const fx = fixture(t, true);
  fx.reset();
  const { last } = observed(t, fx, () => undefined);
  assert.ok(last > 0 && fx.written());
  const migration = spawnSync("git", ["refs", "migrate", "-h"], {
    cwd: fx.root,
    encoding: "utf8",
  }).stdout.includes("ref-format");
  const supported = migration ? matrix : matrix.filter(([name]) => !name.startsWith("reftable"));
  for (const [name, change, resolves] of supported)
    await t.test(name, () => {
      fx.reset();
      const oracle = fx.python(change);
      assert.equal(fx.resolves(), resolves);
      assert.deepEqual([oracle.exitCode, fx.written()], [resolves ? 0 : 3, resolves]);
      fx.reset();
      let fired = false;
      const { result } = observed(t, fx, (n) => {
        if (n === last) {
          fx.apply(change);
          fired = true;
        }
      });
      assert.ok(fired);
      assert.equal(fx.resolves(), resolves);
      assert.ok(result.status === "handled", JSON.stringify(result));
      const tag = name === "annotated tag" || name === "packed annotated tag";
      assert.equal(fx.written(), resolves && !tag);
      assert.equal(result.exitCode, tag ? 3 : oracle.exitCode);
      if (!tag) assert.equal(result.stdout, oracle.stdout);
    });
});

void test("a plan in a linked checkout rechecks the common tracking ref", (t) => {
  const fx = fixture(t, true, true);
  fx.reset();
  const { last } = observed(t, fx, () => undefined);
  assert.ok(last > 0 && fx.written());
  fx.reset();
  const { result } = observed(t, fx, (n) => {
    if (n === last) fx.apply(chain(5));
  });
  assert.ok(result.status === "handled" && result.exitCode === 3);
  assert.ok(!fx.written());
});

void test("the direct path rechecks Git after validating the effect", async (t) => {
  const fx = fixture(t, false);
  fx.reset();
  const { last } = observed(t, fx, () => undefined);
  assert.ok(last > 0 && fx.written());
  const migration = spawnSync("git", ["refs", "migrate", "-h"], {
    cwd: fx.root,
    encoding: "utf8",
  }).stdout.includes("ref-format");
  const supported = migration ? matrix : matrix.filter(([name]) => !name.startsWith("reftable"));
  for (const [name, change, resolves] of supported)
    await t.test(name, () => {
      fx.reset();
      const oracle = fx.python(change);
      assert.equal(fx.resolves(), resolves);
      assert.deepEqual([oracle.exitCode, fx.written()], [resolves ? 0 : 3, resolves]);
      fx.reset();
      let fired = false;
      const { result } = observed(t, fx, (n) => {
        if (n === last) {
          fx.apply(change);
          fired = true;
        }
      });
      assert.ok(fired);
      assert.equal(fx.resolves(), resolves);
      assert.ok(result.status === "handled", JSON.stringify(result));
      assert.equal(fx.written(), resolves);
      assert.equal(result.exitCode, oracle.exitCode);
      assert.equal(result.stdout, oracle.stdout);
    });
});

void test("the direct path in a linked checkout rechecks the common tracking ref", (t) => {
  const fx = fixture(t, false, true);
  fx.reset();
  const { last } = observed(t, fx, () => undefined);
  assert.ok(last > 0 && fx.written());
  fx.reset();
  const { result } = observed(t, fx, (n) => {
    if (n === last) fx.apply(chain(5));
  });
  assert.ok(result.status === "handled" && result.exitCode === 3);
  assert.ok(!fx.written());
});

for (const [name, change] of [
  ["move A to B", `echo $T > ${REF}`],
  ["delete A", `git update-ref -d ${REF}`],
  ["retarget link to B", `echo $T > moved; ${link(REF, "$PWD/moved")}`],
] as const)
  void test(`the direct path holds on ${name} after gather before staging`, (t) => {
    const fx = fixture(t, false);
    fx.reset();
    const { openSync } = fs;
    let fired = false;
    const staged = t.mock.method(fs, "openSync", (...args: Parameters<typeof openSync>) => {
      if (!fired && String(args[0]).includes(".orch-") && args[1] === "wx") {
        fx.apply(change);
        fired = true;
      }
      return openSync(...args);
    });
    syncBuiltinESMExports();
    try {
      const result = fx.native();
      assert.ok(fired);
      assert.ok(result.status === "handled" && result.exitCode === 3, JSON.stringify(result));
      assert.ok(!fx.written());
    } finally {
      staged.mock.restore();
      syncBuiltinESMExports();
    }
  });

for (const [name, appear] of [
  ["absence persists", false],
  ["absence becomes A", true],
] as const)
  void test(`the direct path handles admitted absence: ${name}`, (t) => {
    const fx = makeRepoFixture("## Orchestration\n- Repo-name: demo\n- Land: squash merge\n");
    t.after(() => rmSync(fx.dir, { recursive: true, force: true }));
    const [bin, work, out, bare] = [
      join(fx.dir, "bin"),
      join(fx.dir, "work"),
      join(fx.dir, "out"),
      join(fx.dir, "origin.git"),
    ];
    for (const each of [bin, work, out]) mkdirSync(each);
    writeFileSync(fx.assets, "  landing:\n    merge_queue: off\n", { flag: "a" });
    const upClone = join(fx.dir, "up");
    git(fx.dir, ["clone", "-q", bare, upClone]);
    writeFileSync(
      join(upClone, "AGENTS.md"),
      '## Orchestration\n- Repo-name: demo\n- Land: squash merge\n- Merged-result check: ["true"]\n',
    );
    git(upClone, ["add", "AGENTS.md"]);
    git(upClone, ["commit", "-m", "upstream"]);
    const up2 = git(upClone, ["rev-parse", "HEAD"]);
    git(upClone, ["push", "-q", "origin", "HEAD:refs/heads/main"]);
    git(fx.repo, ["update-ref", "-d", REF]);
    writeFileSync(
      join(bin, "git"),
      `#!/bin/sh
case "$*" in
  *fetch*--no-write-fetch-head*origin*)
    PATH="\${PATH#*:}" exec git -C '${fx.repo}' fetch --no-write-fetch-head '${bare}' '${up2}';;
esac
PATH="\${PATH#*:}" exec git "$@"
`,
      { mode: 0o755 },
    );
    const calls = join(fx.dir, "calls");
    const env2 = {
      ...github({ ...fx, base: up2, bin, calls }, false, true),
      AO_NO_DAEMON: "1",
      LANG: "C.UTF-8",
    };
    const [ledger, receipt] = [join(work, "ledger.jsonl"), join(out, "receipt")];
    const args = [
      "--repo",
      fx.repo,
      "--ledger",
      ledger,
      "--assets",
      fx.assets,
      "--write-receipt",
      receipt,
      "--target",
      TARGET,
      "--adapter",
      "github",
      "--ref",
      TARGET,
      "--risk",
      "low",
      "--repo-name",
      "demo",
      "--base",
      fx.base,
      "--head",
      fx.head,
    ];
    const gitDir = join(fx.repo, ".git");
    const kept = join(fx.dir, "kept");
    fs.cpSync(gitDir, kept, { recursive: true, preserveTimestamps: true });
    const reset = () => {
      rmSync(gitDir, { recursive: true, force: true });
      fs.cpSync(kept, gitDir, { recursive: true, preserveTimestamps: true });
      rmSync(work, { recursive: true });
      mkdirSync(work);
      writeFileSync(receipt, STALE);
      writeFileSync(ledger, JSON.stringify(cleanRow(TARGET, fx.base, fx.head, "r")) + "\n");
    };
    const change = appear ? `echo ${up2} > ${REF}` : "true";
    reset();
    const py = spawnSync("python3", ["-c", PYTHON, SCRIPTS, gitDir, change, ...args], {
      cwd: fx.repo,
      encoding: "utf8",
      timeout: PROCESS_HANG_TIMEOUT_MS,
      env: { ...env2, AO_ENGINE: "python" },
    });
    assert.equal(py.status, appear ? 3 : 0, py.stdout + py.stderr);
    const pyWrote = readFileSync(receipt, "utf8") !== STALE;
    assert.equal(pyWrote, !appear);
    const runNative = (onConfig: (n: number) => void) => {
      const { lstatSync, renameSync } = fs;
      let [reads, last] = [0, 0];
      const opened = t.mock.method(fs, "lstatSync", (...a: Parameters<typeof lstatSync>) => {
        const st = lstatSync(...a);
        if (a[0] === join(gitDir, "config")) onConfig(++reads);
        return st;
      });
      const renamed = t.mock.method(fs, "renameSync", (...a: Parameters<typeof renameSync>) => {
        if (a[1] === receipt) last = reads;
        renameSync(...a);
      });
      syncBuiltinESMExports();
      try {
        return { result: landCheckCmd(["land-check", ...args], { cwd: fx.repo, env: env2 }), last };
      } finally {
        opened.mock.restore();
        renamed.mock.restore();
        syncBuiltinESMExports();
      }
    };
    reset();
    const { last } = runNative(() => undefined);
    assert.ok(last > 0 && readFileSync(receipt, "utf8") !== STALE);
    reset();
    let fired = false;
    const { result } = runNative((n) => {
      if (n === last) {
        if (appear) writeFileSync(join(gitDir, REF), up2 + "\n");
        fired = true;
      }
    });
    assert.ok(fired);
    assert.ok(result.status === "handled", JSON.stringify(result));
    assert.equal(result.exitCode, py.status, result.stdout);
    assert.equal(readFileSync(receipt, "utf8") !== STALE, pyWrote);
  });

for (const [name, change] of [
  ["origin/main moved", `git update-ref ${REF} $T`],
  ["origin/main deleted", `git update-ref -d ${REF}`],
] as const)
  void test(`an initial reftable repository never approves when ${name} after validation`, (t) => {
    const fx = fixture(t, false);
    const migration = spawnSync("git", ["refs", "migrate", "-h"], {
      cwd: fx.root,
      encoding: "utf8",
    }).stdout.includes("ref-format");
    if (!migration) return;
    fx.reset();
    fx.apply("git refs migrate --ref-format=reftable");
    const oracle = fx.python(change);
    assert.equal(oracle.exitCode, 3, oracle.stdout);
    assert.ok(!fx.written());
    fx.reset();
    fx.apply("git refs migrate --ref-format=reftable");
    const result = fx.native();
    assert.equal(result.status, "defer", JSON.stringify(result));
    assert.ok(!fx.written());
  });
