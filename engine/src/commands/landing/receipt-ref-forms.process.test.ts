import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs, { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";

import { trackingRef } from "../review/entry-e1.ts";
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
const packedOnly = (header: string) => `printf '${header}\\n%s\\n' "${entry}" > packed-refs`;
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
  ["8 symbolic refs", chain(8), false],
  ["4 links to refs", chain(4, link), true],
  ["5 links to refs", chain(5, link), false],
  ["a symbolic ref to itself", packed(symref(REF, REF)), false],
  ["a loop of two", `${symref(REF, `${ORIGIN}/b`)}; ${symref(`${ORIGIN}/b`, REF)}`, false],
  ["a symbolic ref to nothing", packed(symref(REF, `${ORIGIN}/none`)), false],
  [
    "a symbolic ref to an invalid name",
    `${MOVE}.lock; ${symref(REF, `${ORIGIN}/end.lock`)}`,
    false,
  ],
  ["a symbolic ref out of refs", symref(REF, "refs/../HEAD"), false],
  ["a symbolic ref to a pseudo-ref", `echo $S > FETCH_HEAD; ${symref(REF, "FETCH_HEAD")}`, true],
  [
    "a symbolic ref with other spacing",
    `${MOVE}; ${write(`ref:\\t ${ORIGIN}/end \\r\\n\\n`)}`,
    true,
  ],
  ["a linked file", `mv ${REF} moved; ${link(REF, "$PWD/moved")}`, true],
  ["a linked file with another tip", `echo $T > moved; ${link(REF, "$PWD/moved")}`, false],
  ["a linked directory", `mv ${ORIGIN} moved; ${link(ORIGIN, "$PWD/moved")}`, true],
  ["a dangling link over the packed tip", packed(link(REF, "$PWD/none")), false],
  ["a link to a directory over the packed tip", packed(`mkdir d; ${link(REF, "$PWD/d")}`), false],
  ["a file for a directory", packed(`rm -rf ${ORIGIN}; echo x > ${ORIGIN}`), false],
  [
    "a dangling directory link and a packed tip",
    packed(`rm -rf ${ORIGIN}; ${link(ORIGIN, "$PWD/none")}`),
    true,
  ],
  ["an empty directory and a packed tip", packed(`mkdir -p ${REF}`), true],
  [
    "a linked packed-refs",
    packed(`mv packed-refs moved; ${link("packed-refs", "$PWD/moved")}`),
    true,
  ],
  ["packed refs without a header", packed("sed -i 1d packed-refs"), true],
  ["packed refs with an unknown header", packed(`sed -i '1s/.*/# other/' packed-refs`), false],
  ["packed refs with a broken line", packed("echo garbage >> packed-refs"), false],
  [
    "packed refs cut at the end",
    packed(`printf '%s' "$(cat packed-refs)" > p; mv p packed-refs`),
    false,
  ],
  [
    "packed refs out of their claimed order",
    `(echo "# pack-refs with: sorted "; echo "${entry}"; for i in 1 2 3 4; do echo "$S refs/a$i"; done) > packed-refs; rm ${REF}`,
    false,
  ],
  [
    "packed refs that claim no order",
    `(echo "# pack-refs with: peeled "; echo "${entry}"; echo "$S refs/a") > packed-refs; rm ${REF}`,
    true,
  ],
  [
    "a packed name that is not UTF-8",
    packed(`printf "$S refs/tags/z\\351\\n" >> packed-refs`),
    true,
  ],
  ["an uppercase tip", `echo $S | tr a-f A-F > ${REF}`, true],
  ["a tip with text after a space", `echo "$S text" > ${REF}`, true],
  ["a tip with text glued to it", `echo "$S"x > ${REF}`, false],
  ["a tip after a space", `echo " $S" > ${REF}`, false],
  ["a short tip", `echo $S | cut -c1-12 > ${REF}`, false],
  ["a 64-digit tip", `echo $S$S | cut -c1-64 > ${REF}`, false],
  ["an empty file", `: > ${REF}`, false],
  ["a tip before a byte that is not UTF-8", write("$S \\351"), true],
  ["a tip before a NUL", write("$S\\0text"), true],
  // What stops Git when it lists the packed refs also counts beside a loose tip.
  [
    "packed refs with no space after the header",
    `${packedOnly("# pack-refs with:")}; rm ${REF}`,
    false,
  ],
  [
    "packed refs with no space after the header, beside a loose tip",
    packedOnly("# pack-refs with:"),
    false,
  ],
  ["packed refs with tabs in the header", packedOnly("# pack-refs with:\\tsorted\\t"), false],
  ["packed refs with only a broken line, beside a loose tip", "echo garbage > packed-refs", false],
  ["a wrong packed name beside a loose tip", `echo "$S refs/a..b" > packed-refs`, true],
  ["a longer packed id", `(echo "$S$S refs/a"; echo "${entry}") > packed-refs; rm ${REF}`, true],
  // Git reads a file that claims an order by halves, and only finds what its path meets.
  ["a harmless wrong packed order", `${sorted("$S refs/a")}; rm ${REF}`, true],
  [
    "a harmless wrong packed order with another tip",
    `${sorted("$S refs/a").replace("$S", "$T")}; rm ${REF}`,
    false,
  ],
  [
    "a broken packed line that Git does not meet",
    `${sorted("$S refs/tags/a\\nx\\n$S refs/z")}`,
    true,
  ],
  // A link to `refs/...` is a symbolic ref: what the file system finds there does not count.
  [
    "a link to a ref of the worktree",
    `mkdir -p refs/worktree; echo $S > refs/worktree/x; ${link(REF, "refs/worktree/x")}`,
    true,
  ],
  [
    "a link to a file that is not the ref",
    `mkdir -p ${ORIGIN}/refs/worktree; echo $S > ${ORIGIN}/refs/worktree/x; ${link(REF, "refs/worktree/x")}`,
    false,
  ],
  [
    "a link to a ref with a directory at its path",
    `mkdir -p ${ORIGIN}/refs/heads/d; echo $S > refs/heads/d; ${link(REF, "refs/heads/d")}`,
    true,
  ],
  [
    "a link to no ref with a directory at its path",
    `mkdir -p ${ORIGIN}/refs/heads/d; ${link(REF, "refs/heads/d")}`,
    false,
  ],
  [
    "a link to a name that is not UTF-8",
    `echo $S > ${BYTE}; echo $T > ${REPLACED}; ${link(REF, BYTE)}`,
    true,
  ],
  [
    "a link to a name that is not UTF-8 and has another tip",
    `echo $T > ${BYTE}; echo $S > ${REPLACED}; ${link(REF, BYTE)}`,
    false,
  ],
  [
    "a link to a missing name that is not UTF-8",
    `echo $S > ${REPLACED}; ${link(REF, BYTE)}`,
    false,
  ],
  ["a symbolic ref to a name that is not UTF-8", `echo $S > ${BYTE}; ${symref(REF, BYTE)}`, true],
  ...["refs/worktree/x", "refs/bisect/x", "main-worktree/refs/worktree/x", "myref"].flatMap(
    (name): typeof FORMS => {
      const to = (tip: string) =>
        `mkdir -p refs/worktree refs/bisect; echo ${tip} > ${name.replace("main-worktree/", "")}; ${symref(REF, name)}`;
      return [
        [`a symbolic ref to ${name}`, to("$S"), true],
        [`a symbolic ref to ${name} with another tip`, to("$T"), false],
      ];
    },
  ),
  ["a symbolic ref to HEAD", symref(REF, "HEAD"), false],
  ["a symbolic ref before a NUL", `echo $S > refs/x; ${write("ref: refs/x\\0text")}`, true],
  [
    "a symbolic ref before a space and a NUL",
    `echo $S > refs/x; ${write("ref: refs/x \\0")}`,
    false,
  ],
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
    for (const name of ["refs", "packed-refs", "FETCH_HEAD", "moved", "d", "myref"]) {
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
    native,
    python,
    receipt,
    reset,
    resolves,
    root,
    written,
  };
}

