import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs, { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";

import { tryLockDb } from "../shared/lock-db.ts";
import { landCheckCmd } from "./entry-p9b.ts";
import { LANDING_RECHECK_ATTEMPTS } from "./forge/recheck.ts";
import { cleanRow, git, github, makeRepoFixture } from "./node-compositor-fixture.test.ts";

const SCRIPTS = resolve(import.meta.dirname, "../../../../skills/agent-orchestration/scripts");
const REF = "refs/remotes/origin/main";
const TARGET = "github.com/org/demo#7";
const STALE = "existing";

const PYTHON = `import os, subprocess, sys
scripts, repo, update, before = sys.argv[1:5]
sys.path.insert(0, scripts)
import orch
admission = orch._sibling_module("orch_identity_admission")
validate = admission.validate_effect
def fetch(core):
    if before:
        subprocess.run(["sh", "-c", before], check=True)
    validate(core)
    if update:
        subprocess.run(["git", "-C", repo, "update-ref", *update.split(" ")], check=True)
admission.validate_effect = fetch
sys.argv = [os.path.join(scripts, "orch.py"), "land-check", *sys.argv[5:]]
sys.exit(orch.main())
`;

function fixture(t: TestContext, { suite = false } = {}) {
  const script = join(mkdtempSync(join(process.env["TMPDIR"] ?? "/tmp", "suite-")), "suite");
  t.after(() => rmSync(dirname(script), { recursive: true, force: true }));
  const merged = suite ? `- Merged-result check: ["${script}"]\n` : "";
  const policy = "## Orchestration\n- Repo-name: demo\n- Land: squash merge\n" + merged;
  const fx = makeRepoFixture(policy);
  const onSuite = (command: string) =>
    writeFileSync(script, `#!/bin/sh\necho run >> '${script}.runs'\n${command}\n`, { mode: 0o755 });
  onSuite("");
  const { dir, repo, assets, base, head } = fx;
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const [bin, work, out] = [join(dir, "bin"), join(dir, "work"), join(dir, "out")];
  mkdirSync(bin);
  writeFileSync(assets, "  landing:\n    merge_queue: off\n", { flag: "a" });
  const calls = join(dir, "calls");
  const tip = git(repo, ["commit-tree", `${base}^{tree}`, "-p", base, "-m", "other lane"]);
  // Only a target ahead of the reviewed base runs the merged-result check.
  const target = suite ? tip : base;
  const env = {
    ...github({ ...fx, base: target, bin, calls }, false, true),
    AO_NO_DAEMON: "1",
    LANG: "C.UTF-8",
  };
  const [ledger, receipt] = [join(work, "ledger.jsonl"), join(out, "receipt")];
  const args = ["--repo", repo, "--ledger", ledger, "--assets", assets, "--write-receipt", receipt];
  args.push("--target", TARGET, "--adapter", "github");
  args.push("--ref", TARGET);
  args.push("--repo-name", "demo", "--risk", "high", "--base", base, "--head", head);
  const common = { repo: "demo", ref: TARGET };
  const author = { event: "implementation", role: "implementer", model: "gpt-5.4", base, head };
  const review = { ...cleanRow(TARGET, base, head, "r"), ...common };
  const rows = [{ ...common, ...author }, review];
  assert.equal(git(repo, ["merge-base", head, tip]), base);
  const reset = () => {
    for (const each of [work, out]) {
      rmSync(each, { recursive: true, force: true });
      mkdirSync(each);
    }
    git(repo, ["update-ref", REF, target]);
    rmSync(`${script}.runs`, { force: true });
    writeFileSync(receipt, STALE);
    writeFileSync(ledger, rows.map((row) => JSON.stringify(row) + "\n").join(""));
  };
  const python = (update: string, before = "") => {
    const argv = ["-c", PYTHON, SCRIPTS, repo, update, before, ...args];
    const options = { cwd: repo, encoding: "utf8", timeout: 40_000 } as const;
    const res = spawnSync("python3", argv, { ...options, env: { ...env, AO_ENGINE: "python" } });
    return { exitCode: res.status, stdout: res.stdout, stderr: res.stderr };
  };
  const native = () => landCheckCmd(["land-check", ...args], { cwd: repo, env });
  const suites = () => readFileSync(`${script}.runs`, "utf8").split("\n").length - 1;
  const home = fx.env["HOME"] ?? "";
  /** Saves the checkout, the home and the assets; the answer puts them back. */
  const keepInputs = () => {
    const kept = join(dir, "kept");
    const paths = [repo, home, dirname(assets)];
    paths.forEach((path, i) => fs.cpSync(path, join(kept, String(i)), { recursive: true }));
    return () =>
      paths.forEach((path, i) => {
        rmSync(path, { recursive: true });
        fs.cpSync(join(kept, String(i)), path, { recursive: true });
      });
  };
  const config = join(repo, ".git/config");
  const paths = { assets, config, dir, home, ledger, receipt, repo };
  return { ...paths, base, keepInputs, native, onSuite, python, reset, review, suites, tip };
}

function observeConfigBeforeRename<T>(
  t: TestContext,
  fx: ReturnType<typeof fixture>,
  onRead: (n: number) => void,
  run: () => T,
) {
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
    return { result: run(), last };
  } finally {
    opened.mock.restore();
    renamed.mock.restore();
    syncBuiltinESMExports();
  }
}

