import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { spawnExec, type Exec, type ExecOutcome } from "../../core/entry.ts";
import { tryLockDb } from "../shared/lock-db.ts";
import { landCheckCmd, nodeCompositorPorts } from "./entry-p9b.ts";
import { recheckLedger } from "./forge/entry.ts";

const json = (r: unknown) => JSON.stringify(r) + "\n";
const usage = json({ event: "usage" });
const archive = (p: string) => p + ".archive-0000000000000001";
function scratch(t: TestContext) {
  const dir = fs.mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "landing-tail-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, path: join(dir, "ledger.jsonl"), env: { HOME: dir, PATH: process.env.PATH } };
}

for (const host of ["github.com", "gitlab.com"]) {
  void test(`physical positions across sparse archives and live rows on ${host}`, (t) => {
    const { dir, path, env } = scratch(t);
    const row = json({ event: "review-round", ref: host + "/org/demo#7" });
    fs.writeFileSync(archive(path), usage + "\n" + row + usage + row + usage);
    fs.writeFileSync(path, usage + row + usage + row + usage);
    const ports = nodeCompositorPorts({ cwd: dir, env, out: () => undefined });
    ports.withSnapshot(path, (s) => {
      s.ensureLoaded();
      const entries = ports.readReviewEntries(path);
      assert.ok(entries.every(([, r]) => r.get("ref") === host + "/org/demo#7"));
      assert.deepEqual(
        entries.map(([pos]) => pos),
        [2, 4, 7, 9],
      );
    });
  });
}
for (const archived of [true, false]) {
  void test(`malformed initial row never becomes evidence (archive=${archived})`, (t) => {
    const { dir, path, env } = scratch(t);
    fs.writeFileSync(path, usage);
    fs.writeFileSync(archived ? archive(path) : path, "[]\n");
    const ports = nodeCompositorPorts({ cwd: dir, env, out: () => undefined });
    ports.withSnapshot(path, (s) => {
      assert.throws(() => s.ensureLoaded(), { message: "malformed ledger row" });
      fs.appendFileSync(path, usage);
      assert.throws(() => s.ensureLoaded(), { message: "malformed ledger row" });
    });
  });
}

void test("execution recheck advances irrelevant tails and releases before reload", () => {
  for (const relevant of [true, false]) {
    const calls: string[] = [];
    const a = {
      _landing_evidence_revision: 1,
      _revalidate_ledger_decision: () => {
        calls.push("validate");
        return null;
      },
    };
    const ports = {
      lock: <T>(_d: number | undefined, work: () => T) => {
        calls.push("lock");
        try {
          return work();
        } finally {
          calls.push("release");
        }
      },
      revision: () => 2,
      refreshLocked: () => calls.push("invalidate"),
      advanceIfUnaffected: () => !relevant,
      reloadUnlocked: () => {
        calls.push("reload");
        return 2;
      },
    };
    assert.equal(
      recheckLedger(a, ports, undefined, () => calls.push("run")),
      null,
    );
    assert.equal(a._landing_evidence_revision, 2);
    assert.deepEqual(calls, [
      ...(relevant ? ["lock", "release", "reload", "validate"] : []),
      "lock",
      "run",
      "release",
    ]);
  }
});

function repo(t: TestContext) {
  const { dir, path, env } = scratch(t);
  const cwd = join(dir, "checkout");
  fs.mkdirSync(cwd);
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.org", ...args], {
      cwd,
      env,
      encoding: "utf8",
    }).trim();
  git("init", "-q", "-b", "main");
  fs.writeFileSync(
    join(cwd, "AGENTS.md"),
    "## Orchestration\n- Repo-name: demo\n- Land: squash merge\n",
  );
  git("add", ".");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  git("remote", "add", "origin", "https://github.com/org/demo.git");
  git("update-ref", "refs/remotes/origin/main", base);
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  git("checkout", "-qb", "feat");
  fs.writeFileSync(join(cwd, "change"), "change");
  git("add", ".");
  git("commit", "-qm", "change");
  const head = git("rev-parse", "HEAD");
  const assets = join(dir, "assets.yaml");
  fs.writeFileSync(assets, "preferences: {}\n");
  const row = {
    event: "review-round",
    repo: "demo",
    ref: "#7",
    base,
    head,
    result: "clean",
    dirty: false,
    run_id: "rev",
    evidence: ["diff-ok"],
    ts: "2026-12-25T10:00:00Z",
  };
  const args = [
    "--ref",
    row.ref,
    "--risk",
    "low",
    "--repo-dir",
    cwd,
    "--base",
    base,
    "--head",
    head,
    "--assets",
    assets,
    "--ledger",
    path,
  ];
  const cache = new Map<string, ExecOutcome>();
  const exec: Exec = (req) => {
    const key = JSON.stringify(req.args);
    const result = cache.get(key) ?? spawnExec(req);
    cache.set(key, result);
    return result;
  };
  return { dir, cwd, git, args, env, path, row, run: () => landCheckCmd(args, { cwd, env, exec }) };
}