/** The last reading of the Git configuration is under the locks, after the effect check; `onRead`
 * runs before each one. */
function observed(t: TestContext, fx: ReturnType<typeof fixture>, onRead: (n: number) => void) {
  const { openSync, renameSync } = fs;
  let [reads, last] = [0, 0];
  const opened = t.mock.method(fs, "openSync", (...args: Parameters<typeof openSync>) => {
    if (args[0] === fx.config) onRead(++reads);
    return openSync(...args);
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

for (const plan of [false, true]) {
  const route = plan ? "with a plan" : "without a plan";
  void test(`a receipt ${route} is written only while Git resolves the target ref`, async (t) => {
    const fx = fixture(t, plan);
    fx.reset();
    const { last } = observed(t, fx, () => undefined);
    assert.ok(last > 0 && fx.written());
    // With a plan, a tag that lands under the locks holds, as it always has.
    const forms: typeof FORMS = [
      ...FORMS,
      ...(plan ? [] : ([["an annotated tag", tagged("$S"), true]] as const)),
      ["an annotated tag of another commit", tagged("$T"), false],
    ];
    for (const [name, change, resolved] of forms)
      await t.test(name, () => {
        fx.reset();
        const expected = fx.python(change);
        assert.equal(fx.resolves(), resolved);
        assert.deepEqual([expected.exitCode, fx.written()], [resolved ? 0 : 3, resolved]);
        fx.reset();
        const { result } = observed(t, fx, (n) => {
          if (n === last) fx.apply(change);
        });
        assert.equal(fx.resolves(), resolved);
        assert.ok(result.status === "handled", JSON.stringify(result));
        assert.equal(fx.written(), resolved);
        assert.deepEqual({ exitCode: result.exitCode, stdout: result.stdout }, expected);
      });
  });

  void test(`a receipt ${route} keeps its answer for a ref Git resolves from the start`, async (t) => {
    const fx = fixture(t, plan);
    const forms: typeof FORMS = [
      ...FORMS,
      ["an annotated tag", tagged("$S"), true],
      ["a packed annotated tag", `${tagged("$S")}; ${PACK}`, true],
    ];
    for (const [name, change, resolved] of forms)
      await t.test(name, () => {
        fx.reset();
        fx.apply(change);
        const expected = fx.python("true");
        writeFileSync(fx.receipt, STALE);
        const result = fx.native();
        if (!resolved) {
          // A broken packed-refs stops the admission before the decision, which then belongs to Python.
          const early = plan && name.startsWith("packed refs") && !name.includes("order");
          assert.equal(result.status === "defer" ? "defer" : result.exitCode, early ? "defer" : 3);
          assert.ok(!fx.written());
          return;
        }
        assert.deepEqual([expected.exitCode, fx.written()], [0, true], JSON.stringify(result));
        assert.ok(result.status === "handled");
        assert.equal(result.stdout, expected.stdout);
      });
  });
}

void test("a linked worktree reads the refs of its repository", (t) => {
  const fx = fixture(t, false, true);
  fx.reset();
  assert.equal(trackingRef(fx.root, REF), fx.base);
  for (const name of ["refs/worktree/x", "refs/bisect/x", "MY-REF", "FETCH_HEAD"]) {
    const own = `worktrees/linked/${name}`;
    const tips = (mine: string, main: string) =>
      `mkdir -p $(dirname ${own}) $(dirname ${name}); echo ${mine} > ${own}; echo ${main} > ${name}`;
    fx.apply(`${tips("$S", "$T")}; ${symref(REF, name)}`);
    assert.equal(trackingRef(fx.root, REF), fx.base, name);
    assert.ok(fx.resolves(), name);
    fx.apply(symref(REF, `main-worktree/${name}`));
    assert.notEqual(trackingRef(fx.root, REF), fx.base, name);
    assert.ok(!fx.resolves(), name);
    fx.apply(symref(REF, own));
    assert.equal(trackingRef(fx.root, REF), fx.base, own);
    assert.ok(fx.resolves(), own);
  }
  fx.apply(chain(5));
  assert.throws(() => trackingRef(fx.root, REF));
});

void test("the ref reader follows the format of the repository", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ref-format-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const make = (name: string, option: string) => {
    const root = join(dir, name);
    git(dir, ["init", "-q", option, root]);
    git(root, ["commit", "-q", "--allow-empty", "-m", "one"]);
    git(root, ["update-ref", REF, "HEAD"]);
    return { root, tip: git(root, ["rev-parse", "HEAD"]) };
  };
  const { root, tip } = make("sha256", "--object-format=sha256");
  const loose = join(root, ".git", REF);
  const packedRefs = join(root, ".git/packed-refs");
  assert.equal(trackingRef(root, REF), tip);
  const short = "a".repeat(40);
  for (const line of [`${short} refs/a`, `${short} refs/z`]) {
    writeFileSync(packedRefs, `${line}\n${tip} ${REF}\n`);
    assert.throws(() => git(root, ["rev-parse", REF]));
    assert.throws(() => trackingRef(root, REF), line);
  }
  writeFileSync(packedRefs, `${tip} ${REF}\n`);
  writeFileSync(loose, short + "\n");
  assert.throws(() => trackingRef(root, REF));
  rmSync(loose);
  assert.equal(trackingRef(root, REF), tip);
  const table = make("reftable", "--ref-format=reftable");
  mkdirSync(join(table.root, ".git", ORIGIN), { recursive: true });
  writeFileSync(join(table.root, ".git", REF), table.tip + "\n");
  assert.throws(() => trackingRef(table.root, REF));
});

void test("the ref reader answers as Git or refuses", async (t) => {
  const fx = fixture(t, false);
  for (const [name, change, resolved] of FORMS)
    await t.test(name, () => {
      fx.reset();
      fx.apply(change);
      let tip: string | undefined;
      try {
        tip = trackingRef(fx.root, REF);
      } catch {
        tip = undefined;
      }
      assert.equal(tip === fx.base, resolved, String(tip));
    });
});
