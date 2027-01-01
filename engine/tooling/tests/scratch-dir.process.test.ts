import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { signalGroup } from "../../src/lifecycle-supervisor.ts";
import { PROCESS_HANG_TIMEOUT_MS } from "../process-timeout.fixture.ts";
import { pruneScratch, tryLock, withScratchDir } from "../scratch-dir.ts";
import { scratchRoot } from "../scratch-root.ts";

const repository = resolve(import.meta.dirname, "../../..");
const module = resolve(import.meta.dirname, "../scratch-dir.ts");
const user = `ao-scratch-${String(process.getuid?.())}`;
const OWNER = ".owner.lock.sqlite";
const GATE = ".prune.lock.sqlite";
const HOUR = 3_600_000;

// "hold" prints its folder and keeps it until the input closes; "churn" makes many short-lived
// folders and checks that each one is whole; "prune" runs the pruner `count` times.
const workers = {
  node: `
    import { existsSync, readFileSync } from "node:fs";
    import { pruneScratch, withScratchDir } from ${JSON.stringify(module)};
    const [, mode, root, count, force, now] = process.argv;
    if (mode === "prune")
      for (let i = 0; i < Number(count); i++) pruneScratch([root], force === "true", Number(now) || Date.now());
    if (mode === "churn")
      for (let i = 0; i < Number(count); i++)
        await withScratchDir("t-", 0, (path) => {
          if (!existsSync(path + "/${OWNER}")) throw new Error("lost " + path);
        });
    if (mode === "hold")
      await withScratchDir("t-", 0, (path) => {
        console.log(path);
        if (readFileSync(0, "utf8") !== "") throw new Error("work failed");
      });`,
  python: `
import os, sys, time
from tools import test_scratch
mode, root, count, force, now = sys.argv[1:]
if mode == "prune":
    for _ in range(int(count)):
        test_scratch.prune_scratch([root], force=force == "true", now=float(now) / 1000 or None)
if mode == "churn":
    for _ in range(int(count)):
        with test_scratch.scratch_dir("t-", root) as path:
            if not os.path.exists(path + "/${OWNER}"):
                raise RuntimeError("lost " + path)
if mode == "hold":
    with test_scratch.scratch_dir("t-", root) as path:
        print(path, flush=True)
        if sys.stdin.read():
            raise RuntimeError("work failed")`,
} as const;
type Language = keyof typeof workers;
const languages = ["node", "python"] as const;
const limit = { timeout: PROCESS_HANG_TIMEOUT_MS };

function command(language: Language, ...args: string[]): [string, string[]] {
  const [mode = "", root = "", count = "1", force = "false", now = "0"] = args;
  const values = [mode, root, count, force, now];
  return language === "node"
    ? [process.execPath, ["--input-type=module", "-e", workers.node, ...values]]
    : ["python3", ["-c", workers.python, ...values]];
}

const environment = (root: string): NodeJS.ProcessEnv => ({
  ...process.env,
  AO_TEST_TMPDIR: root,
  AO_SCRATCH_MANAGED_DIR: "",
});

function run(language: Language, root: string, ...args: string[]): void {
  const [mode = "", ...rest] = args;
  const result = spawnSync(...command(language, mode, root, ...rest), {
    cwd: repository,
    encoding: "utf8",
    env: environment(root),
  });
  assert.equal(result.status, 0, result.stderr);
}

function start(t: TestContext, language: Language, root: string, ...args: string[]) {
  const [mode = "", ...rest] = args;
  const child = spawn(...command(language, mode, root, ...rest), {
    cwd: repository,
    detached: true,
    env: environment(root),
    stdio: ["pipe", "pipe", "inherit"],
  });
  t.after(() => child.kill("SIGKILL"));
  return child;
}

async function hold(t: TestContext, language: Language, root: string) {
  const child = start(t, language, root, "hold");
  const [line] = (await once(child.stdout, "data")) as [Buffer];
  return { child, path: line.toString().trimEnd() };
}

async function ended(child: ChildProcess): Promise<number | null> {
  if (child.exitCode === null && child.signalCode === null) await once(child, "exit");
  return child.exitCode;
}

function box(t: TestContext) {
  // Spaces and quotes would break a path that a shell or SQLite parses.
  const outer = mkdtempSync(join(scratchRoot(), "scratch dir '#%?-"));
  const root = join(outer, "root");
  const folder = join(root, user);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  t.after(() => {
    spawnSync("/bin/sh", ["-c", 'find "$0" -type d -exec chmod u+rwx {} \\;', outer]);
    rmSync(outer, { recursive: true, force: true });
  });
  return { outer, root, folder };
}

