import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { Captured } from "../dispatcher.ts";
import { due } from "./shadow.ts";
import { runPorted, type Dispatch, type WireOptions } from "./wire.ts";

// Every listed form is compared at rate 1, on a host with no pause marker.
const listed = (args: readonly string[]): boolean =>
  due({ XDG_STATE_HOME: "/nonexistent", AO_ENGINE_SHADOW: "1" }, args, "/nonexistent", () => 0) ===
  "compare";

await test("only the listed write-free forms are compared", () => {
  for (const args of [
    ["classify", "--size", "1"],
    ["policy"],
    ["policy", "--repo", ".", "--full"],
    ["plan-check", "p.md"],
    ["operator-turn", "status", "--resource", "r"],
    ["item", "ready", "p.md"],
    ["history"],
    ["history", "--ref=item-7", "--last", "5", "--role", "reviewer", "--full", "--now", "x"],
    ["check"],
    ["check", "--full", "--available", "claude:claude-opus-5-5"],
    ["check", "--available", "@discovery.json"],
  ])
    assert.equal(listed(args), true, args.join(" "));
  for (const args of [
    [],
    ["constructor"],
    ["policy", "--check"],
    ["policy", "--ch"],
    ["operator-turn", "verify"],
    ["operator-turn", "acquire"],
    ["item", "p.md", "item-7"],
    ["item", "sync", "p.md"],
    // handoff records a hold when a dispatch request is open, so it is not write-free.
    ["item", "handoff", "p.md"],
    ["history", "--gates"],
    ["history", "--models"],
    ["history", "--calibration"],
    ["history", "--ga"],
    ["board"],
    ["dispatch-check"],
    ["log", "--event", "select"],
    ["select"],
    ["review-round"],
  ])
    assert.equal(listed(args), false, args.join(" "));
});

await test("a file under /dev/shm is an ordinary file, not a device", () => {
  const compared = (value: string, cwd: string): boolean =>
    due({ XDG_STATE_HOME: "/nonexistent" }, ["plan-check", value], cwd, () => 0) === "compare";
  assert.equal(compared("plan.md", "/dev/shm/ao-none"), true);
  assert.equal(compared("/dev/shm/ao-none/plan.md", "/nonexistent"), true);
  for (const value of ["/dev/stdin", "/dev/shm/../stdin", "/dev/shmx"])
    assert.equal(compared(value, "/nonexistent"), false, value);
});

await test("a file named after @ is judged as the file check reads", () => {
  for (const args of [
    ["--available", "@/dev/stdin"],
    ["--available=@/proc/self/fd/0"],
    ["--available", "@-"],
    ["--available", "@ /dev/stdin"],
    ["--previous-discovery=@/dev/stdin"],
  ])
    assert.equal(listed(["check", ...args]), false, args.join(" "));
});

const bytes = (stdout: string, code = 0, stderr = ""): Captured => ({
  code,
  stdout: Buffer.from(stdout),
  stderr: Buffer.from(stderr),
});

const PROVEN_HERE: ReadonlySet<string> = new Set([
  "classify",
  "policy",
  "plan-check",
  "operator-turn",
  "item",
  "history",
]);

interface Setup {
  env?: Record<string, string>;
  python?: (Captured | undefined)[];
  stdout?: string;
  defer?: string;
  random?: number;
  slow?: number;
  /** Milliseconds each Python run of this call takes. */
  pythonSlow?: number;
  fails?: boolean;
  /** `null` keeps the router's own list of proven forms. */
  proven?: null;
}

