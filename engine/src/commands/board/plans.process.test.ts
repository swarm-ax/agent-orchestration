import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { runTick } from "./entry.ts";
import { board, emptyThreads, runCases, tick, type Case } from "./harness.process.test.ts";

// A plans folder that exists: `board` over a folder with no plan, snapshot or conversation state is
// a pure read, and a batch `tick` over it takes the claim lock and rewrites the claim state. Each
// case runs the real orch.py on an identical sandbox and compares exit code, stdout, stderr and
// the whole tree (kind, mode, bytes); defer cases must not create so much as the lock file.
const STATE = ".conversations.tick.json";
const LOCK = STATE + ".lock.sqlite";
const root = process.getuid?.() === 0;
const NOW = ["--now", "2026-03-04T05:06:07Z"];
const folder: Partial<Case> = { homeDirs: ["plans"] };
const claim = (extra: Partial<Case> = {}): Partial<Case> => ({
  ...folder,
  files: { "s.json": emptyThreads },
  ...extra,
});
const stateOf = (days: Record<string, unknown>): string =>
  JSON.stringify({ days, observed_at: "x", alerts: [{ plan: "p" }] });
const withState = (text: string, extra: Partial<Case> = {}): Partial<Case> =>
  claim({ home: { ["plans/" + STATE]: text }, ...extra });
const mutating = (extra: Partial<Case> = {}): Partial<Case> => claim({ mutates: true, ...extra });
const wall = (extra: Partial<Case> = {}): Partial<Case> => mutating({ clock: true, ...extra });
const defers = (extra: Partial<Case> = {}): Partial<Case> => claim({ defers: true, ...extra });
const listing = JSON.stringify({ threads: [], nextCursor: null, total: 0 });
const partial = JSON.stringify({ threads: [], nextCursor: 5, total: 9 });

