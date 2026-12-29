import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";
import { flock } from "../commands/landing/forge/file-lock.ts";
import { ledgerLines } from "../commands/ledger/reader.ts";
import {
  adapted,
  add,
  approve,
  bridge,
  call,
  cli,
  crossFamily,
  DEFERRED,
  env as fixtureEnv,
  fx,
  keyed,
  ledger,
  live,
  manual,
  operations,
  range,
  receipt,
  REF,
  state,
  stub,
} from "./keyed-gates-fixture.test.ts";

// The advisories that land-check prints once for a forge range. Both engines keep them in a cache
// beside the ledger, under a lock that is a plain file (#3565). Without flock(1) the engine leaves
// that cache to Python, and has no store for a key.

const cache = ledger + ".ci-advisories.json";
const lock = cache + ".lock";
const args = [...adapted, "--write-receipt", join(state, "pr.json")];
const LIMIT = "AGENT_ORCHESTRATION_CI_ADVISORY_CACHE_LIMIT";

/** The live range carries this check, whose status no engine knows. */
const check = (extra = {}): void =>
  fs.writeFileSync(
    live,
    JSON.stringify({ ...range(), draft: true, checks: [{ name: "b", status: "odd", ...extra }] }),
  );

/** The state files that this call may leave, with their mode and content. */
function left(): string[] {
  const names = fs.readdirSync(state).filter((name) => name !== "ledger.jsonl.gates.json");
  return names.sort().map((name) => {
    const path = join(state, name);
    const info = fs.lstatSync(path);
    const mode = (info.mode & 0o777).toString(8);
    if (!info.isFile() || name.endsWith(".sqlite")) return `${name} ${mode}`;
    if ((info.mode & 0o400) === 0) return `${name} ${mode} ${info.size} bytes`;
    return `${name} ${mode} ${fs.readFileSync(path, "utf8")}`;
  });
}

function fresh(prepare: () => void): void {
  fs.rmSync(state, { recursive: true, force: true });
  fs.mkdirSync(state);
  fs.writeFileSync(ledger, "");
  fs.rmSync(join(fx.dir, "calls"), { force: true });
  approve();
  check();
  prepare();
}

type Env = Record<string, string>;
/** What one engine answers and leaves. `before` runs first, in the same state folder. */
function ran(python: boolean, prepare: () => void, line = args, env: Env = {}) {
  fresh(prepare);
  const answer = call(python, line, env);
  return { ...answer, asked: operations(), files: left() };
}

/** TypeScript publishes a receipt under the writer lock of the ledger (#3800). Python takes no such lock. */
const published = (files: string[]) => [...files, "ledger.jsonl.write.lock.sqlite 600"].sort();

function assertLikePython(name: string, prepare: () => void, line = args, env: Env = {}) {
  const python = ran(true, prepare, line, env);
  const expected = { ...python, files: published(python.files) };
  assert.deepEqual(ran(false, prepare, line, env), expected, name);
  return python;
}
const saved = (files: string[]) => files.filter((file) => file.startsWith("ledger.jsonl.ci-"));
const shown = (stdout: string) => stdout.split("advisory: CI at ").length - 1;

void test("a new advisory is printed and saved like Python, after one forge read", (t) => {
  // capability: the host has no /usr/bin/flock, so Python takes this lock
  if (!fs.existsSync(flock)) return t.skip("the host has no /usr/bin/flock");
  const put = (text: string, mode = 0o600) => fs.writeFileSync(cache, text, { mode });
  const link = (target: string) => fs.symlinkSync(target, lock);
  const cases: Record<string, [() => void, Env?]> = {
    "no cache": [() => undefined],
    "a check whose required value is wrong": [() => check({ status: "passed", required: "yes" })],
    "a cache that is not JSON": [() => put("{")],
    "a cache that is no list": [() => put("{}")],
    "a cache that cannot be read": [() => put("[]", 0)],
    "a cache with other values": [() => put('["a", 1, null, "a"]')],
    "a cache past its limit": [() => put('["a", "b"]\n'), { [LIMIT]: "1" }],
    "a limit that is no number": [() => put('["a", "b"]\n'), { [LIMIT]: "x" }],
    "a lock behind a link": [() => (fs.writeFileSync(join(state, "other"), ""), link("other"))],
    "a lock behind a link to nothing": [() => link("other")],
  };
  for (const [name, [prepare, env]] of Object.entries(cases)) {
    t.diagnostic(name);
    const { status, stdout, asked, files } = assertLikePython(name, prepare, args, env);
    assert.deepEqual([status, shown(stdout), asked], [0, 1, ["read"]], name);
    assert.equal(saved(files).length, 2, name);
  }
  assert.deepEqual(
    saved(assertLikePython("no advisory", () => check({ status: "passed" })).files),
    [],
  );
});