for (const change of ["moves", "is deleted"])
  void test(`no receipt when the target ref ${change} after the effect check`, (t) => {
    const fx = fixture(t);
    const update = change === "moves" ? `${REF} ${fx.tip}` : `-d ${REF}`;
    const message = `${REF} changed before writing the landing receipt`;
    const held = (result: { exitCode: number | null; stdout: string }) => {
      const receiptWritten = readFileSync(fx.receipt, "utf8") !== STALE;
      const { exitCode } = result;
      assert.deepEqual({ exitCode, receiptWritten }, { exitCode: 3, receiptWritten: false });
      assert.ok(result.stdout.includes("action: hold landing"), result.stdout);
      assert.ok(result.stdout.includes("land-check"), result.stdout);
      assert.ok(result.stdout.includes(message), result.stdout);
    };

    fx.reset();
    const admitted = fx.python("");
    assert.equal(admitted.exitCode, 0, admitted.stdout + admitted.stderr);
    fx.reset();
    const expected = fx.python(update);
    held(expected);

    fx.reset();
    const clean = observeConfigBeforeRename(t, fx, () => undefined, fx.native);
    assert.deepEqual(clean.result, { status: "handled", ...admitted });
    assert.ok(clean.last > 0);
    assert.notEqual(readFileSync(fx.receipt, "utf8"), STALE);

    fx.reset();
    let moved = false;
    const fetch = (n: number) => {
      if (n !== clean.last) return;
      git(fx.repo, ["update-ref", ...update.split(" ")]);
      moved = true;
    };
    const { result } = observeConfigBeforeRename(t, fx, fetch, fx.native);
    assert.ok(moved);
    assert.ok(result.status === "handled", JSON.stringify(result));
    held(result);
    assert.deepEqual(result, { status: "handled", ...expected });
  });

/** Runs `change` before an admission read of the assets, each time both publication locks are held. */
function changeUnderLocks<T>(
  t: TestContext,
  fx: ReturnType<typeof fixture>,
  change: (pass: number) => void,
  run: () => T,
) {
  const { readFileSync: readFile } = fs;
  let passes = 0;
  const reads = t.mock.method(fs, "readFileSync", (...args: Parameters<typeof readFile>) => {
    if (args[0] === fx.assets) {
      const held = [".reviews.lock.sqlite", ".write.lock.sqlite"].every((suffix) => {
        const lock = tryLockDb(fx.ledger + suffix);
        lock?.release();
        return lock === undefined;
      });
      if (held) change(++passes);
    }
    return readFile(...args);
  });
  syncBuiltinESMExports();
  try {
    return { result: run(), passes };
  } finally {
    reads.mock.restore();
    syncBuiltinESMExports();
  }
}