function box() {
  const dir = mkdtempSync(join(tmpdir(), "ao-shadow-"));
  const folder = join(dir, "state/agent-orchestration/engine-calls");
  const day = new Date().toISOString().slice(0, 10);
  const calls = join(folder, `engine-calls-${day}.jsonl`);
  const diffs = join(folder, `engine-calls-${day}.diffs.jsonl`);
  const lines = (file: string) =>
    existsSync(file)
      ? readFileSync(file, "utf8")
          .split("\n")
          .filter((line) => line !== "")
          .map((line) => JSON.parse(line) as Record<string, unknown>)
      : [];
  async function call(argv: string[], setup: Setup = {}) {
    const out: string[] = [];
    let ran = 0;
    let engine = 0;
    const answers = setup.python ?? [bytes("engine\n")];
    const dispatch: Dispatch = () => {
      engine += 1;
      if (setup.fails === true) throw new Error("boom");
      const until = Date.now() + (setup.slow ?? 0);
      while (Date.now() < until);
      return setup.defer === undefined
        ? { status: "handled", exitCode: 0, stdout: setup.stdout ?? "engine\n", stderr: "" }
        : { status: "defer", reason: setup.defer };
    };
    const options: WireOptions = {
      native: true,
      node: false,
      env: {
        HOME: join(dir, "home"),
        XDG_STATE_HOME: join(dir, "state"),
        AO_ENGINE: "hybrid",
        ...setup.env,
      },
      cwd: dir,
      read: () => undefined,
      load: () => Promise.resolve(dispatch),
      python: () => {
        const until = Date.now() + (setup.pythonSlow ?? 0);
        while (Date.now() < until);
        return answers[Math.min(ran++, answers.length - 1)];
      },
      random: () => setup.random ?? 0,
      // Here every form counts as proven, so sampling and the engine's own answer can be seen.
      ...(setup.proven === null ? {} : { proven: PROVEN_HERE }),
      stdout: (text) => out.push(`o:${text}`),
      stderr: (text) => out.push(`e:${text}`),
    };
    const code = await runPorted(argv, options);
    return { code, out: out.join(""), python: ran, engine };
  }
  return {
    dir,
    folder,
    diffs,
    call,
    rows: () => lines(calls),
    kept: () => lines(diffs),
    done: () => rmSync(dir, { recursive: true, force: true }),
  };
}

await test("the same answer is printed once and recorded as same, for both kinds of stage", async () => {
  const at = box();
  try {
    for (const argv of [["classify"], ["history"]]) {
      const done = await at.call(argv);
      assert.deepEqual(done, { code: 0, out: "o:engine\n", python: 1, engine: 1 });
    }
    assert.deepEqual(
      at.rows().map(({ command, stage, shadow, exit }) => [command, stage, shadow, exit]),
      [
        ["classify", 1, "same", 0],
        ["history", null, "same", 0],
      ],
    );
    assert.deepEqual(at.kept(), []);
  } finally {
    at.done();
  }
});

await test("a difference prints Python's bytes and exit code and keeps both outputs", async () => {
  const at = box();
  try {
    for (const python of [bytes("other\n"), bytes("engine\n", 1), bytes("engine\n", 0, "w\n")]) {
      const done = await at.call(["classify", "--size", "s3cret"], { python: [python, python] });
      const stderr = python.stderr.length === 0 ? "" : "e:w\n";
      assert.deepEqual(done, {
        code: python.code,
        out: `${stderr}o:${python.stdout.toString()}`,
        python: 2,
        engine: 1,
      });
    }
    assert.deepEqual(
      at.rows().map((row) => row.shadow),
      ["different", "different", "different"],
    );
    assert.equal(JSON.stringify(at.rows()).includes("s3cret"), false);
    const [first = {}] = at.kept();
    assert.deepEqual(first.argv, ["classify", "--size", "s3cret"]);
    assert.deepEqual(first.python, { exit: 0, stdout: "other\n", stderr: "" });
    assert.deepEqual(first.engine, { exit: 0, stdout: "engine\n", stderr: "" });
    assert.equal(statSync(at.diffs).mode & 0o777, 0o600);
  } finally {
    at.done();
  }
});

await test("when Python differs from itself the call is unstable and nothing is kept", async () => {
  const at = box();
  try {
    const done = await at.call(["classify"], { python: [bytes("one\n"), bytes("two\n")] });
    assert.deepEqual([done.out, done.python], ["o:one\n", 2]);
    assert.equal(at.rows()[0]?.shadow, "unstable");
    assert.deepEqual(at.kept(), []);
  } finally {
    at.done();
  }
});

await test("a kept output is bounded", async () => {
  const at = box();
  try {
    const long = "x".repeat(200_000);
    for (let n = 0; n < 12; n += 1)
      await at.call(["classify"], { stdout: long, python: [bytes(`${long}y`)] });
    const [last = {}] = at.kept().slice(-1);
    assert.equal((last.python as { stdout: string }).stdout.length, 65_536);
    assert.equal(statSync(at.diffs).size < 1.5 * 1024 * 1024, true);
  } finally {
    at.done();
  }
});

