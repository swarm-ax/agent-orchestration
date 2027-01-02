import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { runPlansItem, type PlansEnv } from "./entry.ts";
import { type Case, NOW, plan, row, runCases } from "./item-harness.process.test.ts";

// Differential parity for the spelling of the plan argument of an `item` change (see
// item-harness.process.test.ts): a hidden segment is a plain name to `realpath`, `.` and `..`
// are not. The plan sits below the home folder, where these calls run.
const ASSETS = "providers: []\n";
const PLAN = plan([row("a", "First")]);
const at = (name: string, path: string, extra: Partial<Case> = {}, file = path): Case => ({
  name: `item path ${name}`,
  args: [path, "a", "--state", "done", ...NOW],
  home: { "assets.yaml": ASSETS, [file]: PLAN },
  cwd: "home",
  ...extra,
});

const cases: Case[] = [
  at("in a hidden directory", ".d/p.md"),
  at("of a hidden plan file", ".p.md"),
  at("below two hidden directories", ".d/.e/p.md"),
  at("in a directory of two dots and a name", "..d/p.md"),
  at("of a parent segment", "d/../p.md", {}, "p.md"),
  at("of a current-directory segment", "./p.md", {}, "p.md"),
];

await runCases(cases);

// Differential parity for shared plan path resolution (`locateItem` + `namesPlan`):
// R2 (.md.md), R5 (broken plans/ link), R6 (broken cwd link + valid plans/ link),
// F1 (45-link chain, `..` after inaccessible/invalid component), and negative controls.
// Every case that prints an `orch.py item ...` follow-up command executes that command
// in the same isolated HOME under AO_ALLOW_PYTHON=0 and compares against Python.
const repoRoot = new URL("../../../../", import.meta.url).pathname;
const orchPy = join(repoRoot, "skills/agent-orchestration/scripts/orch.py");
const cliTs = join(repoRoot, "engine/src/cli.ts");
const pythonDir = dirname(execFileSync("which", ["python3"], { encoding: "utf8" }).trim());
const childPath = `${pythonDir}:/bin`;

type FollowUpBox = {
  dir: string;
  home: string;
  work: string;
  stateAssets: string;
  cleanup: () => void;
};

function makeBox(): FollowUpBox {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "item-paths-3747-")));
  const [home, work] = [join(dir, "home"), join(dir, "work")];
  const stateDir = join(work, "state");
  for (const d of [join(stateDir, "plans"), home, join(dir, "codex"), join(dir, "claude")])
    mkdirSync(d, { recursive: true });
  const stateAssets = join(stateDir, "assets.yaml");
  writeFileSync(stateAssets, ASSETS);
  const cleanup = () => rmSync(dir, { recursive: true, force: true });
  return { dir, home, work, stateAssets, cleanup };
}

function childEnv(box: FollowUpBox, extra: Record<string, string> = {}): Record<string, string> {
  return {
    PATH: childPath,
    HOME: box.home,
    CODEX_HOME: join(box.dir, "codex"),
    CLAUDE_CONFIG_DIR: join(box.dir, "claude"),
    AGENT_ORCHESTRATION_ASSETS: box.stateAssets,
    AO_ALLOW_PYTHON: "0",
    ...extra,
  };
}

function runPy(box: FollowUpBox, args: string[]): { rc: number; stdout: string; stderr: string } {
  const res = spawnSync("python3", [orchPy, "item", ...args], {
    cwd: box.work,
    env: childEnv(box, { _AO_HANDED_OFF: "1" }),
    encoding: "utf8",
  });
  return { rc: res.status ?? -1, stdout: res.stdout, stderr: res.stderr };
}

function runTs(box: FollowUpBox, args: string[]) {
  const env: PlansEnv = {
    cwd: box.work,
    home: box.home,
    repoRoot: box.work,
    assetsPath: box.stateAssets,
    env: childEnv(box),
  };
  return runPlansItem(args, env);
}

function runTsCli(
  box: FollowUpBox,
  args: string[],
  nodeFlags: string[] = [],
): { rc: number; stdout: string; stderr: string } {
  const res = spawnSync(
    process.execPath,
    [...nodeFlags, "--experimental-strip-types", cliTs, "item", ...args],
    {
      cwd: box.work,
      env: childEnv(box, { AO_ENGINE: "ts", AO_NO_DAEMON: "1" }),
      encoding: "utf8",
    },
  );
  return { rc: res.status ?? -1, stdout: res.stdout, stderr: res.stderr };
}