type Fixture = ReturnType<typeof fixture>;
const unrelated = (n: number) =>
  JSON.stringify({ event: "complete", repo: "elsewhere", ref: `other-${n + 100}`, outcome: "ok" }) +
  "\n";
const findings = (fx: Fixture) =>
  JSON.stringify({ ...fx.review, result: "findings", run_id: "late" }) + "\n";

for (const count of [1, 2])
  void test(`${count} unrelated rows during publication repeat only its preparation`, (t) => {
    const fx = fixture(t, { suite: true });
    fx.reset();
    const expected = fx.native();
    assert.ok(expected.status === "handled" && expected.exitCode === 0, JSON.stringify(expected));
    const receipt = readFileSync(fx.receipt, "utf8");
    fx.reset();
    const append = (n: number) => {
      if (n <= count) fs.appendFileSync(fx.ledger, unrelated(n));
    };
    const { result, passes } = changeUnderLocks(t, fx, append, fx.native);
    assert.deepEqual(result, expected);
    assert.equal(readFileSync(fx.receipt, "utf8"), receipt);
    assert.equal(passes, count + 1);
    assert.equal(fx.suites(), 1);
  });

void test("an unrelated row written while land-check decides does not repeat the decision", (t) => {
  const fx = fixture(t, { suite: true });
  fx.onSuite(`printf '%s' '${unrelated(1)}' >> '${fx.ledger}'`);
  fx.reset();
  const expected = fx.python("");
  assert.equal(expected.exitCode, 0, expected.stdout + expected.stderr);
  assert.equal(fx.suites(), 1);
  const receipt = readFileSync(fx.receipt, "utf8");
  fx.reset();
  assert.deepEqual(fx.native(), { status: "handled", ...expected });
  assert.equal(readFileSync(fx.receipt, "utf8"), receipt);
  assert.equal(fx.suites(), 1);
});

void test("a check that logs a row for this item in every run repeats the decision once", (t) => {
  const fx = fixture(t, { suite: true });
  const row = JSON.stringify({ event: "friction", repo: "demo", ref: TARGET, note: "slow" });
  fx.onSuite(`printf '%s\\n' '${row}' >> '${fx.ledger}'`);
  fx.reset();
  const expected = fx.python("");
  assert.equal(expected.exitCode, 0, expected.stdout + expected.stderr);
  const receipt = readFileSync(fx.receipt, "utf8");
  fx.reset();
  assert.deepEqual(fx.native(), { status: "handled", ...expected });
  assert.equal(readFileSync(fx.receipt, "utf8"), receipt);
  assert.equal(fx.suites(), 1);
});

void test("unrelated rows in every pass hold after a bounded number of passes", (t) => {
  const fx = fixture(t);
  fx.reset();
  const append = (n: number) => fs.appendFileSync(fx.ledger, unrelated(n));
  const { result, passes } = changeUnderLocks(t, fx, append, fx.native);
  assert.ok(result.status === "handled" && result.exitCode === 3, JSON.stringify(result));
  assert.ok(result.stdout.includes("changed continuously"), result.stdout);
  assert.equal(passes, LANDING_RECHECK_ATTEMPTS);
  assert.equal(readFileSync(fx.receipt, "utf8"), STALE);
});

for (const [name, change] of [
  ["a findings row", (fx: Fixture) => fs.appendFileSync(fx.ledger, findings(fx))],
  [
    "an unrelated row, then a findings row",
    (fx: Fixture, n: number) => fs.appendFileSync(fx.ledger, n === 1 ? unrelated(n) : findings(fx)),
  ],
  ["a ledger without reviews", (fx: Fixture) => writeFileSync(fx.ledger, "")],
] as const)
  void test(`${name} during publication still invalidates the decision`, (t) => {
    const fx = fixture(t);
    fx.reset();
    const { result } = changeUnderLocks(t, fx, (n) => change(fx, n), fx.native);
    assert.ok(result.status === "handled" && result.exitCode === 3, JSON.stringify(result));
    assert.equal(readFileSync(fx.receipt, "utf8"), STALE);
  });