await test("when Python cannot be run the call behaves as without a comparison", async () => {
  const at = box();
  try {
    const approved = await at.call(["classify"], { python: [undefined] });
    assert.deepEqual([approved.code, approved.out], [0, "o:engine\n"]);
    const later = await at.call(["history"], { python: [undefined] });
    assert.deepEqual([later.code, later.out], [undefined, ""]);
    assert.deepEqual(
      at.rows().map((row) => [row.shadow, row.exit, row.defer]),
      [
        [undefined, 0, undefined],
        [undefined, undefined, "stage not approved"],
      ],
    );
    const again = await at.call(["classify"], { python: [bytes("p\n"), undefined] });
    assert.deepEqual([again.code, again.out], [0, "o:p\n"]);
    assert.equal(at.rows()[2]?.shadow, undefined);
  } finally {
    at.done();
  }
});

await test("a diff that cannot be written changes no answer", async () => {
  const at = box();
  try {
    // The record takes its folder only in mode 0700, which `mkdir` would not give it here.
    mkdirSync(at.folder, { recursive: true, mode: 0o700 });
    mkdirSync(at.diffs);
    const done = await at.call(["classify"], { python: [bytes("p\n")] });
    assert.deepEqual([done.code, done.out], [0, "o:p\n"]);
    assert.equal(at.rows()[0]?.shadow, "different");
  } finally {
    at.done();
  }
});

await test("an engine defer on a compared form leaves the call to Python", async () => {
  const at = box();
  try {
    const done = await at.call(["history"], { defer: "repeated flag" });
    assert.deepEqual([done.code, done.out, done.python], [undefined, "", 0]);
    assert.equal(at.rows()[0]?.defer, "repeated flag");
  } finally {
    at.done();
  }
});

await test("the off switches, ts and a bad rate compare nothing", async () => {
  const at = box();
  try {
    for (const env of [
      { AO_ENGINE_SHADOW: "0" },
      { AO_ENGINE_SHADOW: "often" },
      { AO_ENGINE_RECORD: "0" },
      { AO_ENGINE: "ts" },
    ]) {
      const done = await at.call(["classify"], { env });
      assert.deepEqual([done.out, done.python], ["o:engine\n", 0], JSON.stringify(env));
      const later = await at.call(["history"], { env });
      assert.equal(later.python, 0, JSON.stringify(env));
      assert.equal(later.engine, "AO_ENGINE" in env ? 1 : 0, JSON.stringify(env));
    }
  } finally {
    at.done();
  }
});

await test("a proven slower form is sampled at one in ten; AO_ENGINE_SHADOW sets its rate", async () => {
  const at = box();
  try {
    const ran = async (argv: string[], random: number, rate?: string) =>
      (
        await at.call(argv, {
          random,
          ...(rate === undefined ? {} : { env: { AO_ENGINE_SHADOW: rate } }),
        })
      ).python;
    assert.deepEqual(
      [await ran(["history"], 0.099), await ran(["history"], 0.1), await ran(["classify"], 0.99)],
      [1, 0, 1],
    );
    for (const argv of [["policy"], ["item", "ready", "p"]])
      assert.deepEqual([await ran(argv, 0.099), await ran(argv, 0.1)], [1, 0], argv.join(" "));
    for (const argv of [
      ["plan-check", "p"],
      ["operator-turn", "status"],
    ])
      assert.equal(await ran(argv, 0.99), 1, argv.join(" "));
    assert.deepEqual(
      [await ran(["history"], 0.99, "1"), await ran(["classify"], 0.5, "2")],
      [1, 0],
    );
  } finally {
    at.done();
  }
});

await test("three slow engine runs in a row pause the comparison of a command for a day", async () => {
  const at = box();
  try {
    const slow = async (more = {}) => (await at.call(["classify"], { slow: 300, ...more })).python;
    // A fast run in between starts the count again, so a single spike never pauses.
    assert.deepEqual(
      [await slow(), await slow(), (await at.call(["classify"])).python, await slow()],
      [1, 1, 1, 1],
    );
    assert.deepEqual([await slow(), await slow(), (await at.call(["classify"])).python], [1, 1, 0]);
    assert.equal((await at.call(["policy"])).python, 1);
    const marker = join(at.folder, "engine-shadow-slow-classify");
    const old = new Date(Date.now() - 25 * 3600 * 1000);
    const { utimesSync } = await import("node:fs");
    utimesSync(marker, old, old);
    // The pause is over and so is its count: it takes three slow runs in a row again.
    assert.deepEqual(
      [await slow(), await slow(), await slow(), (await at.call(["classify"])).python],
      [1, 1, 1, 0],
    );
  } finally {
    at.done();
  }
});