/** Nested read-only folders, a link to a read-only folder outside and a hard-linked archive. */
function readOnlyTree(outer: string, parent: string): () => void {
  const outside = join(outer, "outside");
  const original = join(outer, "original.jsonl");
  mkdirSync(outside);
  writeFileSync(join(outside, "keep"), "");
  writeFileSync(original, "kept", { mode: 0o444 });
  const deep = join(parent, "ops-frozen", "nested", "closed");
  const inner = join(deep, "inner");
  mkdirSync(inner, { recursive: true });
  writeFileSync(join(inner, "file"), "");
  linkSync(original, join(dirname(deep), "archive.jsonl"));
  symlinkSync(outside, join(dirname(deep), "link"));
  chmodSync(outside, 0o555);
  chmodSync(inner, 0);
  chmodSync(deep, 0);
  chmodSync(dirname(deep), 0o500);
  chmodSync(dirname(dirname(deep)), 0o555);
  return () => {
    assert.equal(statSync(outside).mode & 0o777, 0o555);
    assert.deepEqual(readdirSync(outside), ["keep"]);
    assert.equal(statSync(original).mode & 0o777, 0o444);
    assert.equal(statSync(original).nlink, 1);
  };
}

async function gone(path: string): Promise<void> {
  while (existsSync(path)) await delay(10);
}

const entries = (folder: string) => readdirSync(folder).filter((name) => !name.startsWith(GATE));