for (const [name, exitCode, change] of [
  ["the same commit", 0, () => undefined],
  [
    "the same commit and another branch checked out",
    3,
    (fx: Fixture) => git(fx.repo, ["symbolic-ref", "HEAD", "refs/heads/main"]),
  ],
  [
    "the same commit and a findings row",
    3,
    (fx: Fixture) => fs.appendFileSync(fx.ledger, findings(fx)),
  ],
  ["another commit", 3, () => undefined],
] as const)
  void test(`a target ref that becomes a tag of ${name} during publication answers ${exitCode}`, (t) => {
    const fx = fixture(t);
    // The effect check reads the target ref too when it is the default branch.
    git(fx.repo, ["symbolic-ref", "refs/remotes/origin/HEAD", REF]);
    fx.reset();
    const expected = fx.native();
    const receipt = readFileSync(fx.receipt, "utf8");
    assert.notEqual(receipt, STALE);
    fx.reset();
    const commit = name === "another commit" ? fx.tip : git(fx.repo, ["rev-parse", REF]);
    git(fx.repo, ["tag", "-a", "-m", "t", "t", commit]);
    const { result } = changeUnderLocks(
      t,
      fx,
      (n) => {
        if (n > 1) return;
        git(fx.repo, ["update-ref", REF, "refs/tags/t"]);
        change(fx);
      },
      fx.native,
    );
    assert.ok(result.status === "handled" && result.exitCode === exitCode, JSON.stringify(result));
    if (exitCode === 0) assert.deepEqual(result, expected);
    assert.equal(readFileSync(fx.receipt, "utf8"), exitCode === 0 ? receipt : STALE);
  });

const sh = (path: string, line: string) => `printf -- '${line}\\n' >> '${path}'`;
const INPUTS: readonly (readonly [string, number, (fx: Fixture) => string])[] = [
  ["the assets stamp", 0, (fx) => sh(fx.assets, "updated: 2027-01-01")],
  ["an assets comment", 0, (fx) => sh(fx.assets, "# note")],
  ["the assets follow-ups", 0, (fx) => sh(fx.assets, "followups: []")],
  ["a new global Git config", 0, (fx) => sh(join(fx.home, ".gitconfig"), "[user]\\nname = x")],
  ["the assets policy", 3, (fx) => sh(fx.assets, "aliases:\\n  demo: other")],
  ["AGENTS.md", 3, (fx) => sh(join(fx.repo, "AGENTS.md"), "- Queue: required")],
  [
    "the orchestration file",
    3,
    ({ repo }) =>
      `mkdir '${repo}/.agents'; ${sh(join(repo, ".agents/orchestration.md"), "- Queue: required")}`,
  ],
  ["HEAD", 3, (fx) => `git -C '${fx.repo}' symbolic-ref HEAD refs/heads/main`],
  ["the checked out branch", 3, (fx) => `git -C '${fx.repo}' update-ref refs/heads/feat ${fx.tip}`],
  ["the remote", 3, (fx) => `git -C '${fx.repo}' remote set-url origin https://example.com/o/r`],
  ["the worktree config", 3, (fx) => sh(join(fx.repo, ".git/config.worktree"), "[core]")],
  ["the packed refs", 3, (fx) => `git -C '${fx.repo}' pack-refs --all --no-prune`],
];
for (const [name, exitCode, change] of INPUTS)
  void test(`publication answers ${exitCode} as Python under the locks after a change to ${name}`, (t) => {
    const fx = fixture(t);
    const command = change(fx);
    fx.reset();
    const undo = fx.keepInputs();
    const expected = fx.python("", command);
    assert.equal(expected.exitCode, exitCode, expected.stdout + expected.stderr);
    undo();
    fx.reset();
    const edit = (n: number) => {
      if (n === 1) assert.equal(spawnSync("sh", ["-c", command]).status, 0);
    };
    const { result, passes } = changeUnderLocks(t, fx, edit, fx.native);
    assert.deepEqual(result, { status: "handled", ...expected });
    assert.equal(passes, 1);
    assert.equal(readFileSync(fx.receipt, "utf8") === STALE, exitCode === 3);
  });