function parseFollowUpArgs(stdout: string): string[] {
  const marker = "run orch.py item ";
  const start = stdout.indexOf(marker);
  assert.ok(start >= 0, `expected printed follow-up command in stdout:\n${stdout}`);
  const line = stdout.slice(start + marker.length).split("\n", 1)[0] ?? "";
  const tokens: string[] = [];
  for (let i = 0; i < line.length;) {
    while (i < line.length && line[i] === " ") i++;
    if (i >= line.length) break;
    let tok = "";
    if (line[i] === "'") {
      i++;
      while (i < line.length && line[i] !== "'") tok += line[i++];
      assert.equal(line[i], "'", `unterminated quote in:\n${stdout}`);
      i++;
      while (line.startsWith("\\''", i)) {
        tok += "'";
        i += 3;
        while (i < line.length && line[i] !== "'") tok += line[i++];
        if (line[i] === "'") i++;
      }
    } else {
      while (i < line.length && line[i] !== " ") tok += line[i++];
    }
    tokens.push(tok.replaceAll("<id>", "t-9").replaceAll("<harness>", "claude"));
  }
  assert.ok(tokens.length > 0, `empty follow-up command in stdout:\n${stdout}`);
  return tokens;
}

const parseFollowUpTarget = (stdout: string): string => parseFollowUpArgs(stdout)[0] ?? "";

const isLock = (n: string): boolean =>
  [".sqlite", ".sqlite-wal", ".sqlite-shm", ".sqlite-journal"].some((s) => n.endsWith(`.lock${s}`));