void test("landCheckCmd: concurrent tail equals a cold read, including actions and ledger", (t) => {
  const { path, row, run } = repo(t);
  const other = { repo: "other", ref: "#99", run_id: "other" };
  const changes: [string, boolean, () => void][] = [];
  const append = (name: string, reload: boolean, value: string) =>
    changes.push([name, reload, () => fs.appendFileSync(path, value)]);
  for (const event of [
    "usage",
    "gate",
    "quota-sample",
    "stalled-tick",
    "board-nudge",
    "runtime-evidence",
  ])
    append(event, false, json({ event }));
  for (const event of [
    "review-round",
    "select",
    "select-receipt",
    "complete",
    "failure",
    "friction",
    "dispatch-check",
  ])
    append(event, false, json({ ...other, event }));
  append("same repo", false, json({ ...other, repo: "demo", event: "review-round" }));
  for (const event of [
    "review-cap",
    "complete",
    "self-review",
    "scope",
    "identity-correction",
    "ReviewFindingAdjudicated",
    "future",
  ])
    append(event, true, json({ event, repo: "demo", ref: "#7" }));
  append(
    "finding",
    true,
    json({ ...row, result: "findings", run_id: "bad", findings: { correctness: 1 } }),
  );
  append(
    "same repository complex ref",
    true,
    json({ ...other, event: "select", repo: "demo", ref: "github.com/org/demo#99" }),
  );
  append("bad role", true, json({ ...other, event: "select", role: 42 }));
  append("missing repo", true, json({ event: "runtime-evidence", ref: "#7" }));
  append("identity", true, json({ ...other, event: "review-round", ref_identity: { item_id: 7 } }));
  append("parent", true, json({ ...other, event: "review-round", parent_row_id: "parent" }));
  append("worker", true, json({ ...other, event: "complete", worker_run: "rev" }));
  append("shadow", true, json({ ...other, event: "review-round", ref: "#7" }));
  append("moved", true, json({ ...other, event: "complete", run_id: "rev" }));
  append("linked", true, json({ ...other, event: "review-round", linked_issues: ["#7"] }));
  for (const raw of [
    "{\n",
    "[]\n",
    "123\n",
    usage.trim(),
    usage.replace("\n", "\r\n"),
    " ".repeat(262145) + usage,
  ])
    append("physical " + raw.length, true, raw);
  changes.push(
    ["encoding", true, () => fs.appendFileSync(path, Buffer.from([255, 10]))],
    [
      "replace",
      true,
      () => {
        fs.renameSync(path, path + ".old");
        fs.writeFileSync(path, usage);
      },
    ],
    ["truncate", true, () => fs.truncateSync(path)],
    [
      "rotate",
      true,
      () => {
        fs.renameSync(path, path + ".archive-0000000000000002");
        fs.writeFileSync(path, usage);
      },
    ],
  );
  const lock = path + ".reviews.lock.sqlite";
  let inject: (() => void) | undefined;
  let scans = 0;
  let active = -1;
  let persisted = 0;
  let violations = 0;
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 60000);
  const unlocked = () => {
    if (!fs.existsSync(lock)) return;
    const handle = tryLockDb(lock);
    if (!handle) {
      violations++;
      return;
    }
    handle.release();
  };
  const rename = fs.renameSync;
  t.mock.method(fs, "renameSync", (...args: Parameters<typeof rename>) => {
    if (String(args[1]).includes("ledger-summary")) {
      unlocked();
      persisted++;
    }
    rename(...args);
  });
  const open = fs.openSync;
  const read = fs.readSync;
  const restore = () => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  };
  t.after(restore);
  t.mock.method(fs, "openSync", (...args: Parameters<typeof open>) => {
    if (args[0] === lock && inject) {
      const change = inject;
      inject = undefined;
      change();
    }
    if (args[0] === archive(path)) unlocked();
    const fd = open(...args);
    if (args[0] === path) active = fd;
    return fd;
  });
  t.mock.method(fs, "readSync", (fd: number, ...args: unknown[]) => {
    if (args[3] === null && fd === active) {
      unlocked();
      active = -1;
      scans++;
    }
    return Reflect.apply(read, fs, [fd, ...args]) as number;
  });
  syncBuiltinESMExports();
  for (const [name, reload, change] of changes) {
    const attempt = (fast: boolean) => {
      for (const f of fs.readdirSync(join(path, "..")))
        if (f.startsWith("ledger.")) fs.rmSync(join(path, "..", f), { force: true });
      fs.writeFileSync(archive(path), usage);
      fs.writeFileSync(path, json(row));
      if (fast) inject = change;
      else change();
      scans = 0;
      const result = run();
      const count = scans;
      assert.equal(inject, undefined, JSON.stringify(result));
      // Gate records carry a fresh nonce and wall-clock stamp on each invocation.
      const ledger = fs
        .readFileSync(path, "utf8")
        .split("\n")
        .map((line) => {
          if (!line.includes('"idempotency_key":')) return line;
          const record = JSON.parse(line) as Record<string, unknown>;
          delete record.idempotency_key;
          delete record.ts;
          return JSON.stringify(record);
        });
      return { out: { result, ledger }, count };
    };
    const fast = attempt(true);
    const fresh = attempt(false);
    assert.deepEqual(fast.out, fresh.out, name);
    if (name === "usage")
      assert.equal(fast.out.result.status === "handled" && fast.out.result.exitCode, 0);
    if (reload) assert.ok(fast.count > fresh.count, name);
    else assert.equal(fast.count, fresh.count, name);
    if (name === "usage") assert.equal(fast.count, 1);
    assert.equal(violations, 0, "full ledger IO inside reviews lock");
    assert.ok(persisted > 0);
  }
});

