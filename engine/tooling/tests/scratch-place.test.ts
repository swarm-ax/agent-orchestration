import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { rootFor, withScratchDir } from "../scratch-dir.ts";
import { placeScratch } from "../scratch-place.ts";
import { scratchRoot } from "../scratch-root.ts";

type Sizes = Record<string, number>;
type State = { free: Sizes; memory: [number, number] };
type Case = State & {
  name: string;
  estimate: number;
  env: NodeJS.ProcessEnv;
  mounts: string;
  prunes: number;
  after?: Partial<State>;
  links?: Record<string, string>;
  root?: string;
  error?: string;
};
const MIB = 2 ** 20;
// tests/test_scratch_place.py runs the same table. Sizes are in MiB.
const table = JSON.parse(
  fs.readFileSync(
    join(import.meta.dirname, "../../../tests/fixtures/scratch-placement.json"),
    "utf8",
  ),
) as {
  mounts: Record<string, string>;
  paths: { name: string; path: string; ram: boolean }[];
  cases: Case[];
};

for (const item of table.cases)
  void test(`placement: ${item.name}`, () => {
    let state: State = item;
    let prunes = 0;
    const place = () =>
      placeScratch(item.estimate * MIB, {
        env: item.env,
        mounts: table.mounts[item.mounts] ?? "",
        real: (root) => item.links?.[root] ?? root,
        free: (root) => {
          const size = state.free[root];
          return size === undefined ? undefined : size * MIB;
        },
        memory: () => {
          const [share, full] = state.memory;
          return { share, full };
        },
        prune: () => {
          prunes += 1;
          state = { ...state, ...item.after };
        },
      });
    if (item.error === undefined) assert.equal(place(), item.root);
    else assert.throws(place, { message: item.error });
    assert.equal(prunes, item.prunes);
  });

const SHM = "tmpfs /dev/shm tmpfs rw,nosuid,nodev 0 0";
const RUN = "tmpfs /run/agent-test-tmp tmpfs rw,nosuid,nodev 0 0";

/** Gives this process `env` and no other variable that placement reads. */
function useEnvironment(t: TestContext, env: NodeJS.ProcessEnv): void {
  const names = [
    "CI",
    "GITHUB_ACTIONS",
    "RUNNER_ENVIRONMENT",
    // `os.tmpdir()` also reads TMP and TEMP, and the test runner sets them.
    "TMPDIR",
    "TMP",
    "TEMP",
    "AO_TEST_TMPDIR",
    "AO_SCRATCH_MANAGED_DIR",
    "AO_SCRATCH_MAX_BYTES",
    "AO_SCRATCH_RAM_MAX_BYTES",
  ];
  const saved = names.map((name) => [name, process.env[name]] as const);
  t.after(() => {
    for (const [name, value] of saved) {
      if (value === undefined) Reflect.deleteProperty(process.env, name);
      else process.env[name] = value;
    }
  });
  for (const name of names) Reflect.deleteProperty(process.env, name);
  Object.assign(process.env, env);
}

/** Gives this process other mounts, free MiB per folder (negative: read-only), variables and files. */
function runner(
  t: TestContext,
  mounts: string,
  free: Sizes,
  env: NodeJS.ProcessEnv,
  files: Record<string, string> = {},
): string[] {
  useEnvironment(t, env);
  const { readFileSync, accessSync, statfsSync, lstatSync, realpathSync } = fs;
  const seen: string[] = [];
  t.after(() => {
    Object.assign(fs, {
      readFileSync,
      accessSync,
      statfsSync,
      lstatSync,
      realpathSync,
    });
    syncBuiltinESMExports();
  });
  const size = (path: unknown): number => {
    const found = free[String(path)];
    if (found === undefined) throw new Error("ENOENT");
    return found;
  };
  Object.assign(fs, {
    readFileSync: (path: string) => (path === "/proc/self/mounts" ? mounts : (files[path] ?? "")),
    realpathSync: (path: string) => files[path] ?? path,
    accessSync: (path: unknown) => {
      if (size(path) < 0) throw new Error("EACCES");
    },
    statfsSync: (path: string) => ({ bavail: Math.abs(size(path)), bsize: MIB }),
    // The pruner starts with this call; the real scratch folders of the host stay out of its reach.
    lstatSync: (path: string) => {
      seen.push(path);
      throw new Error("ENOENT");
    },
  });
  syncBuiltinESMExports();
  return seen;
}

