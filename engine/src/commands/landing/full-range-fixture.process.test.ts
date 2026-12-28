import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  statSync,
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { test, type TestContext } from "node:test";

import { spawnUtf8Exec, type Exec } from "../../core/entry.ts";
import { inspectGitCommand } from "../review/diff-git-memo.process.test.ts";
import { landCheckCmd } from "./entry-p9b.ts";
import { cleanRow, makeRepoFixture, runPy } from "./node-compositor-fixture.test.ts";
export { ref, findings, setup };
const ref = "github.com/org/demo#7";
type Row = Record<string, unknown>;
const findings = { result: "findings", finding_classes: { "false-pass": 1 } };
type Exit = Extract<ReturnType<Exec>, { kind: "exit" }>;
const UNCACHED_GIT_ENV = [
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_INDEX_FILE",
  "GIT_DIR",
  "GIT_WORK_TREE",
];

function classified(args: readonly string[]): readonly string[] {
  const at = args.length - 2;
  return args[at - 2] === "remote" && args[at - 1] === "get-url" && args[at] === "--"
    ? args.toSpliced(at, 1)
    : args;
}

function keyEnv(env: Readonly<Record<string, string>>): [string, string][] {
  const home = env["GIT_CONFIG_GLOBAL"] !== "/dev/null";
  return Object.entries(env)
    .filter(
      ([key]) =>
        key.startsWith("GIT_") ||
        ["PATH", "LC_ALL", "LANG"].includes(key) ||
        (home && (key === "HOME" || key === "XDG_CONFIG_HOME")),
    )
    .sort(([a], [b]) => (a < b ? -1 : 1));
}

function copyExit(outcome: Exit): Exit {
  return {
    ...outcome,
    stdout: new Uint8Array(outcome.stdout),
    stderr: new Uint8Array(outcome.stderr),
  };
}

const PER_CALL = ["ledger.jsonl", "receipt", "forge"];