const cases: Case[] = [
  board("empty default folder", [], folder),
  board("empty default folder with claim nudges", ["--nudge"], folder),
  board("empty folder by flag", ["--plans-dir", "p"], { dirs: ["p"] }),
  board("empty folder by flag, glued", ["--plans-dir=p"], { dirs: ["p"] }),
  board("empty folder with an owner refusal", ["--mine", "two words"], folder),
  board("folder holding only inert entries", [], {
    home: {
      "plans/notes.txt": "x",
      "plans/x.log.md": "# log\n",
      "plans/.board-nudges.json": "garbage",
      "plans/.skill-versions.json": "garbage",
      "plans/.tick.json": "{",
      "plans/sub/y.md": "# nested\n",
    },
    homeLinks: { "plans/dangling": "no-such-target" },
    homeFifos: ["plans/pipe"],
  }),
  board("folder that is a link to a folder", [], {
    homeDirs: ["real"],
    homeLinks: { plans: "real" },
  }),
  board("folder holding a plan", [], { home: { "plans/x.md": "# x\n" } }),
  board("folder holding an empty plan", [], { home: { "plans/x.md": "" } }),
  board("folder holding a plan directory", [], { homeDirs: ["plans/x.md"], defers: true }),
  board("folder holding a legacy snapshot", [], {
    home: { "plans/x.threads.json": "{}" },
    defers: true,
  }),
  board("folder holding conversation state", [], {
    home: { ["plans/" + STATE]: "{}" },
    defers: true,
  }),
  board("folder holding a dangling state link", [], {
    homeLinks: { ["plans/" + STATE]: "gone" },
    homeDirs: ["plans"],
    defers: true,
  }),
  board("empty folder with an owner", ["--mine", "owner-1"], { ...folder, mutates: true }),
  board("empty folder with an owner and claim nudges", ["--mine", "o", "--nudge"], {
    ...folder,
    mutates: true,
  }),
  board("empty folder by a dotted path", ["--plans-dir", "./p"], { dirs: ["p"], defers: true }),
  board("empty folder by a path with dot-dot", ["--plans-dir", "p/../p"], {
    dirs: ["p"],
    defers: true,
  }),
  board("empty folder by a path with a slash", ["--plans-dir", "p/"], {
    dirs: ["p"],
    defers: true,
  }),
  board("empty folder by a path with a double slash", ["--plans-dir", "a//b"], {
    dirs: ["a/b"],
    defers: true,
  }),
  board("default folder beside a folder by flag", ["--plans-dir", "p"], {
    ...folder,
    dirs: ["p"],
    defers: true,
  }),
  board("folder that is a dangling link", [], { homeLinks: { plans: "gone" }, defers: true }),
  board("folder that is a file", [], { home: { plans: "x" }, defers: true }),
  board("folder below a file", ["--plans-dir", "f/x"], { files: { f: "x" }, defers: true }),

  tick("empty folder, claimed with a fixed time", ["--snapshot", "s.json", ...NOW], mutating()),
  tick("empty folder, claimed with the wall clock", ["--snapshot", "s.json"], wall()),
  tick("empty folder by flag", ["--snapshot", "s.json", "--plans-dir", "p", ...NOW], {
    files: { "s.json": emptyThreads },
    dirs: ["p"],
    mutates: true,
  }),
  tick("T3 listing", ["--from", "t3", "l.json", ...NOW], {
    ...folder,
    files: { "l.json": listing },
    mutates: true,
  }),
  tick("T3 listing with the wall clock", ["--from=t3", "l.json"], {
    ...folder,
    files: { "l.json": listing },
    mutates: true,
    clock: true,
  }),
  tick("partial T3 listing", ["--from", "t3", "l.json", ...NOW], {
    ...folder,
    files: { "l.json": partial },
    mutates: true,
  }),
  tick("owner", ["--snapshot", "s.json", "--mine", "owner-1", ...NOW], mutating()),
  tick("offset time", ["--snapshot", "s.json", "--now", "2026-03-04T23:30:00-07:00"], mutating()),
  tick("half-hour offset time", ["--snapshot", "s.json", "--now", "2026-03-04T00:10:00+05:30"], {
    ...mutating(),
  }),
  tick("partial listing key", ["--snapshot", "s.json", ...NOW], {
    ...mutating({
      files: { "s.json": '{"threads": [], "listing": {"coverage": "partial", "harness": "t3"}}' },
    }),
  }),
  tick("open listing key", ["--snapshot", "s.json", ...NOW], {
    ...mutating({ files: { "s.json": '{"threads": [], "listing": {"coverage": "open"}}' } }),
  }),
  tick("listing key that is not an object", ["--snapshot", "s.json", ...NOW], {
    ...mutating({ files: { "s.json": '{"threads": [], "listing": "partial"}' } }),
  }),
  tick("invalid and duplicate rows", ["--snapshot", "s.json", ...NOW], {
    ...mutating({
      files: {
        "s.json": '{"threads": [5, null, {"id": "a b"}, {"id": "a"}, {"id": "a"}, {"id": "b"}]}',
      },
    }),
  }),
  tick("notes beside a partial listing", ["--snapshot", "s.json", ...NOW], {
    ...mutating({
      files: { "s.json": '{"threads": [7], "listing": {"coverage": "partial"}}' },
    }),
  }),
  tick("state with days kept and dropped", ["--snapshot", "s.json", ...NOW], {
    ...withState(
      stateOf({ old: "2026-03-03", today: "2026-03-04", later: "2026-03-05", far: "2999-01-01" }),
      { mutates: true },
    ),
  }),
  tick("state days follow UTC", ["--snapshot", "s.json", "--now", "2026-03-04T23:30:00-07:00"], {
    ...withState(stateOf({ x: "2026-03-05", y: "2026-03-04" }), { mutates: true }),
  }),
  tick("state days with the wall clock", ["--snapshot", "s.json"], {
    ...withState(stateOf({ old: "2000-01-01", far: "2999-01-01" }), { mutates: true, clock: true }),
  }),
  tick("state without days", ["--snapshot", "s.json", ...NOW], {
    ...withState('{"days": {}}', { mutates: true }),
  }),
  tick("state with special key text", ["--snapshot", "s.json", ...NOW], {
    ...withState(
      '{"days": {"a\\"b\\\\c\\n\\u001f\\u007f/": "2999-01-01", "__proto__": "2999-01-02"}}',
      {
        mutates: true,
      },
    ),
  }),
  tick("state with duplicate keys", ["--snapshot", "s.json", ...NOW], {
    ...withState('{"days": {"a": "2999-01-01", "b": "2999-01-02", "a": "2999-01-03"}}', {
      mutates: true,
    }),
  }),
  tick("state that is a long file", ["--snapshot", "s.json", ...NOW], {
    ...withState(
      stateOf(Object.fromEntries(Array.from({ length: 500 }, (_, at) => ["k" + at, "2999-01-01"]))),
      {
        mutates: true,
      },
    ),
  }),
  tick("lock file already there", ["--snapshot", "s.json", ...NOW], {
    ...mutating({ home: { ["plans/" + LOCK]: "" }, homeChmods: { ["plans/" + LOCK]: 0o600 } }),
  }),
  tick("lock file of an earlier release", ["--snapshot", "s.json", ...NOW], {
    ...mutating({ home: { ["plans/" + STATE + ".lock"]: "" } }),
  }),
  tick("lock file with an unusual mode", ["--snapshot", "s.json", ...NOW], {
    ...claim({ home: { ["plans/" + LOCK]: "" }, homeChmods: { ["plans/" + LOCK]: 0o640 } }),
  }),
  tick("state file with an unusual mode", ["--snapshot", "s.json", ...NOW], {
    ...withState(stateOf({}), { mutates: true, homeChmods: { ["plans/" + STATE]: 0o444 } }),
  }),
  tick("inert entries beside the claim", ["--snapshot", "s.json", ...NOW], {
    ...mutating({
      home: {
        "plans/notes.txt": "x",
        "plans/x.log.md": "# log\n",
        "plans/.board-nudges.json": "{",
      },
      homeLinks: { "plans/dangling": "no-such-target" },
      homeFifos: ["plans/pipe"],
    }),
  }),
  tick("legacy snapshot beside the claim", ["--snapshot", "s.json", ...NOW], {
    ...mutating({ home: { "plans/x.threads.json": '{"repo": "a/b", "threads": []}' } }),
  }),
  tick("folder that is a link to a folder", ["--snapshot", "s.json", ...NOW], {
    files: { "s.json": emptyThreads },
    homeDirs: ["real"],
    homeLinks: { plans: "real" },
    mutates: true,
  }),
  tick("umask 077", ["--snapshot", "s.json", ...NOW], { ...mutating(), umask: 0o077 }),
  tick("umask 000", ["--snapshot", "s.json", ...NOW], { ...mutating(), umask: 0o000 }),
  tick("umask 022", ["--snapshot", "s.json", ...NOW], { ...mutating(), umask: 0o022 }),
  tick("a zone that differs but a fixed time", ["--snapshot", "s.json", ...NOW], {
    ...mutating({ vars: { TZ: "Asia/Tokyo" } }),
  }),
  tick("unrelated variables", ["--snapshot", "s.json", ...NOW], {
    ...mutating({ vars: { EXTRA: "1", AGENT_ORCHESTRATION_ASSETS: "ignored" } }),
  }),
  tick("input faults still refuse", ["--snapshot", "missing.json"], folder),
  tick("input without threads still refuses", ["--snapshot", "s.json"], {
    ...folder,
    files: { "s.json": "{}" },
  }),
  tick("missing folder still refuses", ["--snapshot", "s.json", "--plans-dir", "gone", ...NOW], {
    files: { "s.json": emptyThreads },
  }),
  tick("refusals do not read the folder", ["--from", "t3"], folder),
  tick("owner refusal beside a folder", ["--snapshot", "s.json", "--mine", "a b"], claim()),
  tick("single snapshot beside a folder", ["missing.threads.json"], { ...folder, defers: true }),

  tick("folder holding a note", ["--snapshot", "s.json", ...NOW], {
    ...mutating({ home: { "plans/x.md": "# x\n" } }),
  }),
  tick("folder holding a plan directory", ["--snapshot", "s.json", ...NOW], {
    ...defers({ homeDirs: ["plans/x.md"] }),
  }),
  tick("state with an index key", ["--snapshot", "s.json", ...NOW], {
    ...withState('{"days": {"x": "2999-01-01", "2": "2999-01-02"}}', { defers: true }),
  }),
  tick("state with a zero key", ["--snapshot", "s.json", ...NOW], {
    ...withState('{"days": {"0": "2999-01-01"}}', { defers: true }),
  }),
  tick("state with a non-ASCII key", ["--snapshot", "s.json", ...NOW], {
    ...withState('{"days": {"caf\\u00e9": "2999-01-01"}}', { mutates: true }),
  }),
  tick("state with a lone surrogate key", ["--snapshot", "s.json", ...NOW], {
    ...withState('{"days": {"\\ud800": "2999-01-01"}}', { defers: true }),
  }),
  tick("state with a bad day", ["--snapshot", "s.json", ...NOW], {
    ...withState('{"days": {"x": "bad"}}', { defers: true }),
  }),
  tick("state with a day that is not text", ["--snapshot", "s.json", ...NOW], {
    ...withState('{"days": {"x": 5}}', { defers: true }),
  }),
  tick("state that is not JSON", ["--snapshot", "s.json", ...NOW], {
    ...withState("nope", { defers: true }),
  }),
  tick("state that is a list", ["--snapshot", "s.json", ...NOW], {
    ...withState("[]", { defers: true }),
  }),
  tick("state without a days key", ["--snapshot", "s.json", ...NOW], {
    ...withState("{}", { defers: true }),
  }),
  tick("state with a float", ["--snapshot", "s.json", ...NOW], {
    ...withState('{"days": {}, "n": 1.5}', { mutates: true }),
  }),
  tick("state with an oversized integer", ["--snapshot", "s.json", ...NOW], {
    ...withState(`{"days": {}, "n": ${"9".repeat(4500)}}`, { defers: true }),
  }),
  tick("state nested deeper than 100", ["--snapshot", "s.json", ...NOW], {
    ...withState(`{"days": {}, "n": ${"[".repeat(120)}${"]".repeat(120)}}`, { defers: true }),
  }),
  tick("state that is a link", ["--snapshot", "s.json", ...NOW], {
    ...defers({
      homeLinks: { ["plans/" + STATE]: "elsewhere" },
      home: { "plans/elsewhere": "{}" },
    }),
  }),
  tick("state that is a dangling link", ["--snapshot", "s.json", ...NOW], {
    ...defers({ homeLinks: { ["plans/" + STATE]: "gone" } }),
  }),
  tick("state that is a folder", ["--snapshot", "s.json", ...NOW], {
    ...defers({ homeDirs: ["plans/" + STATE] }),
  }),
  tick("state that is a FIFO", ["--snapshot", "s.json", ...NOW], {
    ...defers({ homeFifos: ["plans/" + STATE] }),
  }),
  tick("lock that is a link", ["--snapshot", "s.json", ...NOW], {
    ...defers({ homeLinks: { ["plans/" + LOCK]: "elsewhere" }, home: { "plans/elsewhere": "" } }),
  }),
  tick("lock that is a dangling link", ["--snapshot", "s.json", ...NOW], {
    ...defers({ homeLinks: { ["plans/" + LOCK]: "gone" } }),
  }),
  tick("lock that is a folder", ["--snapshot", "s.json", ...NOW], {
    ...defers({ homeDirs: ["plans/" + LOCK] }),
  }),
  tick("lock that is a FIFO", ["--snapshot", "s.json", ...NOW], {
    ...defers({ homeFifos: ["plans/" + LOCK] }),
  }),
  tick("the wall clock in another zone", ["--snapshot", "s.json"], {
    ...defers({ vars: { TZ: "Asia/Tokyo" } }),
  }),
  tick("the wall clock with an empty zone", ["--snapshot", "s.json"], {
    ...(process.env.TZ === "" ? wall({ vars: { TZ: "" } }) : defers({ vars: { TZ: "" } })),
  }),
  tick("the wall clock with the zone removed", ["--snapshot", "s.json"], {
    ...(process.env.TZ === undefined
      ? wall({ vars: { TZ: undefined } })
      : defers({ vars: { TZ: undefined } })),
  }),
  tick("a steering variable", ["--snapshot", "s.json", ...NOW], {
    ...defers({ vars: { AO_LEDGER_GROUP: "1" } }),
  }),
  tick("a git variable", ["--snapshot", "s.json", ...NOW], {
    ...defers({ vars: { GIT_DIR: "/nonexistent" } }),
  }),
  tick("an orchestration variable", ["--snapshot", "s.json", ...NOW], {
    ...defers({ vars: { AGENT_ORCHESTRATION_LEDGER: "x" } }),
  }),
  tick("a time that needs argparse", ["--snapshot", "s.json", "--now", "2026-03-04"], defers()),
  tick("a time without a zone", ["--snapshot", "s.json", "--now", "2026-03-04T05:06:07"], defers()),
  tick("an empty time", ["--snapshot", "s.json", "--now="], defers()),
  tick("a path with dot-dot", ["--snapshot", "s.json", "--plans-dir", "p/../p", ...NOW], {
    files: { "s.json": emptyThreads },
    dirs: ["p"],
    defers: true,
  }),
  tick("a path with a slash", ["--snapshot", "s.json", "--plans-dir", "p/", ...NOW], {
    files: { "s.json": emptyThreads },
    dirs: ["p"],
    defers: true,
  }),
  tick("a folder beside a default folder", ["--snapshot", "s.json", "--plans-dir", "p", ...NOW], {
    ...folder,
    files: { "s.json": emptyThreads },
    dirs: ["p"],
    mutates: true,
  }),
  tick("a folder that is a file", ["--snapshot", "s.json", "--plans-dir", "p", ...NOW], {
    files: { "s.json": emptyThreads, p: "x" },
    defers: true,
  }),
  tick("a folder below a file", ["--snapshot", "s.json", "--plans-dir", "p/q", ...NOW], {
    files: { "s.json": emptyThreads, p: "x" },
    defers: true,
  }),
  tick("a folder that is a dangling link", ["--snapshot", "s.json", ...NOW], {
    files: { "s.json": emptyThreads },
    homeLinks: { plans: "gone" },
    defers: true,
  }),
  tick("a codex listing", ["--from", "codex", "s.json", ...NOW], claim()),
  tick("rows the port cannot read", ["--snapshot", "s.json", ...NOW], {
    ...defers({
      files: {
        "s.json":
          '{"threads": [{"id": "a", "status": "idle", "last_run_outcome": "unknown", "last_activity_at": "2026-12-01T10:00:00ZZ"}]}',
      },
    }),
  }),
  tick("rows that are invalid", ["--snapshot", "s.json", ...NOW], {
    ...mutating({
      files: {
        "s.json":
          '{"threads": [{"id": "a", "status": "idle", "last_run_outcome": "unknown", "last_activity_at": 5}]}',
      },
    }),
  }),
  tick("a codex row", ["--snapshot", "s.json", ...NOW], {
    ...defers({ files: { "s.json": '{"threads": [{"id": "a", "harness": "codex"}]}' } }),
  }),
];
if (!root)
  cases.push(
    tick("folder that cannot be written, lock already there", ["--snapshot", "s.json", ...NOW], {
      ...claim({ home: { ["plans/" + LOCK]: "" } }),
      homeChmods: { plans: 0o555 },
    }),
    tick("folder that cannot be written", ["--snapshot", "s.json", ...NOW], {
      ...claim(),
      homeChmods: { plans: 0o555 },
    }),
    tick("folder that cannot be read", ["--snapshot", "s.json", ...NOW], {
      ...defers(),
      homeChmods: { plans: 0 },
    }),
    tick("lock that cannot be opened", ["--snapshot", "s.json", ...NOW], {
      ...claim({ home: { ["plans/" + LOCK]: "" } }),
      homeChmods: { ["plans/" + LOCK]: 0 },
    }),
    board("folder that cannot be read", [], { ...folder, homeChmods: { plans: 0 }, defers: true }),
  );