for (const [name, exitCode, change] of INPUTS.filter((input) => input[1] === 0))
  void test(`publication answers as Python after a change to ${name} while land-check decides`, (t) => {
    const fx = fixture(t, { suite: true });
    fx.onSuite(change(fx));
    fx.reset();
    const undo = fx.keepInputs();
    const expected = fx.python("");
    assert.equal(expected.exitCode, exitCode, expected.stdout + expected.stderr);
    const receipt = readFileSync(fx.receipt, "utf8");
    undo();
    fx.reset();
    assert.deepEqual(fx.native(), { status: "handled", ...expected });
    assert.equal(readFileSync(fx.receipt, "utf8"), receipt);
    assert.equal(fx.suites(), 1);
  });

/** Moves `.git/<path>` out of the repository and leaves a link to it. */
function moveOut(fx: Fixture, path: string): { link: string; moved: string } {
  const [link, moved] = [join(fx.repo, ".git", path), join(fx.dir, "moved")];
  fs.renameSync(link, moved);
  fs.symlinkSync(moved, link);
  return { link, moved };
}
const LINKS: readonly (readonly [string, (fx: Fixture) => { link: string; moved: string }])[] = [
  ["refs/remotes", (fx) => moveOut(fx, "refs/remotes")],
  ["refs/remotes/origin", (fx) => moveOut(fx, "refs/remotes/origin")],
  [
    "a chain to refs/remotes",
    (fx) => {
      const { link, moved } = moveOut(fx, "refs/remotes");
      const middle = join(fx.dir, "middle");
      fs.symlinkSync(moved, middle);
      rmSync(link);
      fs.symlinkSync(middle, link);
      return { link: middle, moved };
    },
  ],
  ["the ref file", (fx) => moveOut(fx, REF)],
  [
    "packed-refs",
    (fx) => {
      git(fx.repo, ["pack-refs", "--all"]);
      return moveOut(fx, "packed-refs");
    },
  ],
  [
    "the ref as a symbolic link to another ref",
    (fx) => {
      const [link, moved] = [
        join(fx.repo, ".git", REF),
        join(fx.repo, ".git/refs/remotes/origin/real"),
      ];
      fs.renameSync(link, moved);
      fs.symlinkSync("refs/remotes/origin/real", link);
      return { link, moved };
    },
  ],
];
for (const [name, place] of LINKS)
  void test(`a linked tracking ref publishes as Python, and holds once it moves: ${name}`, (t) => {
    const fx = fixture(t);
    fx.reset();
    const { link, moved } = place(fx);
    const expected = fx.python("");
    assert.equal(expected.exitCode, 0, expected.stdout + expected.stderr);
    const receipt = readFileSync(fx.receipt, "utf8");
    writeFileSync(fx.receipt, STALE);
    const clean = observeConfigBeforeRename(t, fx, () => undefined, fx.native);
    assert.deepEqual(clean.result, { status: "handled", ...expected });
    assert.equal(readFileSync(fx.receipt, "utf8"), receipt);

    const changed = (change: () => void) => {
      writeFileSync(fx.receipt, STALE);
      const onRead = (n: number) => {
        if (n === clean.last) change();
      };
      return observeConfigBeforeRename(t, fx, onRead, fx.native).result;
    };
    const held = (change: () => void) => {
      const result = changed(change);
      assert.ok(result.status === "handled" && result.exitCode === 3, JSON.stringify(result));
      assert.ok(result.stdout.includes(REF + " changed before writing"), result.stdout);
      assert.equal(readFileSync(fx.receipt, "utf8"), STALE);
    };
    const tipFile = fs.statSync(moved).isDirectory()
      ? join(moved, name.endsWith("origin") ? "main" : "origin/main")
      : moved;
    const before = readFileSync(tipFile, "utf8");
    held(() => writeFileSync(tipFile, before.replaceAll(fx.base, fx.tip)));
    writeFileSync(tipFile, before);
    const copy = moved + "-copy";
    const inRefs = fs.readlinkSync(link).startsWith("refs/");
    const retarget = () => {
      rmSync(link);
      fs.symlinkSync(inRefs ? "refs/remotes/origin/real-copy" : copy, link);
    };
    fs.cpSync(moved, copy, { recursive: true });
    const original = fs.readlinkSync(link);
    assert.deepEqual(changed(retarget), { status: "handled", ...expected });
    assert.equal(readFileSync(fx.receipt, "utf8"), receipt);
    rmSync(link);
    fs.symlinkSync(original, link);
    writeFileSync(tipFile.replace(moved, copy), before.replaceAll(fx.base, fx.tip));
    held(retarget);
  });