function treeStamp(dir: string): string {
  const entries: string[] = [];
  const bytes = (path: string) => Buffer.from(path, "latin1");
  const top = Buffer.from(dir).toString("latin1");
  const walk = (folder: string) => {
    for (const name of readdirSync(bytes(folder), "latin1")) {
      if (folder === top && PER_CALL.some((prefix) => name.startsWith(prefix))) continue;
      if (name === ".cache" || (name === "objects" && folder.endsWith("/.git"))) continue;
      const path = folder + "/" + name;
      const stat = lstatSync(bytes(path), { bigint: true });
      entries.push([path, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(" "));
      if (stat.isDirectory()) walk(path);
    }
  };
  walk(top);
  return entries.join("\n");
}

function memoGitReads(dir: string, onClear: () => void) {
  const root = realpathSync(dir);
  const cache = new Map<string, Exit>();
  let stamp = "";
  const clear = () => {
    cache.clear();
    onClear();
  };
  const state = { hits: 0, misses: 0, replayed: false };
  const exec: Exec = (request) => {
    if (request.env["GIT_OBJECT_DIRECTORY"]?.includes("orch-replay-") === true)
      state.replayed = true;
    const { readOnly, effectiveCwd } = inspectGitCommand(classified(request.args), request.cwd);
    if (request.file !== "git" || !readOnly) {
      clear();
      return spawnUtf8Exec(request);
    }
    const { timeoutMs } = request;
    const patient = timeoutMs === undefined || timeoutMs === Infinity;
    if (
      (!patient && !(Number.isFinite(timeoutMs) && timeoutMs >= 1000)) ||
      UNCACHED_GIT_ENV.some((key) => request.env[key] !== undefined) ||
      (effectiveCwd !== root && !effectiveCwd.startsWith(root + "/"))
    )
      return spawnUtf8Exec(request);
    const key = JSON.stringify([
      request.args,
      effectiveCwd,
      Buffer.from(request.input).toString("base64"),
      keyEnv(request.env),
    ]);
    const hit = cache.get(key);
    if (hit !== undefined) {
      state.hits++;
      return copyExit(hit);
    }
    state.misses++;
    const outcome = spawnUtf8Exec(request);
    if (outcome.kind !== "exit") return outcome;
    cache.set(key, copyExit(outcome));
    return copyExit(outcome);
  };
  const sync = (ownWrite = false) => {
    const now = treeStamp(dir);
    if (!ownWrite && now !== stamp) clear();
    stamp = now;
  };
  return { exec, clear, sync, state };
}
function setup(t: TestContext, options = ""): ReturnType<typeof fixture> {
  return fixture(t, options);
}
function fixture(t: TestContext, options: string) {
  const fx = makeRepoFixture(
    "## Orchestration\n- Repo-name: demo\n- Land: squash merge\n" + options,
  );
  const { repo, dir, env, assets, base, head } = fx;
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const rawGit = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.org", ...args], {
      cwd: repo,
      env,
      encoding: "utf8",
    }).trim();
  let originMainRef: string | undefined = base;
  let cachedHead: string | undefined = head;
  const memo = memoGitReads(dir, () => {
    originMainRef = undefined;
    cachedHead = undefined;
  });
  const git = (...args: string[]) => {
    memo.clear();
    return rawGit(...args);
  };
  const commit = (file: string) => {
    writeFileSync(repo + "/" + file, "new content\n");
    git("add", file);
    git("commit", "-qm", "change");
    return git("rev-parse", "HEAD");
  };
  const ledger = dir + "/ledger.jsonl",
    receipt = dir + "/receipt",
    state = dir + "/forge";
  const args = [
    "--target",
    ref,
    "--ref",
    ref,
    "--repo-dir",
    repo,
    "--risk",
    "low",
    "--forge-state",
    state,
    "--ledger",
    ledger,
    "--assets",
    assets,
    "--write-receipt",
    receipt,
  ];
  /** The TypeScript result alone. A defer leaves the ledger and every other file as they were. */
  function native(rows: Row[], b = base) {
    memo.sync();
    if (originMainRef !== b) {
      memo.clear();
      rawGit("update-ref", "refs/remotes/origin/main", b);
      originMainRef = b;
      memo.sync(true);
    }
    const at = args.indexOf("--repo-dir");
    const moved = at >= 0 && args[at + 1] !== repo;
    if (moved || cachedHead === undefined) cachedHead = rawGit("rev-parse", "HEAD");
    writeFileSync(
      state,
      JSON.stringify({
        repo: "github.com/org/demo",
        target: ref,
        base: b,
        head: cachedHead,
        base_ref: "main",
        draft: false,
        merge_queue: false,
      }),
    );
    const before = rows.map((r) => JSON.stringify(r) + "\n").join("");
    writeFileSync(ledger, before);
    rmSync(receipt, { force: true });
    const files = readdirSync(dir);
    const objectStamp = () => statSync(repo + "/.git/objects", { bigint: true }).mtimeNs;
    const beforeObjects = objectStamp();
    memo.state.replayed = false;
    const actual = landCheckCmd(args, { exec: memo.exec, cwd: repo, env });
    if (actual.status === "defer") {
      assert.equal(memo.state.replayed, false, actual.reason);
      assert.equal(
        objectStamp(),
        beforeObjects,
        "Git created objects or transient directories before defer",
      );
      assert.deepEqual(Object.keys(actual).sort(), ["reason", "status"]);
      assert.deepEqual(readdirSync(dir), files);
      assert.equal(readFileSync(ledger, "utf8"), before);
    }
    return { actual, before, files };
  }
  function run(rows: Row[], b = base) {
    const { actual, before, files } = native(rows, b);
    const read = () =>
      existsSync(receipt) ? (JSON.parse(readFileSync(receipt, "utf8")) as Row) : null;
    const saved = read();
    for (const name of readdirSync(dir))
      if (name.startsWith("ledger.jsonl.") && !files.includes(name))
        rmSync(dir + "/" + name, { force: true, recursive: true });
    const written = readFileSync(ledger, "utf8").slice(before.length);
    rmSync(receipt, { force: true });
    writeFileSync(ledger, before);
    const py = runPy(args, repo, env);
    return {
      actual,
      py,
      saved,
      expected: read(),
      written,
      oracle: readFileSync(ledger, "utf8").slice(before.length),
    };
  }
  function parity(rows: Row[], code: number, b = base, pattern?: string) {
    const { actual, py, saved, expected } = run(rows, b);
    assert.equal(py.exitCode, code, py.stdout + py.stderr);
    if (pattern !== undefined) assert.ok(py.stdout.includes(pattern), py.stdout);
    assert.deepEqual(actual, { status: "handled", ...py });
    if (!code) {
      assert.ok(expected);
      assert.deepEqual(saved, expected);
    }
  }
  return {
    args,
    repo,
    env,
    ledger,
    memo,
    native,
    run,
    parity,
    git,
    commit,
    base,
    head,
    first: cleanRow(ref, base, head, "one"),
  };
}