const skip = process.platform === "linux" ? false : "the order reads /proc/self/mounts";
const actions = { CI: "true", GITHUB_ACTIONS: "true" };
for (const [kind, root] of [
  ["github-hosted", "/dev/shm"],
  ["self-hosted", "/var/tmp"],
] as const)
  void test(`small work on a ${kind} runner goes to ${root}`, { skip }, (t) => {
    const free = { "/dev/shm": 9_000, "/var/tmp": 90_000 };
    runner(t, SHM, free, { ...actions, RUNNER_ENVIRONMENT: kind });
    assert.equal(rootFor(2 ** 29), root);
    assert.equal(rootFor(2 ** 29 + 1), "/var/tmp");
  });

void test("the host's memory, links and permissions decide too", { skip }, (t) => {
  const free = {
    "/run/agent-test-tmp": 9_000,
    "/home/me/tmp": 9_000,
    "/var/tmp": -9_000,
    "/tmp": 9_000,
  };
  const files: Record<string, string> = {
    "/home/me/tmp": "/run/agent-test-tmp",
    "/sys/fs/cgroup/memory.max": "100",
  };
  runner(t, RUN, free, { TMPDIR: "/home/me/tmp" }, files);
  // Without memory.stat the whole use counts and the limit stays the same.
  for (const stat of ["anon 1", ""]) {
    files["/sys/fs/cgroup/memory.stat"] = stat;
    files["/sys/fs/cgroup/memory.current"] = "69";
    assert.equal(rootFor(2 ** 29), "/home/me/tmp");
    assert.equal(rootFor(2 ** 29 + 1), "/tmp");
    files["/sys/fs/cgroup/memory.current"] = "70";
    assert.equal(rootFor(2 ** 29), "/tmp");
  }
});

void test("missing folders count by the links above them", { skip }, (t) => {
  const outer = fs.realpathSync(fs.mkdtempSync(join(scratchRoot(), "scratch-place-")));
  useEnvironment(t, {});
  const read = fs.readFileSync;
  t.after(() => {
    fs.readFileSync = read;
    syncBuiltinESMExports();
    fs.rmSync(outer, { recursive: true });
  });
  for (const name of ["ram", "disk"]) fs.mkdirSync(join(outer, name));
  for (const [link, target] of [
    ["link", "ram"],
    ["again", "link"],
    ["disk/inner", "ram"],
    ["ram/out", "disk"],
  ] as const)
    fs.symlinkSync(join(outer, target), join(outer, link));
  const mounts = ["ram", "disk/hidden"].map((point) => `tmpfs ${outer}/${point} tmpfs rw 0 0\n`);
  fs.readFileSync = (() => mounts.join("")) as unknown as typeof read;
  syncBuiltinESMExports();
  for (const { name, path, ram } of table.paths) {
    const root = join(outer, path);
    process.env["AO_TEST_TMPDIR"] = root;
    const place = () => rootFor(3 * 2 ** 30);
    const limit = /needs 3072 MiB, more than the limit of 2048 MiB in RAM/u;
    if (ram) assert.throws(place, limit, name);
    else assert.equal(place(), root, name);
  }
});

void test("without room the work does not start and nothing is written", { skip }, async (t) => {
  const seen = runner(t, RUN, { "/run/agent-test-tmp": 100, "/var/tmp": 100 }, {});
  await assert.rejects(
    withScratchDir("t-", 2 ** 31, () => assert.fail("the work must not run")),
    {
      message:
        "error: no folder on disk has the 4096 MiB free that scratch needs " +
        "(/var/tmp: 100 MiB free, /tmp: not usable); action: free space there or " +
        "run again with AO_TEST_TMPDIR=<folder on disk with 4096 MiB free>",
    },
  );
  const folders = ["/run/agent-test-tmp", "/var/tmp", "/tmp", "/dev/shm"].map((root) =>
    join(root, `ao-scratch-${String(process.getuid?.())}`),
  );
  assert.deepEqual(new Set(seen), new Set(folders));
  // Work of this size does not ask for RAM, so only the full disk calls the pruner.
  assert.equal(seen.length, folders.length);
});