void test("a cache or lock that cannot be used prints the advisory and saves nothing", (t) => {
  // capability: the host has no /usr/bin/flock, so Python takes this lock
  if (!fs.existsSync(flock)) return t.skip("the host has no /usr/bin/flock");
  const cases: Record<string, () => void> = {
    "the cache is a folder": () => fs.mkdirSync(cache),
    "the lock is a folder": () => fs.mkdirSync(lock),
    "the lock is read-only": () => fs.writeFileSync(lock, "", { mode: 0o400 }),
    "the lock is a link to itself": () =>
      fs.symlinkSync("ledger.jsonl.ci-advisories.json.lock", lock),
    "the lock is a pipe": () => assert.equal(spawnSync("mkfifo", [lock]).status, 0),
  };
  for (const [name, prepare] of Object.entries(cases)) {
    t.diagnostic(name);
    const { status, stdout, asked, files } = assertLikePython(name, prepare);
    assert.deepEqual([status, shown(stdout), asked], [0, 1, ["read"]], name);
    assert.ok(!files.some((file) => file.includes("ci-advisories.json 600 [")), name);
    if (name === "the cache is a folder") continue;
    // Without its lock nobody reads the cache, so an advisory that it holds is printed again.
    const again = `${name}, and the cache holds the advisory`;
    const before = () => (call(true, args), fs.rmSync(lock), prepare());
    assert.equal(shown(assertLikePython(again, before).stdout), 1, again);
  }
});

void test("the same advisory is printed once, and again with --full", (t) => {
  // capability: the host has no /usr/bin/flock, so Python takes this lock
  if (!fs.existsSync(flock)) return t.skip("the host has no /usr/bin/flock");
  const before = () => assert.equal(shown(call(true, args).stdout), 1);
  const again = assertLikePython("again", before);
  assert.deepEqual([again.status, shown(again.stdout)], [0, 0]);
  const full = ["--full", ...args.slice(1)];
  const all = assertLikePython("full", before, ["land-check", ...full]);
  assert.deepEqual([all.status, shown(all.stdout)], [0, 1]);
  // What TypeScript saved counts for Python too.
  fresh(() => assert.equal(shown(call(false, args).stdout), 1));
  assert.equal(shown(call(true, args).stdout), 0);
});

void test("a landing waits for another process that holds the lock, and reads what it saved", async (t) => {
  // capability: the host has no /usr/bin/flock, so Python takes this lock
  if (!fs.existsSync(flock)) return t.skip("the host has no /usr/bin/flock");
  fresh(() => undefined);
  call(true, args);
  const known = fs.readFileSync(cache, "utf8");
  fresh(() => undefined);
  const save = `echo ready; sleep 1; printf %s '${known}' > '${cache}'`;
  const holder = spawn(flock, ["-x", lock, "sh", "-c", save]);
  t.after(() => holder.kill());
  await new Promise((resolve) => holder.stdout.once("data", resolve));
  const { status, stdout } = call(false, args);
  assert.deepEqual([status, shown(stdout)], [0, 0]);
  assert.equal(fs.readFileSync(cache, "utf8"), known);
});

void test("a landing that goes to Python after the report leaves no cache and no lock", () => {
  // Only Python applies an identity correction, which the landing finds after it read the forge.
  const correction = () =>
    add({ event: "identity-correction", ref: REF, ts: "2026-12-31T10:00:00Z" });
  const before = () => (fresh(correction), left());
  const files = before();
  assert.deepEqual(call(false, args), DEFERRED);
  assert.deepEqual([operations(), left()], [["read"], files]);
  // Python gets the call and still prints the advisory.
  assert.equal(shown(call(true, args).stdout), 1);
  for (const text of ["[12345678901234567890]", "[".repeat(300) + "]".repeat(300)]) {
    fresh(() => fs.writeFileSync(cache, text, { mode: 0o600 }));
    const kept = left();
    assert.deepEqual(call(false, args), DEFERRED, text.slice(0, 9));
    assert.deepEqual(left(), kept);
  }
});

void test("without a working flock(1) the landing goes to Python and changes no file", () => {
  const hooks: Record<string, () => void> = {
    // No lock file yet, so nothing but the program itself is looked at.
    'const real = fs.accessSync; fs.accessSync = (path, ...rest) => { if (path === flock) throw new Error("missing"); return real(path, ...rest); };':
      () => undefined,
    "const real = child.spawnSync; child.spawnSync = (file, ...rest) => file === flock ? { status: 71 } : real(file, ...rest);":
      () => fs.writeFileSync(lock, ""),
  };
  for (const [hook, prepare] of Object.entries(hooks)) {
    const text = `import fs from "node:fs"; import child from "node:child_process";
import { syncBuiltinESMExports } from "node:module"; const flock = "/usr/bin/flock";
${hook} syncBuiltinESMExports();`;
    const env = { NODE_OPTIONS: "--import=data:text/javascript," + encodeURIComponent(text) };
    fresh(prepare);
    const files = left();
    assert.deepEqual(call(false, args, env), DEFERRED, hook);
    assert.deepEqual([operations(), left()], [["read"], files], hook);
  }
});