await runCases(cases);

const scripts = new URL("../../../../skills/agent-orchestration/scripts/", import.meta.url)
  .pathname;
/** Python takes the claim lock (argv[1]), says so, runs `body`, then releases it. */
const holding = (body: string): string =>
  `import sys,time\nsys.path.insert(0, ${JSON.stringify(scripts)})\nimport orch_ledger\n` +
  `with orch_ledger._sqlite_lock(sys.argv[1]):\n    print('held',flush=True)\n    ${body}`;

const sandbox = (): {
  dir: string;
  vars: Record<string, string | undefined>;
  env: Parameters<typeof runTick>[1];
} => {
  const dir = mkdtempSync(join(tmpdir(), "board-lock-"));
  mkdirSync(join(dir, "home/plans"), { recursive: true });
  mkdirSync(join(dir, "work"));
  writeFileSync(join(dir, "work/s.json"), emptyThreads);
  // A home of its own: the tier check reads the Codex and Claude settings under it.
  const vars = { PATH: process.env.PATH, TZ: process.env.TZ, HOME: join(dir, "user") };
  const env = {
    cwd: join(dir, "work"),
    assetsPath: join(dir, "home/assets.yaml"),
    home: join(dir, "home"),
    env: vars,
  };
  return { dir, vars, env };
};