if (import.meta.main) {
  const query = (fx: ReturnType<typeof setup>, extra: Partial<Parameters<Exec>[0]> = {}) =>
    fx.memo.exec({
      file: "git",
      args: ["rev-parse", "HEAD"],
      cwd: fx.repo,
      env: fx.env,
      timeoutMs: undefined,
      input: new Uint8Array(),
      ...extra,
    });
  const text = (outcome: ReturnType<Exec>) => {
    assert.equal(outcome.kind, "exit");
    return Buffer.from(outcome.stdout).toString().trim();
  };

  void test("the Git memo answers a repeated read with copies no caller can poison", (t) => {
    const fx = setup(t);
    const first = query(fx);
    assert.equal(text(first), fx.head);
    assert.equal(first.kind, "exit");
    first.stdout.fill(0);
    const second = query(fx);
    assert.equal(text(second), fx.head);
    assert.equal(second.kind, "exit");
    second.stdout.fill(0);
    assert.equal(text(query(fx, { timeoutMs: Infinity })), fx.head);
    assert.deepEqual([fx.memo.state.misses, fx.memo.state.hits], [1, 2]);
    const url = ["remote", "get-url", "--", "origin"];
    query(fx, { args: url });
    query(fx, { args: url });
    query(fx);
    assert.deepEqual([fx.memo.state.misses, fx.memo.state.hits], [2, 4]);
  });

  void test("every write invalidates the Git memo", (t) => {
    const fx = setup(t);
    assert.equal(text(query(fx)), fx.head);
    const tip = fx.commit("later");
    assert.equal(text(query(fx)), tip);
    fx.git("update-ref", "refs/heads/feat", fx.head);
    assert.equal(text(query(fx)), fx.head);
    query(fx, { args: ["update-ref", "refs/heads/feat", tip] });
    assert.equal(text(query(fx)), tip);
    fx.memo.sync();
    query(fx);
    writeFileSync(fx.repo + "/.git/refs/heads/feat", fx.head + "\n");
    fx.memo.sync();
    assert.equal(text(query(fx)), fx.head);
    assert.equal(fx.memo.state.hits, 0);
  });

  void test("native restores origin/main and HEAD after a write outside it", (t) => {
    const fx = setup(t);
    const read = (name: string) => fx.git("rev-parse", name);
    const state = () =>
      JSON.parse(
        readFileSync(fx.args[fx.args.indexOf("--forge-state") + 1] as string, "utf8"),
      ) as Row;
    fx.native([]);
    fx.git("update-ref", "refs/remotes/origin/main", fx.head);
    const tip = fx.commit("later");
    fx.native([]);
    assert.equal(read("refs/remotes/origin/main"), fx.base);
    assert.equal(state()["head"], tip);
    fx.native([], fx.head);
    assert.equal(read("refs/remotes/origin/main"), fx.head);
  });

  void test("the Git memo bypasses replay, redirected state, broken PATH and short timeouts", (t) => {
    const fx = setup(t);
    query(fx);
    const replay = { ...fx.env, GIT_OBJECT_DIRECTORY: fx.repo + "/.git/objects/orch-replay-x" };
    assert.equal(fx.memo.state.replayed, false);
    query(fx, { env: replay });
    assert.equal(fx.memo.state.replayed, true);
    query(fx, { env: replay });
    query(fx, { env: { ...fx.env, GIT_DIR: fx.repo + "/.git" } });
    for (const timeoutMs of [0, -1, 999, NaN]) query(fx, { timeoutMs });
    query(fx, { cwd: import.meta.dirname });
    assert.deepEqual([fx.memo.state.misses, fx.memo.state.hits], [1, 0]);
    const lost = { env: { ...fx.env, PATH: "/no-such-path" } };
    assert.equal(query(fx, lost).kind, "error");
    assert.equal(query(fx, lost).kind, "error");
    assert.deepEqual([fx.memo.state.misses, fx.memo.state.hits], [3, 0]);
  });
}