for (const reason of ["cap-or-scope", "non-full --base"]) {
  void test(`preflight deferral writes no archive summary: ${reason}`, (t) => {
    const { dir, cwd, path, args, env, row } = repo(t);
    fs.writeFileSync(archive(path), usage);
    const now = Date.now();
    t.mock.method(Date, "now", () => now + 60000);
    if (reason === "cap-or-scope") fs.writeFileSync(path, json({ ...row, event: "review-cap" }));
    else {
      fs.writeFileSync(join(cwd, "AGENTS.md"), "## Orchestration\n- Land: squash merge\n");
      args[args.indexOf("--base") + 1] = "HEAD~1";
    }
    assert.deepEqual(landCheckCmd(args, { cwd, env }), { status: "defer", reason });
    assert.equal(
      fs.existsSync(join(dir, ".cache", "agent-orchestration", "ledger-summary")),
      false,
    );
  });
}

for (const linked of [false, true]) {
  for (const mutation of [
    "none",
    "config",
    "branch",
    "packed-refs",
    "remote",
    "upstream",
    "upstream-stable",
    "release",
    "state",
    "state-stable",
    "state-home",
  ]) {
    void test(`landing input change: linked=${linked}, mutation=${mutation}`, (t) => {
      const { dir, cwd, git, args, path, row, env } = repo(t);
      const root = linked ? join(dir, "linked") : cwd;
      if (linked) git("worktree", "add", "-q", "-b", "linked", root);
      args[args.indexOf("--repo-dir") + 1] = root;
      if (mutation.startsWith("upstream") || mutation === "release") {
        git("remote", "rename", "origin", "upstream");
        git("update-ref", "refs/remotes/upstream/release", row.base);
      }
      const receipt = join(dir, "receipt.json");
      const target = "github.com/org/demo#7";
      const state = mutation === "state-home" ? join(dir, "state.json") : join(root, "state.json");
      const range = {
        repo: "github.com/org/demo",
        target,
        base: row.base,
        base_ref: "main",
        head: row.head,
        draft: false,
        merge_queue: false,
      };
      if (mutation.startsWith("state")) {
        fs.writeFileSync(state, json(range));
        args.splice(
          args.indexOf("--base"),
          4,
          "--target",
          target,
          "--forge-state",
          mutation === "state-home" ? "~/state.json" : "state.json",
          "--write-receipt",
          receipt,
        );
        args[1] = target;
        row.ref = target;
      }
      fs.writeFileSync(path, json(row));
      let injected = false;
      const open = fs.openSync;
      t.after(() => {
        t.mock.restoreAll();
        syncBuiltinESMExports();
      });
      t.mock.method(fs, "openSync", (...params: Parameters<typeof open>) => {
        if (!injected && params[0] === path + ".reviews.lock.sqlite") {
          injected = true;
          if (mutation === "upstream" || mutation === "release")
            git(
              "update-ref",
              "refs/remotes/upstream/" + (mutation === "release" ? "release" : "main"),
              row.head,
            );
          if (mutation === "state" || mutation === "state-home")
            fs.writeFileSync(state, json({ ...range, base: row.head }));
          if (mutation === "config")
            git("remote", "set-url", "origin", "https://github.com/org/other.git");
          if (mutation === "branch")
            git("update-ref", "refs/heads/" + (linked ? "linked" : "feat"), row.base);
          if (mutation === "packed-refs") git("pack-refs", "--all", "--no-prune");
          if (mutation === "remote") git("update-ref", "refs/remotes/origin/main", row.head);
        }
        return open(...params);
      });
      syncBuiltinESMExports();
      const result = landCheckCmd(args, { cwd: root, env });
      assert.ok(injected, JSON.stringify(result));
      if (mutation.startsWith("state"))
        assert.equal(fs.existsSync(receipt), mutation === "state-stable", JSON.stringify(result));
      if (mutation === "none" || mutation.endsWith("-stable"))
        assert.ok(result.status === "handled" && result.exitCode === 0, JSON.stringify(result));
      else assert.deepEqual(result, { status: "defer", reason: "landing inputs changed" });
    });
  }
}