for (const language of languages) {
  for (const [end, input, status] of [
    ["success", "", 0],
    ["failure", "fail", 1],
  ] as const) {
    await test(`${language}: a private folder disappears after ${end}`, limit, async (t) => {
      const { outer, root, folder } = box(t);
      chmodSync(folder, 0o755);
      const { child, path } = await hold(t, language, root);
      assert.equal(dirname(path), folder);
      assert.equal(statSync(folder).mode & 0o777, 0o700);
      assert.equal(statSync(path).mode & 0o777, 0o700);
      assert.equal(statSync(join(path, OWNER)).size, 0);
      assert.equal(statSync(join(path, OWNER)).mode & 0o777, 0o600);
      const verify = readOnlyTree(outer, path);
      child.stdin.end(input);
      assert.equal(await ended(child), status);
      assert.equal(existsSync(path), false);
      assert.deepEqual(entries(folder), []);
      verify();
    });
  }

  for (const mode of [0o700, 0o500, 0])
    await test(
      `${language}: a folder of mode ${mode.toString(8)} disappears after SIGKILL of the process group`,
      limit,
      async (t) => {
        const { outer, root, folder } = box(t);
        const { child, path } = await hold(t, language, root);
        const verify = readOnlyTree(outer, path);
        chmodSync(path, mode);
        assert.equal(signalGroup(Number(child.pid), "SIGKILL"), true);
        await ended(child);
        await gone(path);
        assert.deepEqual(entries(folder), []);
        verify();
      },
    );

  await test(
    `${language}: the pruner opens closed folders of dead owners only`,
    limit,
    async (t) => {
      const { outer, root, folder } = box(t);
      const live = await Promise.all(languages.map((other) => hold(t, other, root)));
      const modes = new Map<string, number>();
      const close = (path: string, mode: number) => {
        chmodSync(path, mode);
        modes.set(basename(path), mode);
      };
      const make = (name: string) => {
        mkdirSync(join(folder, name));
        return join(folder, name);
      };
      for (const [name, mode] of [
        ["shut", 0],
        ["read-only", 0o500],
      ] as const) {
        const dead = make(name);
        writeFileSync(join(dead, OWNER), "");
        mkdirSync(join(dead, "inner", "deep"), { recursive: true });
        writeFileSync(join(dead, "inner", "deep", "file"), "");
        chmodSync(join(dead, "inner", "deep"), 0o555);
        chmodSync(join(dead, "inner"), 0);
        chmodSync(dead, mode);
      }
      close(make("young"), 0);
      for (const { path } of live) close(path, 0o600);
      // A lock file that is also a file elsewhere keeps its mode; one that locks still tells who is dead.
      const foreign = join(outer, "foreign.jsonl");
      const shared = join(outer, "shared");
      writeFileSync(foreign, "kept", { mode: 0o444 });
      writeFileSync(shared, "", { mode: 0o640 });
      linkSync(foreign, join(make("foreign"), OWNER));
      linkSync(shared, join(make("shared"), OWNER));
      const archive = join(outer, "archive.jsonl");
      writeFileSync(archive, "kept", { mode: 0o444 });
      utimesSync(archive, 0, 0);
      linkSync(archive, join(folder, "archive.jsonl"));

      run(language, root, "prune", "1", "true");
      assert.deepEqual(entries(folder).toSorted(), ["foreign", ...modes.keys()].toSorted());
      for (const [name, mode] of modes)
        assert.equal(statSync(join(folder, name)).mode & 0o777, mode);
      assert.equal(readFileSync(foreign, "utf8"), "kept");
      assert.equal(statSync(foreign).mode & 0o777, 0o444);
      assert.deepEqual([statSync(shared).mode & 0o777, statSync(shared).nlink], [0o640, 1]);
      assert.deepEqual([statSync(archive).mode & 0o777, statSync(archive).nlink], [0o444, 1]);
      for (const { child } of live) {
        child.stdin.end();
        assert.equal(await ended(child), 0);
      }
    },
  );

  await test(`${language}: the pruner removes dead folders and nothing else`, limit, async (t) => {
    const { outer, root, folder } = box(t);
    const now = Date.now();
    const old = (path: string, age: number) =>
      utimesSync(path, (now - age) / 1_000, (now - age) / 1_000);
    const live = await Promise.all(languages.map((other) => hold(t, other, root)));
    for (const { path } of live) old(path, 9 * HOUR);
    const make = (name: string, parent = folder) => {
      mkdirSync(join(parent, name));
      return join(parent, name);
    };
    writeFileSync(join(make("dead"), OWNER), "");
    const verify = readOnlyTree(outer, join(folder, "dead"));
    writeFileSync(join(make(".dead-half"), OWNER), "");
    // A lock that SQLite cannot use stops only its own entry.
    writeFileSync(join(make("a-corrupt"), OWNER), "not a database".repeat(100));
    make("young");
    old(join(folder, "young"), 5 * HOUR);
    old(make("old"), 7 * HOUR);
    const linked = make("linked", outer);
    symlinkSync(linked, join(folder, "link"));
    symlinkSync(join(outer, "original.jsonl"), join(make("link-lock"), OWNER));
    writeFileSync(join(folder, "file"), "");
    old(join(folder, "file"), 7 * HOUR);
    for (const name of ["tmp.other", "ao-scratch-0", `${user}-x`]) old(make(name, root), 9 * HOUR);

    run(language, root, "prune", "1", "true", String(now));
    const kept = [
      "a-corrupt",
      "link",
      "link-lock",
      "young",
      ...live.map(({ path }) => basename(path)),
    ];
    assert.deepEqual(entries(folder).toSorted(), kept.toSorted());
    assert.deepEqual(
      readdirSync(root).toSorted(),
      [user, "tmp.other", "ao-scratch-0", `${user}-x`].toSorted(),
    );
    verify();

    run(language, root, "prune", "1", "true", String(now + 7 * HOUR));
    const rest = ["a-corrupt", ...live.map(({ path }) => basename(path))];
    assert.deepEqual(entries(folder).toSorted(), rest.toSorted());
    assert.equal(lstatSync(linked).isDirectory(), true);
    verify();
    for (const { child } of live) {
      child.stdin.end();
      assert.equal(await ended(child), 0);
    }
  });

  await test(`${language}: the pruner runs once a minute unless forced`, limit, (t) => {
    const { root, folder } = box(t);
    const dead = join(folder, "dead");
    const now = Date.now();
    const prune = (force: boolean, at: number) => {
      mkdirSync(dead, { recursive: true });
      writeFileSync(join(dead, OWNER), "");
      run(language, root, "prune", "1", String(force), String(at));
      return !existsSync(dead);
    };
    assert.equal(prune(false, now), true);
    assert.equal(prune(false, now + 59_000), false);
    assert.equal(prune(true, now + 59_000), true);
    assert.equal(prune(false, now + 61_000), false);
    assert.equal(prune(false, now + 120_000), true);
  });

  await test(`${language}: refuses a linked user folder and never prunes it`, limit, (t) => {
    const { outer, root, folder } = box(t);
    const target = join(outer, "target");
    mkdirSync(join(target, "dead"), { recursive: true });
    writeFileSync(join(target, "dead", OWNER), "");
    rmSync(folder, { recursive: true });
    symlinkSync(target, folder);
    // A root whose pruning cannot work must not stop the caller.
    mkdirSync(join(outer, "broken", user, GATE), { recursive: true });
    run(language, join(outer, "broken"), "prune", "1", "true");
    run(language, root, "prune", "1", "true");
    const [file, args] = command(language, "hold", root);
    const result = spawnSync(file, args, {
      cwd: repository,
      encoding: "utf8",
      env: environment(root),
      input: "",
    });
    assert.equal(result.status, 1);
    assert.match(
      result.stderr,
      /is not a folder of this user; set AO_TEST_TMPDIR to another folder/u,
    );
    assert.deepEqual(readdirSync(target), ["dead"]);
  });

  await test(`${language}: a pruner never takes a folder from its live owner`, limit, async (t) => {
    const { root, folder } = box(t);
    const pruners = languages.map((other) => start(t, other, root, "prune", "1000000", "true"));
    const owners = languages.map(() => start(t, language, root, "churn", "40"));
    for (const owner of owners) assert.equal(await ended(owner), 0);
    for (const pruner of pruners) {
      assert.equal(pruner.exitCode, null);
      pruner.kill("SIGKILL");
      await ended(pruner);
    }
    // A stopped pruner leaves a shell that still finishes its removal.
    while (entries(folder).length > 0) {
      run(language, root, "prune", "1", "true");
      await delay(10);
    }
  });
}