function snapshotOthers(dir: string, origReal: string): Record<string, Buffer> {
  const out: Record<string, Buffer> = {};
  const walk = (cur: string): void => {
    let entries;
    try {
      entries = readdirSync(cur, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = join(cur, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile() && !isLock(e.name) && full !== origReal) out[full] = readFileSync(full);
    }
  };
  walk(dir);
  return out;
}

function assertMatchesAndFollowUp(
  name: string,
  setup: (box: FollowUpBox) => string,
  expectedTarget?: string | RegExp,
  beforeCleanup?: (box: FollowUpBox) => void,
): void {
  void test(name, () => {
    const pyBox = makeBox();
    const tsBox = makeBox();
    try {
      const pyArg = setup(pyBox);
      const tsArg = setup(tsBox);
      writeFileSync(join(pyBox.home, "rival.md"), PLAN);
      writeFileSync(join(tsBox.home, "rival.md"), PLAN);
      const initialArgs = (arg: string) => [arg, "a", "--state", "in progress", ...NOW];

      const py1 = runPy(pyBox, initialArgs(pyArg));
      const ts1 = runTs(tsBox, initialArgs(tsArg));
      assert.equal(ts1.status, "handled", `TS deferred unexpectedly: ${JSON.stringify(ts1)}`);
      assert.equal(
        ts1.exitCode,
        py1.rc,
        `initial exit mismatch\nPY: ${py1.stdout}\nTS: ${ts1.stdout}`,
      );
      assert.equal(py1.rc, 0, `Python initial call failed: ${py1.stdout}\n${py1.stderr}`);
      assert.equal(ts1.stdout, py1.stdout, "initial stdout mismatch");
      assert.equal(ts1.stderr, py1.stderr, "initial stderr mismatch");

      const pyFollow = parseFollowUpArgs(py1.stdout);
      const tsFollow = parseFollowUpArgs(ts1.stdout);
      assert.deepEqual(tsFollow, pyFollow, "follow-up args mismatch");
      const tsTarget = tsFollow[0] ?? "";
      if (typeof expectedTarget === "string") assert.equal(tsTarget, expectedTarget);
      else if (expectedTarget instanceof RegExp) assert.match(tsTarget, expectedTarget);

      // Snapshot every other file before executing the exact printed follow-up command.
      const pyPlan = realpathSync(join(pyBox.work, pyArg));
      const tsPlan = realpathSync(join(tsBox.work, tsArg));
      const pyBefore = snapshotOthers(pyBox.dir, pyPlan);
      const tsBefore = snapshotOthers(tsBox.dir, tsPlan);
      const py2 = runPy(pyBox, [...pyFollow, ...NOW]);
      const ts2 = runTsCli(tsBox, [...tsFollow, ...NOW]);
      assert.equal(
        ts2.rc,
        py2.rc,
        `follow-up exit mismatch\nPY: ${py2.stdout}${py2.stderr}\nTS: ${ts2.stdout}${ts2.stderr}`,
      );
      assert.equal(py2.rc, 0, `Python follow-up failed: ${py2.stdout}\n${py2.stderr}`);
      assert.equal(ts2.stdout, py2.stdout, "follow-up stdout mismatch");
      assert.equal(ts2.stderr, py2.stderr, "follow-up stderr mismatch");
      assert.ok(
        readFileSync(pyPlan, "utf8").includes("t-9"),
        "Python thread missing in original plan",
      );
      assert.ok(readFileSync(tsPlan, "utf8").includes("t-9"), "TS thread missing in original plan");
      assert.deepEqual(snapshotOthers(pyBox.dir, pyPlan), pyBefore, "Python modified a rival file");
      assert.deepEqual(snapshotOthers(tsBox.dir, tsPlan), tsBefore, "TS modified a rival file");
    } finally {
      beforeCleanup?.(pyBox);
      beforeCleanup?.(tsBox);
      pyBox.cleanup();
      tsBox.cleanup();
    }
  });
}

assertMatchesAndFollowUp(
  "R2: root garden.md.md prints garden.md.md (never garden.md) and executes follow-up",
  (box) => {
    writeFileSync(join(box.work, "garden.md.md"), PLAN);
    writeFileSync(join(box.work, "garden.md"), PLAN);
    return "garden.md.md";
  },
  "./garden.md.md",
);

assertMatchesAndFollowUp(
  "R2: nested sub/garden.md.md prints sub/garden.md.md (never garden.md) and executes follow-up",
  (box) => {
    mkdirSync(join(box.work, "sub"), { recursive: true });
    writeFileSync(join(box.work, "sub", "garden.md.md"), PLAN);
    return "sub/garden.md.md";
  },
  "sub/garden.md.md",
);

assertMatchesAndFollowUp(
  "R5: broken state/plans/garden.md -> missing.md with real sub/garden.md.md emits explicit path and executes follow-up",
  (box) => {
    mkdirSync(join(box.work, "sub"), { recursive: true });
    writeFileSync(join(box.work, "sub", "garden.md.md"), PLAN);
    symlinkSync("missing.md", join(box.work, "state", "plans", "garden.md"));
    return "sub/garden.md.md";
  },
  "sub/garden.md.md",
);

assertMatchesAndFollowUp(
  "R6: broken cwd/garden.md -> missing.md AND state/plans/garden.md -> ../../sub/garden.md.md executes printed follow-up under AO_ALLOW_PYTHON=0",
  (box) => {
    mkdirSync(join(box.work, "sub"), { recursive: true });
    writeFileSync(join(box.work, "sub", "garden.md.md"), PLAN);
    symlinkSync("missing.md", join(box.work, "garden.md"));
    symlinkSync("../../sub/garden.md.md", join(box.work, "state", "plans", "garden.md"));
    return "sub/garden.md.md";
  },
  "garden.md",
);

assertMatchesAndFollowUp(
  "F1: 45-link chain in state/plans/garden.md -> sub/garden.md.md matches Python and executes follow-up",
  (box) => {
    mkdirSync(join(box.work, "sub"), { recursive: true });
    const target = join(box.work, "sub", "garden.md.md");
    writeFileSync(target, PLAN);
    let prev = target;
    for (let i = 45; i >= 1; i--) {
      const link = join(box.work, `l${i}`);
      symlinkSync(prev, link);
      prev = link;
    }
    symlinkSync(prev, join(box.work, "state", "plans", "garden.md"));
    return "sub/garden.md.md";
  },
  "garden.md",
);

assertMatchesAndFollowUp(
  "F1: 45-link chain in cwd/garden.md with no plans/ fallback matches Python and executes follow-up",
  (box) => {
    mkdirSync(join(box.work, "sub"), { recursive: true });
    const target = join(box.work, "sub", "garden.md.md");
    writeFileSync(target, PLAN);
    let prev = target;
    for (let i = 45; i >= 1; i--) {
      const link = join(box.work, `l${i}`);
      symlinkSync(prev, link);
      prev = link;
    }
    symlinkSync(prev, join(box.work, "garden.md"));
    return "sub/garden.md.md";
  },
  "sub/garden.md.md",
);

assertMatchesAndFollowUp(
  "F1: .. after inaccessible directory matches Python and executes follow-up",
  (box) => {
    mkdirSync(join(box.work, "sub"), { recursive: true });
    writeFileSync(join(box.work, "sub", "garden.md.md"), PLAN);
    const locked = join(box.work, "noaccess");
    mkdirSync(join(locked, "inner"), { recursive: true });
    chmodSync(locked, 0);
    return "noaccess/missing/../../sub/garden.md.md";
  },
  "sub/garden.md.md",
  (box) => {
    try {
      chmodSync(join(box.work, "noaccess"), 0o700);
    } catch {
      // ignore if absent
    }
  },
);

assertMatchesAndFollowUp(
  "F1: .. after regular file and dangling symlink matches Python and executes follow-up",
  (box) => {
    mkdirSync(join(box.work, "sub"), { recursive: true });
    writeFileSync(join(box.work, "sub", "garden.md.md"), PLAN);
    writeFileSync(join(box.work, "afile"), "not a dir\n");
    symlinkSync("missing.md", join(box.work, "dang"));
    return "afile/../dang/../sub/garden.md.md";
  },
  "sub/garden.md.md",
);

assertMatchesAndFollowUp(
  "negative control: symlink loop in state/plans/garden.md matches Python and executes follow-up",
  (box) => {
    mkdirSync(join(box.work, "sub"), { recursive: true });
    writeFileSync(join(box.work, "sub", "garden.md.md"), PLAN);
    symlinkSync("loop2", join(box.work, "state", "plans", "garden.md"));
    symlinkSync("garden.md", join(box.work, "state", "plans", "loop2"));
    return "sub/garden.md.md";
  },
  "sub/garden.md.md",
);

assertMatchesAndFollowUp(
  "negative control: valid symlink state/plans/garden.md -> ../../sub/garden.md.md emits alias and executes follow-up",
  (box) => {
    mkdirSync(join(box.work, "sub"), { recursive: true });
    writeFileSync(join(box.work, "sub", "garden.md.md"), PLAN);
    symlinkSync("../../sub/garden.md.md", join(box.work, "state", "plans", "garden.md"));
    return "sub/garden.md.md";
  },
  "garden.md",
);

assertMatchesAndFollowUp(
  "negative control: .txt plan emits explicit path and executes follow-up",
  (box) => {
    mkdirSync(join(box.work, "sub"), { recursive: true });
    writeFileSync(join(box.work, "sub", "garden.txt"), PLAN);
    return "sub/garden.txt";
  },
  "sub/garden.txt",
);

void test("negative control: genuinely missing plan returns rc 1 matching Python", () => {
  const [pyBox, tsBox] = [makeBox(), makeBox()];
  try {
    const args = ["missing.md", "a", "--state", "done", ...NOW];
    const [py, ts] = [runPy(pyBox, args), runTs(tsBox, args)];
    assert.equal(ts.status, "handled");
    assert.equal(ts.exitCode, 1);
    assert.equal(py.rc, 1);
    assert.equal(ts.stdout, py.stdout);
  } finally {
    pyBox.cleanup();
    tsBox.cleanup();
  }
});

void test("negative control: directory target defers cleanly without crashing", () => {
  const tsBox = makeBox();
  try {
    mkdirSync(join(tsBox.work, "adir"), { recursive: true });
    const ts = runTs(tsBox, ["adir", "a", "--state", "done", ...NOW]);
    assert.ok(ts.status === "defer" && ts.reason.includes("plain file"));
    assert.equal(readFileSync(tsBox.stateAssets, "utf8"), ASSETS);
  } finally {
    tsBox.cleanup();
  }
});

void test("B1: symlink target with invalid UTF-8 bytes defers before .. collapsing and never writes wrong plan", () => {
  const pyBox = makeBox();
  const tsBox = makeBox();
  const setup = (box: FollowUpBox): void => {
    mkdirSync(join(box.work, "other"), { recursive: true });
    mkdirSync(join(box.work, "\ufffd"), { recursive: true });
    writeFileSync(join(box.work, "p.md"), PLAN);
    writeFileSync(join(box.work, "other", "p.md"), PLAN);
    symlinkSync("../other/deep/extra", join(box.work, "\ufffd", "hop"));
    symlinkSync(
      Buffer.concat([Buffer.from([0xff]), Buffer.from("/hop/../../p.md")]),
      join(box.work, "alias.md"),
    );
  };
  try {
    setup(pyBox);
    setup(tsBox);
    const args = ["./alias.md", "a", "--state", "done", ...NOW];
    const py = runPy(pyBox, args);
    const ts = runTs(tsBox, args);
    // Must never misroute to ./p.md; must either defer untouched or match Python.
    assert.equal(readFileSync(join(tsBox.work, "p.md"), "utf8"), PLAN);
    assert.equal(readFileSync(join(tsBox.work, "other", "p.md"), "utf8"), PLAN);
    if (ts.status === "defer") {
      assert.ok(ts.reason.includes("Python"));
    } else {
      assert.equal(ts.exitCode, py.rc);
      assert.equal(ts.stdout, py.stdout);
      assert.equal(ts.stderr, py.stderr);
    }
  } finally {
    pyBox.cleanup();
    tsBox.cleanup();
  }
});

void test("B2: literal ./~review-no-account.md defers when namesPlan needs passwd lookup", () => {
  const pyBox = makeBox();
  const tsBox = makeBox();
  try {
    writeFileSync(join(pyBox.work, "~review-no-account.md"), PLAN);
    writeFileSync(join(tsBox.work, "~review-no-account.md"), PLAN);
    const args = ["./~review-no-account.md", "a", "--state", "in progress", ...NOW];
    const py1 = runPy(pyBox, args);
    assert.equal(py1.rc, 0);
    const target = parseFollowUpTarget(py1.stdout);
    assert.equal(target, "./~review-no-account.md");
    const py2 = runPy(pyBox, [target, "a", "--thread=t-9", "--thread-harness=claude", ...NOW]);
    assert.equal(py2.rc, 0);
    // `namesPlan` must match Python's expanduser (passwd lookup for `~review-no-account`).
    const ts1 = runTs(tsBox, args);
    assert.equal(ts1.status, "defer");
    assert.ok(ts1.reason.includes("user home lookup"));
  } finally {
    pyBox.cleanup();
    tsBox.cleanup();
  }
});

void test("B2: literal state/plans/~review-no-account.md defers when namesPlan needs passwd lookup", () => {
  const pyBox = makeBox();
  const tsBox = makeBox();
  try {
    writeFileSync(join(pyBox.work, "state", "plans", "~review-no-account.md"), PLAN);
    writeFileSync(join(tsBox.work, "state", "plans", "~review-no-account.md"), PLAN);
    const args = ["state/plans/~review-no-account.md", "a", "--state", "in progress", ...NOW];
    const py1 = runPy(pyBox, args);
    assert.equal(py1.rc, 0);
    assert.equal(parseFollowUpTarget(py1.stdout), "~review-no-account");
    const py2 = runPy(pyBox, [
      "~review-no-account",
      "a",
      "--thread=t-9",
      "--thread-harness=claude",
      ...NOW,
    ]);
    assert.equal(py2.rc, 0);
    // `namesPlan` must defer instead of skipping expanduser.
    const ts1 = runTs(tsBox, args);
    assert.equal(ts1.status, "defer");
    assert.ok(ts1.reason.includes("user home lookup"));
  } finally {
    pyBox.cleanup();
    tsBox.cleanup();
  }
});

assertMatchesAndFollowUp(
  "B2a: state/plans/~.md with dangling ./~ prints explicit path and follow-up succeeds",
  (box) => {
    writeFileSync(join(box.work, "state", "plans", "~.md"), PLAN);
    symlinkSync("missing", join(box.work, "~"));
    return "state/plans/~.md";
  },
  "state/plans/~.md",
);

for (const withDangling of [false, true]) {
  void test(`B2a: state/plans/~root.md${withDangling ? " with dangling ./~root" : ""} defers instead of mis-aliasing '~root'`, () => {
    const pyBox = makeBox();
    const tsBox = makeBox();
    try {
      const setup = (box: FollowUpBox): void => {
        writeFileSync(join(box.work, "state", "plans", "~root.md"), PLAN);
        if (withDangling) symlinkSync("missing", join(box.work, "~root"));
      };
      setup(pyBox);
      setup(tsBox);
      const args = ["state/plans/~root.md", "a", "--state", "in progress", ...NOW];
      const py1 = runPy(pyBox, args);
      assert.equal(py1.rc, 0);
      const target = parseFollowUpTarget(py1.stdout);
      assert.equal(target, "state/plans/~root.md");
      const py2 = runPy(pyBox, [target, "a", "--thread=t-9", "--thread-harness=claude", ...NOW]);
      assert.equal(py2.rc, 0);
      const ts1 = runTs(tsBox, args);
      assert.equal(ts1.status, "defer");
      assert.ok(ts1.reason.includes("user home lookup"));
    } finally {
      pyBox.cleanup();
      tsBox.cleanup();
    }
  });
}

for (const dir of ["~", "~root"]) {
  void test(`F1: literal ./${dir}/garden.md defers before writing instead of emitting ~ target`, () => {
    const tsBox = makeBox();
    try {
      mkdirSync(join(tsBox.work, dir), { recursive: true });
      const orig = join(tsBox.work, dir, "garden.md");
      const decoy = join(tsBox.home, "garden.md");
      writeFileSync(orig, PLAN);
      writeFileSync(decoy, PLAN);
      symlinkSync("missing", join(tsBox.work, "garden"));
      const ts = runTs(tsBox, [`./${dir}/garden.md`, "a", "--state", "in progress", ...NOW]);
      assert.equal(ts.status, "defer");
      assert.equal(readFileSync(orig, "utf8"), PLAN);
      assert.equal(readFileSync(decoy, "utf8"), PLAN);
    } finally {
      tsBox.cleanup();
    }
  });
}

void test("F3: realpathLoose ignores EIO on fault segment in ./fault/../p.md", () => {
  const tsBox = makeBox();
  try {
    writeFileSync(join(tsBox.work, "p.md"), PLAN);
    const fault = join(tsBox.work, "fault");
    const hook = `import fs from "node:fs"; import { syncBuiltinESMExports } from "node:module";
const orig = fs.lstatSync;
fs.lstatSync = (p, ...r) => {
  if (String(p) === ${JSON.stringify(fault)}) throw Object.assign(new Error("EIO"), { code: "EIO" });
  return orig(p, ...r);
};
syncBuiltinESMExports();`;
    const flag = `--import=data:text/javascript,${encodeURIComponent(hook)}`;
    const res = runTsCli(tsBox, ["./fault/../p.md", "a", "--state", "done", ...NOW], [flag]);
    assert.equal(res.rc, 0, `${res.stdout}${res.stderr}`);
    assert.ok(readFileSync(join(tsBox.work, "p.md"), "utf8").includes("done"));
  } finally {
    tsBox.cleanup();
  }
});

void test("F2 negative check: mutating rival, garden.lock.md, or binary byte fails snapshotOthers", () => {
  const box = makeBox();
  try {
    const orig = realpathSync(join(box.work, "state", "plans"));
    const probes: [string, Buffer, Buffer][] = [
      [join(box.home, "rival.md"), Buffer.from(PLAN), Buffer.from(`${PLAN}\nt-9`)],
      [join(box.work, "garden.lock.md"), Buffer.from(PLAN), Buffer.from(`${PLAN}\nt-9`)],
      [join(box.work, "garden.bin"), Buffer.from([0xff]), Buffer.from([0xfe])],
    ];
    for (const [p, a, b] of probes) {
      writeFileSync(p, a);
      const before = snapshotOthers(box.dir, orig);
      writeFileSync(p, b);
      assert.throws(() => assert.deepEqual(snapshotOthers(box.dir, orig), before), p);
    }
  } finally {
    box.cleanup();
  }
});
