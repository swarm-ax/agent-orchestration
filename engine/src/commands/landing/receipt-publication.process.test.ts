import assert from "node:assert/strict";
import childProcess, { spawn } from "node:child_process";
import fs, {
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";

import { tryLockDb } from "../shared/lock-db.ts";
import { admissionReader, watchInputs } from "./entry-p9b1.ts";
import * as f from "./forge/entry.ts";
import { cleanRow, git, makeRepoFixture } from "./node-compositor-fixture.test.ts";
import { publishReceipt, type ReceiptRequest } from "./receipt-publication.ts";

const ORCH = resolve(import.meta.dirname, "../../../../skills/agent-orchestration/scripts/orch.py");
const { syncBuiltinESMExports } = process.getBuiltinModule("node:module");
const TARGET = "github.com/org/demo#7";
const REF = "refs/remotes/origin/main";
const LOCKS = [".reviews.lock.sqlite", ".write.lock.sqlite"] as const;

function setup(t: TestContext, limitMs = 30_000) {
  const fx = makeRepoFixture("## Orchestration\n- Repo-name: demo\n- Land: squash merge\n");
  const { dir, repo, assets, base, head } = fx;
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const [work, out] = [join(dir, "work"), join(dir, "out")];
  for (const each of [work, out]) mkdirSync(each);
  const [ledger, receipt] = [join(work, "ledger.jsonl"), join(out, "receipt")];
  writeFileSync(receipt, "old");
  writeFileSync(ledger, JSON.stringify(cleanRow("plan-x", base, head, "r")) + "\n");
  const env = { ...fx.env, AO_NO_DAEMON: "1", LANG: "C.UTF-8" };
  const realpath = () => ledger;
  const locks = f.landingReviewsLock(
    { AO_REVIEWS_LOCK_TIMEOUT_MS: String(limitMs) },
    realpath,
    () => performance.now() / 1000,
    () => undefined,
  );
  const free = (suffix: string) => {
    const lock = tryLockDb(ledger + suffix);
    lock?.release();
    return lock !== undefined;
  };
  const read = () => readFileSync(assets, "utf8");
  const guard = f.effectGuard(
    { target: TARGET, ref: TARGET, head },
    { decided: read(), read: admissionReader(repo, read) },
  );
  const loose = join(repo, ".git", REF);
  const tip = () => fs.readFileSync(loose, { encoding: "utf8" }).trim();
  const request: ReceiptRequest = {
    locks,
    ledger,
    realpath,
    deadline: undefined,
    current: () => true,
    inputs: watchInputs(repo, [], env),
    validateEffect: () => guard(null),
    probe: () => undefined,
    finalInputs: () => undefined,
    checkDeadline: () => undefined,
    prepareTarget: () => {
      for (const suffix of LOCKS) assert.ok(free(suffix), suffix);
      const before = git(repo, ["rev-parse", REF]);
      return () => fs.existsSync(loose) && tip() === before;
    },
    output: { target: receipt, bytes: "new", stage: f.nodeStateFiles(dir).stageText },
  };
  const saved = () => readFileSync(receipt, "utf8");
  const survives = () => {
    assert.equal(saved(), "old");
    assert.deepEqual(readdirSync(out), ["receipt"]);
    for (const suffix of LOCKS) assert.ok(free(suffix), suffix);
  };
  return { ...fx, env, free, ledger, out, receipt, request, saved, survives };
}
type Setup = ReturnType<typeof setup>;

const WRITERS = [
  [
    "review-round",
    LOCKS[0],
    ({ repo, base, head }: Setup) =>
      `review-round --ref plan-x --run-id late --result findings --finding-class regression-vs-base --evidence late --repo-name demo --repo-dir ${repo} --base ${base} --head ${head}`,
  ],
  [
    "log",
    LOCKS[1],
    () =>
      "log --ref late --repo demo --role implementer --provider codex --model gpt-5.4 --outcome ok",
  ],
] as const;

function startWriter(fx: Setup, argv: string) {
  const args = [ORCH, ...argv.split(" "), "--ledger", fx.ledger, "--assets", fx.assets];
  const child = spawn("python3", args, {
    cwd: fx.repo,
    env: { ...fx.env, AO_ENGINE: "python" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  for (const stream of [child.stdout, child.stderr])
    stream.on("data", (data: Buffer) => (output += data.toString()));
  const closed = new Promise<string>((done) => {
    child.once("close", (code) => done(`exit ${code}: ${output}`));
  });
  return { child, closed };
}

const pause = new Int32Array(new SharedArrayBuffer(4));
function hasOpen(pid: number, path: string): boolean {
  try {
    const fds = `/proc/${pid}/fd`;
    return readdirSync(fds).some((fd) => readlinkSync(join(fds, fd)) === path);
  } catch {
    return false;
  }
}
function waitUntilOpen(pid: number, path: string): void {
  for (let polls = 0; !hasOpen(pid, path); polls++) {
    assert.ok(polls < 30_000, `the writer never reached ${path}`);
    Atomics.wait(pause, 0, 0, 1);
  }
}

for (const [name, suffix, argv] of WRITERS)
  void test(
    `a real ${name} waits until the receipt is in place`,
    { skip: process.platform !== "linux" },
    async (t) => {
      const fx = setup(t);
      const before = readFileSync(fx.ledger, "utf8");
      let writer: ReturnType<typeof startWriter> | undefined;
      t.after(() => writer?.child.kill());
      const inputs = () => {
        fx.request.inputs();
        writer = startWriter(fx, argv(fx));
        assert.ok(writer.child.pid !== undefined);
        waitUntilOpen(writer.child.pid, fx.ledger + suffix);
      };
      let atRename: string | undefined;
      const rename = fs.renameSync;
      const renamed = t.mock.method(fs, "renameSync", (...args: Parameters<typeof rename>) => {
        rename(...args);
        if (args[1] === fx.receipt) atRename = readFileSync(fx.ledger, "utf8");
      });
      syncBuiltinESMExports();
      try {
        assert.equal(publishReceipt({ ...fx.request, inputs }), "published");
      } finally {
        renamed.mock.restore();
        syncBuiltinESMExports();
      }
      assert.equal(atRename, before);
      assert.equal(fx.saved(), "new");
      const done = await writer?.closed;
      const after = readFileSync(fx.ledger, "utf8");
      assert.ok(after.startsWith(before) && after.includes("late"), done);
    },
  );

for (const [name, , argv] of WRITERS)
  void test(`a real ${name} before the locks refuses the receipt`, (t) => {
    const fx = setup(t);
    const args = [ORCH, ...argv(fx).split(" "), "--ledger", fx.ledger, "--assets", fx.assets];
    const prepareTarget = () => {
      const done = childProcess.spawnSync("python3", args, {
        cwd: fx.repo,
        encoding: "utf8",
        env: { ...fx.env, AO_ENGINE: "python" },
      });
      assert.ok(readFileSync(fx.ledger, "utf8").includes("late"), done.stdout + done.stderr);
      return () => true;
    };
    assert.equal(publishReceipt({ ...fx.request, prepareTarget }), "changed");
    fx.survives();
  });

void test("both locks are held through the rename, with no process and no wait", (t) => {
  const fx = setup(t);
  const seen: string[] = [];
  let [locked, renames] = [false, 0];
  const note = (what: string) => {
    if (locked) seen.push(what);
  };
  const mocks = (["spawn", "spawnSync", "execFileSync"] as const).map((name) => {
    const original = childProcess[name] as (...args: unknown[]) => unknown;
    return t.mock.method(childProcess, name, (...args: unknown[]) => {
      note(name);
      return original(...args);
    });
  });
  const wait = Atomics.wait.bind(Atomics);
  t.mock.method(Atomics, "wait", (...args: Parameters<typeof Atomics.wait>) => {
    note("wait");
    return wait(...args);
  });
  const rename = fs.renameSync;
  const renamed = t.mock.method(fs, "renameSync", (...args: Parameters<typeof rename>) => {
    if (args[1] === fx.receipt) {
      renames++;
      for (const suffix of LOCKS) assert.ok(!fx.free(suffix), suffix);
      assert.equal(statSync(args[0]).mode & 0o777, 0o600);
    }
    rename(...args);
    if (args[1] === fx.receipt) locked = false;
  });
  syncBuiltinESMExports();
  const inputs = () => {
    for (const suffix of LOCKS) assert.ok(!fx.free(suffix), suffix);
    locked = true;
    fx.request.inputs();
  };
  try {
    assert.equal(publishReceipt({ ...fx.request, inputs }), "published");
  } finally {
    for (const each of [...mocks, renamed]) each.mock.restore();
    syncBuiltinESMExports();
  }
  assert.deepEqual([renames, seen], [1, []]);
  assert.equal(fx.saved(), "new");
  for (const suffix of LOCKS) assert.ok(fx.free(suffix), suffix);
});

for (const change of ["moves", "is deleted"])
  for (const answer of ["returned", "thrown"])
    void test(`a target ref that ${change} after the effect check is refused: ${answer}`, (t) => {
      const fx = setup(t);
      const tip = git(fx.repo, ["commit-tree", `${fx.base}^{tree}`, "-p", fx.base, "-m", "other"]);
      assert.equal(git(fx.repo, ["merge-base", fx.head, tip]), fx.base);
      const validateEffect = () => {
        fx.request.validateEffect();
        git(fx.repo, change === "moves" ? ["update-ref", REF, tip] : ["update-ref", "-d", REF]);
      };
      const message = `${REF} changed before writing the landing receipt`;
      const prepareTarget = () => {
        const same = fx.request.prepareTarget();
        return () => {
          if (!same() && answer === "thrown") throw new Error(message);
          return same();
        };
      };
      const publish = () => publishReceipt({ ...fx.request, validateEffect, prepareTarget });
      if (answer === "thrown") assert.throws(publish, new Error(message));
      else assert.equal(publish(), "changed");
      fx.survives();
    });

const fail = () => {
  throw new Error("refused");
};
const REFUSALS: readonly (readonly [string, (fx: Setup) => Partial<ReceiptRequest>])[] = [
  ["a stale scan", () => ({ current: () => false })],
  ["another ledger", () => ({ realpath: () => "/elsewhere" })],
  ["a failed input watch", () => ({ inputs: fail })],
  ["a failed effect check", () => ({ validateEffect: fail })],
  ["a failed target read", () => ({ prepareTarget: fail })],
  ["an expired deadline after Git", () => ({ checkDeadline: fail })],
  ["a failed probe", () => ({ probe: fail })],
  ["a changed policy after Git", () => ({ finalInputs: fail })],
  [
    "an interrupted row during Git",
    ({ ledger }) => ({ probe: () => fs.appendFileSync(ledger, "{") }),
  ],
  [
    "a rotation during Git",
    ({ ledger }) => ({
      probe: () => {
        renameSync(ledger, ledger + ".archive-0000000000000001");
        writeFileSync(ledger, "");
      },
    }),
  ],
  [
    "changed assets",
    ({ assets }) => ({
      prepareTarget: () => {
        writeFileSync(assets, "preferences: {}\n");
        return () => true;
      },
    }),
  ],
  [
    "a rotated ledger",
    ({ ledger }) => ({
      prepareTarget: () => {
        renameSync(ledger, ledger + ".archive-0000000000000001");
        writeFileSync(ledger, "");
        return () => true;
      },
    }),
  ],
  [
    "a companion file",
    ({ ledger }) => ({
      prepareTarget: () => {
        writeFileSync(ledger + ".usage.jsonl", "");
        return () => true;
      },
    }),
  ],
  ["a spent deadline", () => ({ deadline: 0 })],
];
for (const [name, change] of REFUSALS)
  void test(`the previous receipt survives ${name}`, (t) => {
    const fx = setup(t);
    let checked = false;
    const checkDeadline = () => void (checked = true);
    const request = { ...fx.request, checkDeadline, ...change(fx) };
    let result: string;
    try {
      result = publishReceipt(request);
    } catch {
      result = "thrown";
    }
    assert.ok(result === "changed" || result === "thrown", result);
    assert.ok(!checked);
    fx.survives();
  });

for (const suffix of LOCKS)
  void test(`the previous receipt survives a busy ${suffix}`, (t) => {
    const fx = setup(t, 50);
    const prepareTarget = () => {
      held = tryLockDb(fx.ledger + suffix);
      assert.ok(held);
      return () => true;
    };
    let held: ReturnType<typeof tryLockDb>;
    try {
      assert.throws(
        () => publishReceipt({ ...fx.request, prepareTarget }),
        (error) =>
          error instanceof Error &&
          f.reviewsLockTimeoutResult(error) !== undefined &&
          error.message.includes(fx.ledger + suffix),
      );
    } finally {
      held?.release();
    }
    fx.survives();
  });

for (const suffix of LOCKS)
  for (const mode of ["publishing", "checking"])
    void test(`an active link that leaves and returns keeps the approved ${suffix} while ${mode}`, (t) => {
      const fx = setup(t);
      const [link, other] = [fx.ledger + ".link", join(fx.out, "..", "other.jsonl")];
      const point = (to: string) => {
        rmSync(link, { force: true });
        symlinkSync(to, link);
      };
      writeFileSync(other, "");
      point(fx.ledger);
      const files = f.nodeStateFiles(fx.dir);
      const realpath = () => files.realpath(link);
      const resolveThenReturn = () => {
        const real = realpath();
        point(fx.ledger);
        return real;
      };
      const env = { AO_REVIEWS_LOCK_TIMEOUT_MS: "50" };
      const locks = f.landingReviewsLock(env, resolveThenReturn, Date.now, () => undefined);
      const held = tryLockDb(fx.ledger + suffix);
      assert.ok(held);
      const wait = Atomics.wait.bind(Atomics);
      t.mock.method(Atomics, "wait", (...args: Parameters<typeof Atomics.wait>) => {
        point(fx.ledger);
        return wait(...args);
      });
      let checked = false;
      const { output, ...check } = { ...fx.request, locks, realpath };
      const request = {
        ...check,
        prepareTarget: () => {
          point(other);
          return () => true;
        },
        checkDeadline: () => void (checked = true),
      };
      try {
        assert.throws(
          () => publishReceipt(mode === "checking" || !output ? request : { ...request, output }),
          (error) => error instanceof Error && error.message.includes(fx.ledger + suffix),
        );
      } finally {
        held.release();
      }
      assert.equal(realpath(), fx.ledger);
      assert.ok(!checked);
      fx.survives();
    });

void test("a check writes nothing, the deadline is checked before replacement, and a retry holds", (t) => {
  const fx = setup(t);
  const { output, ...check } = fx.request;
  assert.ok(output);
  assert.equal(publishReceipt(check), "checked");
  fx.survives();
  assert.equal(publishReceipt({ ...fx.request, current: () => false, retried: true }), "held");
  fx.survives();
  let checked = false;
  const checkDeadline = () => {
    assert.equal(fx.saved(), "old");
    for (const suffix of LOCKS) assert.ok(!fx.free(suffix), suffix);
    checked = true;
  };
  assert.equal(publishReceipt({ ...fx.request, checkDeadline }), "published");
  assert.ok(checked);
  assert.equal(fx.saved(), "new");
  assert.deepEqual(readdirSync(fx.out), ["receipt"]);
});

const CHANGED = "landing inputs changed before writing the landing receipt";
for (const file of ["AGENTS.md", ".agents/orchestration.md", "forge.json"])
  void test(`final check compares ${file} by content`, (t) => {
    const fx = makeRepoFixture("- Repo-name: demo\n");
    t.after(() => {
      rmSync(fx.dir, { recursive: true, force: true });
    });
    mkdirSync(join(fx.repo, ".agents"), { recursive: true });
    const path = join(fx.repo, file);
    const inputs = file === "forge.json" ? [path] : [];
    writeFileSync(path, "original");
    const verify = watchInputs(fx.repo, inputs, process.env, true);
    verify();
    utimesSync(path, 1, 1);
    verify(true);
    writeFileSync(path, "modified");
    assert.throws(() => verify(true), { message: CHANGED });
    rmSync(path);
    assert.throws(() => verify(true), { message: CHANGED });
  });