void test("packed refs above 8 MiB, the default limit of a watched file, still publish", (t) => {
  const fx = fixture(t);
  fx.reset();
  git(fx.repo, ["pack-refs", "--all"]);
  const line = (n: number) =>
    `${fx.base} refs/tags/${"t".repeat(150)}${String(n).padStart(6, "0")}\n`;
  const tags = Array.from({ length: 45_000 }, (_, n) => line(n)).join("");
  assert.ok(tags.length > 8 * 1024 * 1024);
  fs.appendFileSync(join(fx.repo, ".git/packed-refs"), tags);
  const expected = fx.python("");
  assert.equal(expected.exitCode, 0, expected.stdout + expected.stderr);
  assert.deepEqual(fx.native(), { status: "handled", ...expected });
});

void test("a packed tracking ref cannot gain a different loose tip during publication", (t) => {
  const fx = fixture(t);
  fx.reset();
  git(fx.repo, ["pack-refs", "--all"]);
  const expected = fx.python("");
  assert.equal(expected.exitCode, 0);
  const receipt = readFileSync(fx.receipt, "utf8");
  const clean = observeConfigBeforeRename(t, fx, () => undefined, fx.native);
  assert.deepEqual(clean.result, { status: "handled", ...expected });
  assert.equal(readFileSync(fx.receipt, "utf8"), receipt);
  writeFileSync(fx.receipt, STALE);
  const { result } = observeConfigBeforeRename(
    t,
    fx,
    (n) => {
      if (n === clean.last) git(fx.repo, ["update-ref", REF, fx.tip]);
    },
    fx.native,
  );
  assert.ok(result.status === "handled");
  assert.equal(result.exitCode, 3, result.stdout);
  assert.ok(result.stdout.includes(REF + " changed before writing the landing receipt"));
  assert.equal(readFileSync(fx.receipt, "utf8"), STALE);
});

void test("packing the target ref during publication keeps its tip and still publishes", (t) => {
  const fx = fixture(t);
  fx.reset();
  const clean = observeConfigBeforeRename(t, fx, () => undefined, fx.native);
  const receipt = readFileSync(fx.receipt, "utf8");
  fx.reset();
  const pack = (n: number) => {
    if (n === clean.last) git(fx.repo, ["pack-refs", "--all"]);
  };
  assert.deepEqual(observeConfigBeforeRename(t, fx, pack, fx.native).result, clean.result);
  assert.ok(!fs.existsSync(join(fx.repo, ".git", REF)));
  assert.equal(readFileSync(fx.receipt, "utf8"), receipt);
});