await test("a slow engine run that ends in a defer pauses the comparison too", async () => {
  const at = box();
  try {
    for (let n = 0; n < 3; n += 1)
      await at.call(["classify"], { slow: 300, defer: "repeated flag" });
    assert.equal((await at.call(["classify"])).python, 0);
  } finally {
    at.done();
  }
});

await test("a slow engine run beside a slower Python run does not count", async () => {
  const at = box();
  try {
    for (let n = 0; n < 3; n += 1) await at.call(["classify"], { slow: 300, pythonSlow: 450 });
    assert.equal((await at.call(["classify"])).python, 1);
    for (let n = 0; n < 3; n += 1) await at.call(["classify"], { slow: 300, pythonSlow: 100 });
    assert.equal((await at.call(["classify"])).python, 0);
  } finally {
    at.done();
  }
});

await test("a listed call that is not compared records why", async () => {
  const at = box();
  try {
    await at.call(["classify"], { random: 0.9, env: { AO_ENGINE_SHADOW: "2" } });
    await at.call(["history"], { random: 0.9 });
    for (let n = 0; n < 3; n += 1) await at.call(["classify"], { slow: 300 });
    await at.call(["classify"]);
    await at.call(["classify"], { env: { AO_ENGINE_SHADOW: "0" } });
    await at.call(["history", "--gates"], {});
    assert.deepEqual(
      at.rows().map(({ shadow, exit, defer }) => [shadow, exit, defer]),
      [
        ["sampled-out", 0, undefined],
        ["sampled-out", undefined, "stage not approved"],
        ["same", 0, undefined],
        ["same", 0, undefined],
        ["same", 0, undefined],
        ["paused", 0, undefined],
        [undefined, 0, undefined],
        [undefined, undefined, "stage not approved"],
      ],
    );
  } finally {
    at.done();
  }
});

await test("a handler that throws fails only a form the engine answers", async () => {
  const at = box();
  try {
    const later = await at.call(["history"], { fails: true });
    assert.deepEqual([later.code, later.python], [undefined, 0]);
    assert.equal(at.rows()[0]?.defer, "handler failed");
    await assert.rejects(at.call(["classify"], { fails: true }), { message: "boom" });
  } finally {
    at.done();
  }
});

await test("every call of an unproven form is compared, whatever the rate", async () => {
  const at = box();
  try {
    const forms = [["classify"], ["policy"], ["item", "ready", "p"], ["history"]];
    for (const argv of forms)
      for (const env of [{}, { AO_ENGINE_SHADOW: "2" }]) {
        const done = await at.call(argv, { random: 0.99, env, proven: null });
        assert.equal(done.python, 1, argv.join(" "));
      }
    assert.deepEqual(
      at.rows().map((row) => row.shadow),
      forms.flatMap(() => ["same", "same"]),
    );
  } finally {
    at.done();
  }
});

await test("an uncompared call of an unproven form goes to Python without the engine", async () => {
  const at = box();
  try {
    const setup = { env: { AO_ENGINE_SHADOW: "0" }, proven: null };
    const done = await at.call(["classify"], setup);
    assert.deepEqual(done, { code: undefined, out: "", python: 0, engine: 0 });
    assert.deepEqual(
      at.rows().map(({ shadow, defer }) => [shadow, defer]),
      [[undefined, "form not proven"]],
    );
  } finally {
    at.done();
  }
});

await test("a paused call of an unproven form goes to Python without the engine", async () => {
  const at = box();
  try {
    for (let n = 0; n < 3; n += 1) await at.call(["classify"], { slow: 300, proven: null });
    const done = await at.call(["classify"], { proven: null });
    assert.deepEqual(done, { code: undefined, out: "", python: 0, engine: 0 });
    const { shadow, defer } = at.rows().at(-1) ?? {};
    assert.deepEqual([shadow, defer], ["paused", "form not proven"]);
  } finally {
    at.done();
  }
});