for (const key of ["GIT_DIR", "GIT_COMMON_DIR", "GIT_CONFIG_COUNT", "GIT_CONFIG_GLOBAL"]) {
  void test(`unsupported ${key} defers before creating a reviews lock`, (t) => {
    const { cwd, args, path, row, env } = repo(t);
    fs.writeFileSync(path, json(row));
    const value =
      key === "GIT_CONFIG_COUNT"
        ? "0"
        : key === "GIT_CONFIG_GLOBAL"
          ? join(cwd, "unset")
          : join(cwd, ".git");
    const result = landCheckCmd(args, { cwd, env: { ...env, [key]: value } });
    assert.equal(result.status, "defer", JSON.stringify(result));
    assert.equal(fs.existsSync(path + ".reviews.lock.sqlite"), false);
  });
}

for (const state of ["state.json", "~/state.json"]) {
  void test(`recovery preserves --forge-state ${state}`, (t) => {
    const { cwd, dir, args, row, path, run } = repo(t);
    const target = "github.com/org/demo#7";
    args[1] = target;
    args.splice(args.indexOf("--base"), 4, "--target", target, "--forge-state", state);
    args.push("--operation", "merge", "--clear-followup", "some-id");
    fs.writeFileSync(path, json({ ...row, ref: target }));
    fs.writeFileSync(
      join(state.startsWith("~") ? dir : cwd, "state.json"),
      json({
        repo: "github.com/org/demo",
        target,
        base: row.base,
        base_ref: "main",
        head: row.head,
        draft: false,
        merge_queue: false,
      }),
    );
    const result = run();
    const expected = state.startsWith("~") ? "'~/state.json'" : state;
    assert.ok(result.status === "handled" && result.exitCode === 3);
    assert.ok(result.stdout.includes(`--forge-state ${expected} --target `), result.stdout);
  });
}
