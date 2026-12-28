import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  statSync,
  existsSync,
  lstatSync,
  type BigIntStats,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute } from "node:path";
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
  "GIT_COMMON_DIR",
  "GIT_GRAFT_FILE",
  "GIT_CONFIG",
  "GIT_CONFIG_SYSTEM",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_COUNT",
];
const CONFIG_PATH_ENV = ["GIT_CONFIG_GLOBAL", "HOME", "XDG_CONFIG_HOME"];
const GIT_FLAGS = ["--no-replace-objects", "--no-optional-locks", "--no-pager"];
const EXTERNAL_DIRECTIVES = [
  "[include",
  "attributesfile",
  "excludesfile",
  "hookspath",
  "fsmonitor",
];

function classified(args: readonly string[]): readonly string[] {
  const at = args.length - 2;
  return args[at - 2] === "remote" && args[at - 1] === "get-url" && args[at] === "--"
    ? args.toSpliced(at, 1)
    : args;
}

const inside = (root: string, path: string) => path === root || path.startsWith(root + "/");
const from = (cwd: string, path: string) => (isAbsolute(path) ? path : cwd + "/" + path);

function physicalGitCwd(root: string, args: readonly string[], cwd: string): string | undefined {
  try {
    let at = realpathSync.native(cwd);
    for (let i = 0; inside(root, at); i++) {
      const token = args[i] ?? "";
      if (token === "-C") {
        const next = args[++i] ?? "";
        if (next !== "") at = realpathSync.native(from(at, next));
      } else if (token === "-c") i++;
      else if (!GIT_FLAGS.includes(token)) return at;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function staysIn(root: string, path: string): boolean {
  try {
    if (lstatSync(path, { throwIfNoEntry: false }) === undefined)
      return staysIn(root, dirname(path));
    return inside(root, realpathSync.native(path));
  } catch {
    return false;
  }
}

function isPlain(root: string, path: string, plain: (text: string) => boolean): boolean {
  try {
    if (!staysIn(root, path)) return false;
    if (lstatSync(path, { throwIfNoEntry: false }) === undefined) return true;
    return plain(readFileSync(path, "latin1").toLowerCase());
  } catch {
    return false;
  }
}

function gitDirs(root: string, cwd: string): [string, string] | undefined {
  const has = (path: string) => lstatSync(path, { throwIfNoEntry: false });
  const pointer = (base: string, file: string) =>
    from(base, readFileSync(file, "utf8").replace("gitdir:", "").trim());
  try {
    for (let at = cwd; inside(root, at); at = dirname(at)) {
      const dot = has(at + "/.git");
      if (dot === undefined && has(at + "/HEAD") === undefined) continue;
      let own = at;
      if (dot !== undefined) own = dot.isFile() ? pointer(at, at + "/.git") : at + "/.git";
      const shared = has(own + "/commondir") ? pointer(own, own + "/commondir") : own;
      return [own, shared];
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function plainConfig(root: string, cwd: string, env: Readonly<Record<string, string>>): boolean {
  const dirs = gitDirs(root, cwd);
  if (dirs === undefined) return false;
  const [own, shared] = dirs;
  const { GIT_CONFIG_GLOBAL, HOME, XDG_CONFIG_HOME } = env;
  const under = (base: string | undefined, file: string) =>
    base === undefined || base === "" || base === "/dev/null" ? [] : [from(cwd, base) + file];
  const configs = [
    shared + "/config",
    own + "/config.worktree",
    ...under(GIT_CONFIG_GLOBAL, ""),
    ...under(HOME, "/.gitconfig"),
    ...under(HOME, "/.config/git/config"),
    ...under(XDG_CONFIG_HOME, "/git/config"),
  ];
  const local = (text: string) => !EXTERNAL_DIRECTIVES.some((word) => text.includes(word));
  return (
    configs.every((path) => isPlain(root, path, local)) &&
    isPlain(root, shared + "/objects/info/alternates", (text) => text.trim() === "")
  );
}

function readsOutside(root: string, cwd: string, env: Readonly<Record<string, string>>): boolean {
  return (
    env["GIT_CONFIG_NOSYSTEM"] !== "1" ||
    UNCACHED_GIT_ENV.some((key) => env[key] !== undefined) ||
    CONFIG_PATH_ENV.some((key) => {
      const value = env[key] ?? "";
      return value !== "" && value !== "/dev/null" && !staysIn(root, from(cwd, value));
    }) ||
    !plainConfig(root, cwd, env)
  );
}

function copyExit(outcome: Exit): Exit {
  return {
    ...outcome,
    stdout: new Uint8Array(outcome.stdout),
    stderr: new Uint8Array(outcome.stderr),
  };
}

const PER_CALL = ["ledger.jsonl", "receipt", "forge"];

type TreeFs = {
  readdirSync: (path: Buffer, encoding: "latin1") => string[];
  lstatSync: (path: Buffer, options: { bigint: true }) => BigIntStats;
};
const REAL_FS: TreeFs = { readdirSync, lstatSync };
const vanished = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";

function treeStamp(
  dir: string,
  fs: TreeFs = REAL_FS,
): { stamp: string | undefined; escapes: boolean } {
  const entries: string[] = [];
  let escapes = false;
  const bytes = (path: string) => Buffer.from(path, "latin1");
  const top = Buffer.from(dir).toString("latin1");
  const leaves = (link: string) => {
    try {
      return !inside(
        realpathSync.native(bytes(top), "latin1"),
        realpathSync.native(bytes(link), "latin1"),
      );
    } catch {
      return true;
    }
  };
  const walk = (folder: string): boolean => {
    let names: string[];
    try {
      names = fs.readdirSync(bytes(folder), "latin1");
    } catch (error) {
      if (vanished(error)) return false;
      throw error;
    }
    for (const name of names) {
      if (folder === top && PER_CALL.some((prefix) => name.startsWith(prefix))) continue;
      if (name === ".cache") continue;
      const path = folder + "/" + name;
      let stat: BigIntStats;
      try {
        stat = fs.lstatSync(bytes(path), { bigint: true });
      } catch (error) {
        if (vanished(error)) return false;
        throw error;
      }
      entries.push([path, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(" "));
      if (stat.isDirectory() && !walk(path)) return false;
      if (stat.isSymbolicLink() && leaves(path)) escapes = true;
    }
    return true;
  };
  if (!walk(top)) return { stamp: undefined, escapes: true };
  return { stamp: entries.join("\n"), escapes };
}

function memoGitReads(dir: string, onClear: () => void, fs: TreeFs = REAL_FS) {
  const root = realpathSync.native(dir);
  const cache = new Map<string, Exit>();
  let stamp = "";
  let escapes = false;
  const clear = () => {
    cache.clear();
    onClear();
  };
  const state = { hits: 0, misses: 0, replayed: false };
  const exec: Exec = (request) => {
    if (request.env["GIT_OBJECT_DIRECTORY"]?.includes("orch-replay-") === true)
      state.replayed = true;
    const { readOnly } = inspectGitCommand(classified(request.args), request.cwd);
    if (request.file !== "git" || !readOnly) {
      clear();
      return spawnUtf8Exec(request);
    }
    const { timeoutMs } = request;
    const patient =
      timeoutMs === undefined || (Number.isSafeInteger(timeoutMs) && timeoutMs >= 1000);
    const cwd = physicalGitCwd(root, request.args, request.cwd);
    if (!patient || escapes || cwd === undefined || readsOutside(root, cwd, request.env))
      return spawnUtf8Exec(request);
    const key = JSON.stringify([
      request.args,
      cwd,
      Buffer.from(request.input).toString("base64"),
      Object.entries(request.env).sort(([a], [b]) => (a < b ? -1 : 1)),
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
    const now = treeStamp(dir, fs);
    escapes = now.escapes;
    if (now.stamp === undefined) {
      clear();
      stamp = "";
      return;
    }
    if (!ownWrite && now.stamp !== stamp) clear();
    stamp = now.stamp;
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
    execFileSync(
      "git",
      [
        "-c",
        "user.name=test",
        "-c",
        "user.email=test@example.org",
        "-c",
        "gc.auto=0",
        "-c",
        "maintenance.auto=0",
        ...args,
      ],
      { cwd: repo, env, encoding: "utf8" },
    ).trim();
  rawGit("config", "gc.auto", "0");
  rawGit("config", "maintenance.auto", "0");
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
  type Extra = Partial<Parameters<Exec>[0]>;
  const request = (fx: ReturnType<typeof setup>, extra: Extra) => ({
    file: "git",
    args: ["rev-parse", "HEAD"],
    cwd: fx.repo,
    env: fx.env,
    timeoutMs: undefined,
    input: new Uint8Array(),
    ...extra,
  });
  const query = (fx: ReturnType<typeof setup>, extra: Extra = {}) =>
    fx.memo.exec(request(fx, extra));
  const outside = (t: TestContext, fx: ReturnType<typeof setup>) => {
    const path = mkdtempSync(dirname(fx.repo) + "-outside-");
    t.after(() => rmSync(path, { recursive: true, force: true }));
    return path;
  };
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
    assert.equal(text(query(fx, { timeoutMs: 1000 })), fx.head);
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
    for (const key of UNCACHED_GIT_ENV) query(fx, { env: { ...fx.env, [key]: "" } });
    for (const timeoutMs of [0, -1, 999, NaN]) query(fx, { timeoutMs });
    query(fx, { cwd: import.meta.dirname });
    assert.deepEqual([fx.memo.state.misses, fx.memo.state.hits], [1, 0]);
    const lost = { env: { ...fx.env, PATH: "/no-such-path" } };
    assert.equal(query(fx, lost).kind, "error");
    assert.equal(query(fx, lost).kind, "error");
    assert.deepEqual([fx.memo.state.misses, fx.memo.state.hits], [3, 0]);
  });

  void test("a deleted loose object invalidates the Git memo", (t) => {
    const fx = setup(t);
    for (const sha of [fx.base, fx.head]) {
      const args = ["cat-file", "-t", sha];
      fx.memo.sync();
      assert.equal(text(query(fx, { args })), "commit");
      rmSync(fx.repo + "/.git/objects/" + sha.slice(0, 2) + "/" + sha.slice(2), { force: true });
      fx.memo.sync();
      const gone = query(fx, { args });
      assert.equal(gone.kind, "exit");
      assert.notEqual(gone.status, 0);
    }
  });

  void test("the Git memo rejects the timeouts that the direct runner rejects", (t) => {
    const fx = setup(t);
    query(fx);
    for (const timeoutMs of [Infinity, 1000.5]) {
      const outcome = query(fx, { timeoutMs });
      assert.equal(outcome.kind, "error");
      assert.deepEqual(outcome, spawnUtf8Exec(request(fx, { timeoutMs })));
    }
    assert.equal(fx.memo.state.hits, 0);
  });

  void test("the Git memo keys every environment entry", (t) => {
    const fx = setup(t);
    const read = (args: string[], extra: Record<string, string>) =>
      text(query(fx, { args, env: { ...fx.env, ...extra } }));
    const date = ["log", "-1", "--format=%ad", "--date=local", "HEAD"];
    assert.notEqual(read(date, { TZ: "UTC0" }), read(date, { TZ: "EST5" }));
    for (const value of ["one", "two"]) {
      const config = dirname(fx.repo) + "/xdg-" + value;
      mkdirSync(config + "/git", { recursive: true });
      writeFileSync(config + "/git/config", "[demo]\nvalue = " + value + "\n");
      assert.equal(read(["config", "--get", "demo.value"], { XDG_CONFIG_HOME: config }), value);
      read(["rev-parse", "HEAD"], { XDG_CONFIG_HOME: config, GIT_CONFIG_GLOBAL: "/dev/null" });
    }
    assert.equal(fx.memo.state.hits, 0);
  });

  void test("the Git memo does not cache configuration outside the fixture", (t) => {
    const fx = setup(t);
    const away = outside(t, fx);
    const link = dirname(fx.repo) + "/dangling";
    mkdirSync(away + "/git");
    symlinkSync(away + "/git/config", link);
    const args = ["config", "--get", "demo.value"];
    query(fx, { args, env: { ...fx.env, GIT_CONFIG_GLOBAL: link } });
    const cases: [string, string, string][] = [
      ["GIT_CONFIG_GLOBAL", away + "/git/config", away + "/git/config"],
      ["GIT_CONFIG_GLOBAL", link, away + "/git/config"],
      ["XDG_CONFIG_HOME", away, away + "/git/config"],
      ["HOME", away, away + "/.gitconfig"],
    ];
    for (const [key, value, file] of cases)
      for (const content of ["one", "two"]) {
        writeFileSync(file, "[demo]\nvalue = " + content + "\n");
        assert.equal(text(query(fx, { args, env: { ...fx.env, [key]: value } })), content);
      }
    assert.deepEqual([fx.memo.state.misses, fx.memo.state.hits], [0, 0]);
  });

  void test("the Git memo follows -C through a symlink before going up", (t) => {
    const fx = setup(t);
    const away = outside(t, fx);
    const external = (...args: string[]) =>
      execFileSync(
        "git",
        ["-c", "user.name=t", "-c", "user.email=t@example.org", "-C", away, ...args],
        { env: fx.env, encoding: "utf8" },
      ).trim();
    external("init", "-q");
    mkdirSync(away + "/sub");
    symlinkSync(away + "/sub", fx.repo + "/link");
    const args = ["-C", fx.repo + "/link/..", "rev-parse", "HEAD"];
    for (const message of ["one", "two"]) {
      external("commit", "-qm", message, "--allow-empty");
      assert.equal(text(query(fx, { args })), external("rev-parse", "HEAD"));
    }
    assert.deepEqual([fx.memo.state.misses, fx.memo.state.hits], [0, 0]);
  });

  const current = (fx: ReturnType<typeof setup>, extra: Extra) => {
    const answer = text(query(fx, extra));
    assert.equal(answer, text(spawnUtf8Exec(request(fx, extra))));
    return answer;
  };

  void test("the Git memo does not cache a repository that reads other files", (t) => {
    const fx = setup(t);
    const away = outside(t, fx);
    const linked = dirname(fx.repo) + "/linked";
    fx.git("worktree", "add", "--detach", "-q", linked);
    const url = { args: ["remote", "get-url", "--", "origin"] };
    query(fx, url);
    writeFileSync(fx.repo + "/.git/config", "[include]\n\tpath = " + away + "/extra\n", {
      flag: "a",
    });
    for (const host of ["one", "two"]) {
      writeFileSync(
        away + "/extra",
        '[url "https://' + host + '.example/"]\n\tinsteadOf = https://github.com/\n',
      );
      for (const synced of [false, true]) {
        if (synced) fx.memo.sync();
        assert.ok(current(fx, url).includes(host));
        assert.ok(current(fx, { ...url, cwd: linked }).includes(host));
      }
    }
    assert.deepEqual([fx.memo.state.misses, fx.memo.state.hits], [1, 0]);
    writeFileSync(fx.repo + "/.git/config", "[core]\n\tbare = false\n");
    writeFileSync(fx.repo + "/.git/objects/info/alternates", away + "\n");
    query(fx);
    query(fx);
    assert.deepEqual([fx.memo.state.misses, fx.memo.state.hits], [1, 0]);
  });

  void test("the Git memo does not follow a linked global configuration", (t) => {
    const fx = setup(t);
    const away = outside(t, fx);
    symlinkSync(away + "/gitconfig", fx.env["HOME"] + "/.gitconfig");
    const args = ["config", "--get", "demo.value"];
    for (const value of ["one", "two"]) {
      writeFileSync(away + "/gitconfig", "[demo]\nvalue = " + value + "\n");
      for (const synced of [false, true]) {
        if (synced) fx.memo.sync();
        assert.equal(current(fx, { args }), value);
      }
    }
    const included = ["-c", "include.path=" + away + "/gitconfig", ...args];
    assert.equal(current(fx, { args: included }), "two");
    assert.deepEqual([fx.memo.state.misses, fx.memo.state.hits], [0, 0]);
  });

  void test("the Git memo still caches a self-contained global configuration", (t) => {
    const fx = setup(t);
    writeFileSync(fx.env["HOME"] + "/.gitconfig", "[demo]\nvalue = kept\n");
    const args = ["config", "--get", "demo.value"];
    for (let i = 0; i < 2; i++) {
      fx.memo.sync();
      assert.equal(current(fx, { args }), "kept");
    }
    assert.deepEqual([fx.memo.state.misses, fx.memo.state.hits], [1, 1]);
  });

  void test("the Git memo answers like the direct runner on a symlink loop", (t) => {
    const fx = setup(t);
    const loop = dirname(fx.repo) + "/loop";
    symlinkSync("loop", loop);
    const extra = { env: { ...fx.env, GIT_CONFIG_GLOBAL: loop + "/config" } };
    for (const synced of [false, true]) {
      if (synced) fx.memo.sync();
      const outcome = query(fx, extra);
      assert.equal(outcome.kind, "exit");
      assert.deepEqual(outcome, spawnUtf8Exec(request(fx, extra)));
    }
    assert.deepEqual([fx.memo.state.misses, fx.memo.state.hits], [0, 0]);
  });

  void test("the fixture repository disables automatic Git maintenance", (t) => {
    const fx = setup(t);
    assert.equal(fx.git("config", "--get", "gc.auto"), "0");
    assert.equal(fx.git("config", "--get", "maintenance.auto"), "0");
  });

  void test("a transient ENOENT in the tree stamp fails closed in the Git memo", (t) => {
    const fx = setup(t);
    const objects = fx.repo + "/.git/objects";
    writeFileSync(objects + "/maintenance.lock", "");
    const failing = (code: string): TreeFs => ({
      readdirSync: REAL_FS.readdirSync,
      lstatSync: (path, options) => {
        if (path.toString().endsWith("/maintenance.lock"))
          throw Object.assign(new Error(code), { code });
        return REAL_FS.lstatSync(path, options);
      },
    });
    assert.deepEqual(treeStamp(objects, failing("ENOENT")), { stamp: undefined, escapes: true });
    assert.throws(() => treeStamp(objects, failing("EACCES")), { code: "EACCES" });
    let cleared = 0;
    const memo = memoGitReads(objects, () => cleared++, failing("ENOENT"));
    memo.sync();
    memo.sync();
    assert.equal(cleared, 2);
  });
}