/** Points this process at `root` until the test ends. */
function useRoot(t: TestContext, root: string): void {
  const names = ["AO_TEST_TMPDIR", "AO_SCRATCH_MANAGED_DIR"];
  const saved = names.map((name) => [name, process.env[name]] as const);
  Object.assign(process.env, { AO_TEST_TMPDIR: root, AO_SCRATCH_MANAGED_DIR: "" });
  t.after(() => {
    for (const [name, value] of saved) {
      if (value === undefined) Reflect.deleteProperty(process.env, name);
      else process.env[name] = value;
    }
  });
}

/** The shells of this process that wait to remove a folder. */
const watchers = () => {
  const found = spawnSync("pgrep", ["-P", String(process.pid), "-f", "read -r line"]);
  assert.ok(found.status === 0 || found.status === 1, String(found.stderr));
  return String(found.stdout).split("\n").filter(Boolean);
};

await test(
  "node: a live folder is safe in its own process and leaves no shell",
  limit,
  async (t) => {
    const { root, folder } = box(t);
    useRoot(t, root);
    const result = await withScratchDir("t-", 0, (path) => {
      pruneScratch([root], true);
      // Closing that attempt must not free the lock for other processes.
      run("python", root, "prune", "1", "true");
      assert.equal(existsSync(join(path, OWNER)), true);
      assert.equal(watchers().length, 1);
      return "done";
    });
    assert.equal(result, "done");
    assert.deepEqual(entries(folder), []);
    while (watchers().length > 0) await delay(10);
  },
);

await test("a managed folder is reused without another level", limit, (t) => {
  const { folder } = box(t);
  const managed = join(folder, "managed");
  const script = (path: string) => `
    import { readdirSync } from "node:fs";
    import { withScratchDir } from ${JSON.stringify(module)};
    await withScratchDir("t-", 0, (path) => console.log(path, readdirSync(path).length));
    console.log(readdirSync(${JSON.stringify(path)}).filter((name) => /^(t-|ao-)/u.test(name)).length);`;
  mkdirSync(join(managed, "inner"), { recursive: true });
  const ownerLock = tryLock(join(managed, OWNER));
  assert.ok(ownerLock !== undefined);
  t.after(() => ownerLock.close());
  const at = (path: string, AO_SCRATCH_MANAGED_DIR: string) =>
    spawnSync(process.execPath, ["--input-type=module", "-e", script(path)], {
      encoding: "utf8",
      env: { ...process.env, AO_TEST_TMPDIR: "", TMPDIR: path, AO_SCRATCH_MANAGED_DIR },
    }).stdout.split("\n");
  const spellings = [
    managed,
    `${managed}/`,
    relative(process.cwd(), managed),
    `${managed}/../managed`,
  ];
  for (const spelling of spellings)
    for (const path of [managed, join(managed, "inner"), join(managed, "missing", "deep")]) {
      const [line = "", left] = at(path, spelling);
      assert.equal(line.startsWith(`${path}/t-`), true, line);
      assert.equal(line.endsWith(" 0"), true, line);
      assert.equal(left, "0");
    }
  // A sibling whose name only starts like the managed folder is not inside it.
  const sibling = `${managed}-x`;
  mkdirSync(sibling);
  // An empty variable is not the working directory.
  for (const AO_SCRATCH_MANAGED_DIR of [managed, ""]) {
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", script(sibling)], {
      cwd: folder,
      encoding: "utf8",
      env: { ...process.env, AO_TEST_TMPDIR: sibling, AO_SCRATCH_MANAGED_DIR },
    });
    assert.equal(result.stdout.startsWith(join(sibling, user, "t-")), true, result.stdout);
  }
});