void test("the check of a stored success refreshes the cache and keeps the receipt", (t) => {
  // capability: the host has no /usr/bin/flock, so Python takes this lock
  if (!fs.existsSync(flock)) return t.skip("the host has no /usr/bin/flock");
  const line = keyed(args);
  const stored = () => {
    check({ status: "passed" });
    assert.equal(call(true, line).status, 0);
    fs.rmSync(join(fx.dir, "calls"), { force: true });
  };
  const digest = () => createHash("sha256").update(JSON.stringify(receipt())).digest("hex");
  const cases: Record<string, [() => void, number, number]> = {
    "a new advisory": [() => (stored(), check()), 2, 0],
    "no advisory": [stored, 0, 0],
    "a lock that is a folder": [() => (stored(), check(), fs.mkdirSync(lock)), 1, 0],
    "another head": [
      () => (stored(), fs.writeFileSync(live, JSON.stringify(range(fx.base)))),
      0,
      3,
    ],
  };
  for (const [name, [prepare, count, status]] of Object.entries(cases)) {
    t.diagnostic(name);
    const seen: string[] = [];
    const before = () => (prepare(), seen.push(digest()));
    // A receipt names its run, so each engine checks one that Python wrote in the same state.
    const files = [true, false].map((python) => {
      const answer = ran(python, before, line);
      assert.deepEqual([answer.status, answer.asked], [status, ["read"]], `${name} ${python}`);
      seen.push(digest());
      return [answer.stdout, answer.stderr, saved(answer.files)];
    });
    assert.deepEqual(files[1], files[0], name);
    assert.equal(saved(files[1]?.[2] as string[]).length, count, name);
    assert.equal(seen[0], seen[1], name);
    assert.equal(seen[2], seen[3], name);
  }
  assert.equal([...ledgerLines(ledger)].length, 1);
});

void test("a JSON-RPC call saves the cache like Python", (t) => {
  // capability: the host has no /usr/bin/flock, so Python takes this lock
  if (!fs.existsSync(flock)) return t.skip("the host has no /usr/bin/flock");
  const params = { command: "land-check", argv: keyed(args).slice(1) };
  const input = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "mutate", params }) + "\n";
  const before = () => {
    check({ status: "passed" });
    assert.equal(call(true, keyed(args)).status, 0);
    check();
  };
  const answers = [
    ["python3", "-IB", bridge],
    [process.execPath, cli, "--rpc"],
  ].map((line) => {
    fresh(before);
    const PATH = line[0] === "python3" ? fx.env.PATH : stub + ":" + fx.env.PATH;
    const done = spawnSync(line[0] ?? "", line.slice(1), {
      cwd: fx.repo,
      env: { ...fixtureEnv, PATH, AO_NO_DAEMON: "1" },
      input,
      encoding: "utf8",
      timeout: PROCESS_HANG_TIMEOUT_MS,
    });
    const { result } = JSON.parse(done.stdout) as { result: { status: number; stdout: string } };
    const files = saved(left());
    assert.deepEqual([result.status, files.length], [0, 2]);
    return [shown(result.stdout), files];
  });
  assert.deepEqual(answers[1], answers[0]);
});

void test("a keyed landing that empties the gate index names no file", (t) => {
  // capability: the host has no /usr/bin/flock, so Python takes this lock
  if (!fs.existsSync(flock)) return t.skip("the host has no /usr/bin/flock");
  const line = keyed(manual);
  const named = [true, false].map((python) => {
    fs.rmSync(state, { recursive: true, force: true });
    fs.mkdirSync(state);
    fs.writeFileSync(ledger, "");
    crossFamily();
    call(true, ["land-check", "--ref", REF, "--risk", "high", "--repo-dir", fx.repo]);
    assert.ok(fs.existsSync(ledger + ".gates.json"));
    fs.writeFileSync(
      fx.assets,
      fs.readFileSync(fx.assets, "utf8").replace("risk: true", "risk: false"),
    );
    assert.equal(call(python, line).status, 0);
    assert.ok(!fs.existsSync(ledger + ".gates.json"));
    return receipt().files;
  });
  assert.deepEqual(named, [[], []]);
});