await test("the claim waits for a lock another process holds, then releases its own", async (t) => {
  const { dir, env } = sandbox();
  const lock = join(dir, "home/plans", LOCK);
  const holder = spawn("python3", ["-B", "-c", holding("sys.stdin.read()"), lock], {
    stdio: ["pipe", "pipe", "inherit"],
  });
  try {
    await new Promise((done) => holder.stdout.once("data", done));
    const wait = Atomics.wait;
    let released = false;
    const retry = t.mock.method(Atomics, "wait", (...args: Parameters<typeof wait>) => {
      if (!released) released = holder.kill("SIGTERM");
      return wait(...args);
    });
    const result = runTick(["--snapshot", "s.json", ...NOW], env);
    assert.equal(result.status, "handled");
    assert.ok(retry.mock.calls.length > 0, "the claim must retry under the held lock");
    assert.ok(existsSync(join(dir, "home/plans", STATE)));
    const free = spawnSync("python3", ["-B", "-c", holding("pass"), lock]);
    assert.equal(free.status, 0, "the claim must release the lock");
  } finally {
    holder.kill();
    rmSync(dir, { recursive: true, force: true });
  }
});

await test("a state spoiled while the claim waits for the lock is an exit 1, never a deferral", async () => {
  const { dir, env } = sandbox();
  const state = join(dir, "home/plans", STATE);
  const script = holding(
    "time.sleep(0.5); open(sys.argv[2],'w').write('{\"days\": 5}'); time.sleep(0.7)",
  );
  const holder = spawn("python3", ["-c", script, join(dir, "home/plans", LOCK), state], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  try {
    await new Promise((done) => holder.stdout.once("data", done));
    const result = runTick(["--snapshot", "s.json", ...NOW], env);
    if (result.status !== "handled") return assert.fail(`deferred: ${result.reason}`);
    assert.equal(result.exitCode, 1);
    assert.ok(
      (result.stdout + result.stderr).includes("restore access to valid plan and conversation"),
    );
    assert.equal(readFileSync(state, "utf8"), '{"days": 5}');
  } finally {
    holder.kill();
    rmSync(dir, { recursive: true, force: true });
  }
});

await test("the claim needs no lock helper on PATH", () => {
  const { dir, env } = sandbox();
  try {
    const bare = { ...env, env: { TZ: process.env.TZ, HOME: join(dir, "user") } };
    assert.equal(runTick(["--snapshot", "s.json", ...NOW], bare).status, "handled");
    assert.ok(existsSync(join(dir, "home/plans", LOCK)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test("the claim lock excludes a second claim while the first writes", () => {
  const { dir, env } = sandbox();
  try {
    for (let round = 0; round < 3; round++)
      assert.equal(runTick(["--snapshot", "s.json", ...NOW], env).status, "handled");
    const state = readFileSync(join(dir, "home/plans", STATE), "utf8");
    assert.equal(state, '{"days": {}, "observed_at": "2026-03-04T05:06:07+00:00", "alerts": []}\n');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
