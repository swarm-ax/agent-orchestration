import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import type { Exec } from "../../core/git-exec.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { retireWorktrees } from "./swarmready-adapter.ts";
import type { RetireRequest, SwarmreadyRow } from "./swarmready-call.ts";

const row = (path: string, extra: Partial<SwarmreadyRow> = {}): SwarmreadyRow => ({
  path,
  branch: null,
  verdict: "keep",
  reason: "dirty",
  ...extra,
});
const eligible = (path: string) => row(path, { verdict: "retire", reason: "eligible" });
const retired = (path: string) => row(path, { verdict: "retired", reason: "retired" });

type Call = { args: string[]; user: Record<string, unknown>; ownership: Record<string, unknown> };
type Reply = SwarmreadyRow[] | { status: number; body: string } | "timeout";

function scratch(t: TestContext, assets = "") {
  const dir = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "swarmready-adapter-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, "repo");
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  const assetsFile = join(dir, "assets.yaml");
  fs.writeFileSync(assetsFile, assets);
  const env = { PATH: process.env.PATH, HOME: dir };
  return { dir, repo, assetsFile, env };
}

/** Runs the adapter against a scripted `swarmready` and records each call. */
async function run(
  t: TestContext,
  request: Partial<RetireRequest>,
  replies: Reply[] = [],
  assets = "",
  prepare: (repo: string) => void = () => undefined,
) {
  const { repo, assetsFile, env } = scratch(t, assets);
  prepare(repo);
  const calls: Call[] = [];
  const temps: string[] = [];
  const exec: Exec = ({ args }) => {
    const value = (flag: string) => args[args.indexOf(flag) + 1] ?? "";
    const read = (flag: string) => {
      if (!args.includes(flag)) return {};
      temps.push(value(flag));
      assert.equal(fs.statSync(value(flag)).mode & 0o777, 0o600);
      return JSON.parse(fs.readFileSync(value(flag), "utf8")) as Record<string, unknown>;
    };
    calls.push({ args: [...args], user: read("--user-config"), ownership: read("--ownership") });
    const reply = replies[calls.length - 1] ?? [];
    if (reply === "timeout") return { kind: "timeout" };
    const { status, body } = Array.isArray(reply)
      ? { status: 0, body: JSON.stringify({ data: reply, error: null }) }
      : reply;
    const stdout = Buffer.from(body);
    return { kind: "exit", status, stdout, stderr: Buffer.alloc(0) };
  };
  const report = await retireWorktrees({
    repoDir: repo,
    assetsFile,
    env,
    operation: "retire",
    mode: "manual",
    platform: "linux",
    exec,
    locate: () => Promise.resolve({ ok: true, path: "/bin/swarmready", source: "cache" }),
    ...request,
  });
  for (const path of temps) assert.equal(fs.existsSync(path), false);
  // The command and its subcommand, then what follows the shared flags.
  const shared = [
    "--repo-dir",
    "--ownership",
    "--min-idle-hours",
    "--remote-reachability",
    "--user-config",
  ];
  const own = (arg: string, i: number, args: string[]) =>
    arg !== "--json" && !shared.includes(arg) && !shared.includes(args[i - 1] ?? "");
  const shapes = calls.map(({ args }) => args.filter(own).slice(1).join(" "));
  return { report, calls, shapes, repo };
}

void test("a manual bulk retire previews, applies the eligible paths once and refreshes", async (t) => {
  const { report, calls, shapes } = await run(t, {}, [
    [eligible("/w/a"), eligible("/w/b"), row("/w/c")],
    [retired("/w/a"), retired("/w/b")],
    [row("/w/c")],
  ]);
  assert.deepEqual(shapes, ["retire", "retire --path /w/a --path /w/b --apply", "retire"]);
  assert.equal(report.retired, 2);
  assert.deepEqual(
    report.rows.map((r) => r.reason),
    ["dirty", "retired", "retired"],
  );
  assert.equal(report.line, undefined);
  const [first] = calls;
  assert.ok(first !== undefined);
  assert.ok(first.args.includes("local-tracking"));
  assert.ok(!first.args.includes("--branch-publication"));
  assert.deepEqual(first.user, { retire: "advise", autoRetireEnabled: false });
  assert.deepEqual(first.ownership.requiredSources, ["plans", "ledger"]);
  const command = first.ownership.command as string[];
  assert.match(command[0] ?? "", pythonRegex(String.raw`agent-orchestration\/scripts\/orch$`));
  assert.deepEqual(command.slice(1), [
    "worktrees",
    "ownership",
    "--repo-dir",
    "{repo-dir}",
    "--json",
  ]);
});

void test("a filtered preview never calls a mutating retire", async (t) => {
  const listing = [row("/w/a", { branch: "topic" }), row("/w/b")];
  for (const [request, shape] of [
    [{ path: "/w/a" }, "inventory --path /w/a"],
    [{ branch: "topic" }, "inventory"],
    [{ platform: "darwin" as const }, "inventory"],
  ] as const) {
    const { report, shapes } = await run(t, { ...request, operation: "preview" }, [listing]);
    assert.deepEqual(shapes, [shape]);
    if ("branch" in request)
      assert.deepEqual(
        report.rows.map((r) => r.path),
        ["/w/a"],
      );
  }
  const { shapes } = await run(t, { operation: "preview", detached: true }, [listing]);
  assert.deepEqual(shapes, ["retire --detached"]);
});

void test("an assets retire: off never retires, whatever AGENTS.md says", async (t) => {
  const assets = "preferences:\n  worktrees:\n    retire: off\n";
  for (const mode of ["manual", "auto"] as const) {
    const { report, calls } = await run(t, { mode }, [], assets);
    assert.deepEqual(calls, []);
    assert.match(
      report.line ?? "",
      pythonRegex(String.raw`retirement disabled; set preferences\.worktrees\.retire`),
    );
  }
  const preview = await run(t, { operation: "preview" }, [[]], assets);
  assert.deepEqual(preview.shapes, ["inventory"]);
});

void test("automatic retirement needs retire: auto and does not duplicate the refresh", async (t) => {
  const assets = "preferences:\n  worktrees:\n    retire: auto\n";
  const all = await run(t, { mode: "auto" }, [[retired("/w/a")]], assets);
  assert.deepEqual(all.shapes, ["retire --mode auto"]);
  assert.equal(all.calls[0]?.user.autoRetireEnabled, true);
  const one = await run(t, { mode: "auto", branch: "topic" }, [[retired("/w/a")]], assets);
  assert.deepEqual(one.shapes, ["retire --mode auto --branch topic", "retire"]);
  const path = await run(t, { mode: "auto", path: "/w/a" }, [[retired("/w/a")]], assets);
  assert.deepEqual(path.shapes, ["retire --path /w/a --apply --mode auto", "retire"]);
  const advise = await run(t, { mode: "auto" }, [[eligible("/w/a")]]);
  assert.deepEqual(advise.shapes, ["retire"]);
  assert.match(
    advise.report.line ?? "",
    pythonRegex(String.raw`^note: retirement is not automatic`),
  );
});

void test("the user's swarmready preferences survive the private copy", async (t) => {
  const { dir, env } = scratch(t);
  const file = join(dir, "swarmready/worktree.json");
  fs.mkdirSync(join(dir, "swarmready"));
  const write = (value: object, mode = 0o600) => {
    fs.writeFileSync(file, JSON.stringify(value));
    fs.chmodSync(file, mode);
  };
  const withXdg = { env: { ...env, XDG_CONFIG_HOME: dir }, mode: "auto" as const };
  const assets = "preferences:\n  worktrees:\n    retire: auto\n";
  write({ containers: "none", autoRetireEnabled: false });
  const kept = await run(t, withXdg, [[]], assets);
  assert.deepEqual(kept.calls[0]?.user, {
    containers: "none",
    autoRetireEnabled: false,
    retire: "auto",
  });
  write({ retire: "off" });
  assert.deepEqual((await run(t, withXdg, [], assets)).calls, []);
  write({}, 0o666);
  const unsafe = await run(t, withXdg, [], assets);
  assert.deepEqual(unsafe.calls, []);
  assert.match(unsafe.report.line ?? "", pythonRegex(String.raw`^note: .*fix or remove`));
});

void test("macOS retires one checkout per call with same-UID visibility", async (t) => {
  const unseen = (path: string, extra = {}) =>
    row(path, { reason: "unknown-checkout-process", ...extra });
  const { report, calls, shapes } = await run(t, { platform: "darwin" }, [
    [unseen("/w/a"), unseen("/w/b"), unseen("/w/c", { secondary: {} }), row("/w/d")],
    [retired("/w/a")],
    [row("/w/b", { reason: "checkout-process" })],
  ]);
  const visible = "--process-visibility same-uid-visible";
  assert.deepEqual(shapes, [
    "inventory",
    `retire --path /w/a ${visible}`,
    `retire --path /w/b ${visible}`,
    // 0.14.2 refuses a bulk preview on macOS; the call is read-only.
    "retire",
  ]);
  assert.equal(calls[1]?.user.darwinProcessVisibility, "same-uid-visible");
  assert.equal(report.retired, 1);
  assert.equal(report.rows.find((r) => r.path === "/w/b")?.reason, "checkout-process");
});

void test("macOS automatic retirement only previews and names the commands", async (t) => {
  const assets = "preferences:\n  worktrees:\n    retire: auto\n";
  const { report, shapes } = await run(
    t,
    { mode: "auto", platform: "darwin" },
    [[eligible("/w/a b")]],
    assets,
  );
  assert.deepEqual(shapes, ["inventory"]);
  assert.equal(
    report.line,
    "note: macOS does not retire automatically; kept as candidates pending a process check: '/w/a b'; retire each with orch worktrees --retire --path <checkout>",
  );
});

void test("a non-UTF-8 name keeps every candidate and says why", async (t) => {
  const { report, shapes } = await run(t, {}, [
    [eligible("/w/a"), row("/w/x", { reason: "non-utf8-registration" })],
  ]);
  assert.deepEqual(shapes, ["retire"]);
  assert.match(report.line ?? "", pythonRegex(String.raw`^action: .*non-utf8-registration`));
});

void test("a missing bind-mount source names the reason and the container", async (t) => {
  const next =
    "lsof -nP +D /w/a # container runtime socket /var/run/docker.sock: container 5e60495f57c5 bind source could not be resolved (ENOENT)";
  const { report } = await run(t, { operation: "preview" }, [
    [row("/w/a", { reason: "unknown-checkout-process", next })],
  ]);
  assert.match(
    report.line ?? "",
    pythonRegex(String.raw`^action: .*unknown-checkout-process.*container 5e60495f57c5 `),
  );
});

void test("a failed, garbled or slow swarmready removes nothing and says one line", async (t) => {
  const usage = JSON.stringify({ data: null, error: { message: "bad", nextAction: "help" } });
  const replies: Reply[] = ["timeout", { status: 0, body: "nope" }, { status: 2, body: usage }];
  for (const reply of replies)
    for (const mode of ["manual", "auto"] as const) {
      const { report, calls } = await run(t, { mode }, [reply]);
      assert.equal(calls.length, 1);
      assert.equal(report.ok, false);
      assert.equal(report.retired, 0);
      assert.match(report.line ?? "", pythonRegex(mode === "auto" ? "^note: " : "^action: "));
      assert.equal(report.line?.includes("\n"), false);
    }
});

void test("exit 1 keeps its rows and surfaces the next command", async (t) => {
  const body = JSON.stringify({
    data: [row("/w/a", { reason: "admission-unavailable" })],
    error: { message: "Action required.", nextAction: "git worktree list" },
  });
  const { report } = await run(t, {}, [{ status: 1, body }]);
  assert.equal(report.ok, true);
  assert.equal(report.line, "action: Action required. Next: git worktree list");
});

void test("a missing or unverified binary never runs", async (t) => {
  const missing = await run(t, {
    locate: () => Promise.resolve({ ok: false, reason: "offline", message: "action: install it" }),
  });
  assert.equal(missing.report.line, "action: install it");
  assert.deepEqual(missing.calls, []);
  const unverified = await run(t, {
    mode: "auto",
    locate: () => Promise.resolve({ ok: true, path: "/x", source: "env", unverified: true }),
  });
  assert.deepEqual(unverified.calls, []);
  assert.match(unverified.report.line ?? "", pythonRegex(String.raw`^note: AO_SWARMREADY_BIN`));
});

void test("the real runner reaches an executable and reads its rows", async (t) => {
  const { dir, repo, assetsFile, env } = scratch(t);
  const binary = join(dir, "swarmready");
  const answer = JSON.stringify({ data: [row("/w/a")], error: null });
  fs.writeFileSync(binary, `#!/bin/sh\nprintf '%s\\n' '${answer}'\n`, { mode: 0o755 });
  const report = await retireWorktrees({
    repoDir: repo,
    assetsFile,
    operation: "preview",
    mode: "manual",
    env: { ...env, AO_SWARMREADY_BIN: binary },
  });
  assert.deepEqual(report.rows, [row("/w/a")]);
});

void test("an unverified binary never runs a manual retire", async (t) => {
  for (const request of [{}, { path: "/w/a" }, { branch: "topic" }]) {
    const { report, calls } = await run(
      t,
      {
        ...request,
        locate: () => Promise.resolve({ ok: true, path: "/x", source: "env", unverified: true }),
      },
      [[retired("/w/a")]],
    );
    assert.deepEqual(calls, []);
    assert.equal(report.ok, false);
    assert.equal(report.retired, 0);
    assert.match(report.line ?? "", pythonRegex(String.raw`^action: AO_SWARMREADY_BIN`));
  }
});

void test("a user config swarmready would reject is never copied", async (t) => {
  const { dir, env } = scratch(t);
  const plain = join(dir, "plain.json");
  fs.writeFileSync(plain, '{"containers":"none"}', { mode: 0o600 });
  const place = (base: string) => {
    fs.mkdirSync(join(base, "swarmready"), { recursive: true });
    return join(base, "swarmready", "worktree.json");
  };
  const rejected = async (xdg: string, prepare?: (repo: string) => void) => {
    const request = { env: { ...env, XDG_CONFIG_HOME: xdg } };
    const { report, calls } = await run(t, request, [[]], "", prepare);
    assert.deepEqual(calls, []);
    assert.equal(report.ok, false);
    assert.match(report.line ?? "", pythonRegex(String.raw`(fix or remove|move) .*worktree.json`));
  };
  // A second hard link: another name can rewrite the file.
  fs.linkSync(plain, place(join(dir, "linked")));
  await rejected(join(dir, "linked"));
  fs.writeFileSync(place(join(dir, "badkey")), '{"darwinProcessVisibility":"all"}', {
    mode: 0o600,
  });
  await rejected(join(dir, "badkey"));
  // Inside the repository, directly and through a symlinked parent.
  const alias = join(dir, "alias");
  const inRepo = (found: string) => {
    fs.writeFileSync(place(join(found, "config")), "{}", { mode: 0o600 });
    fs.rmSync(alias, { force: true });
    fs.symlinkSync(join(found, "config"), alias);
  };
  await rejected(alias, inRepo);
  // Inside another registered worktree.
  const linked = join(dir, "linked-checkout");
  fs.writeFileSync(place(linked), "{}", { mode: 0o600 });
  await rejected(linked, (found) => register(found, "other", Buffer.from(linked)));
});

/** Registers a linked worktree by writing its admin files; no git command runs. */
function register(repo: string, name: string, checkout: Buffer, branch = Buffer.from("topic")) {
  const admin = join(repo, ".git", "worktrees", name);
  fs.mkdirSync(admin, { recursive: true });
  fs.writeFileSync(join(admin, "commondir"), "../..\n");
  fs.writeFileSync(join(admin, "gitdir"), Buffer.concat([checkout, Buffer.from("/.git\n")]));
  const head = [Buffer.from("ref: refs/heads/"), branch, Buffer.from("\n")];
  fs.writeFileSync(join(admin, "HEAD"), Buffer.concat(head));
}

void test("a Linux manual retire by branch discovers candidates in the retire preview", async (t) => {
  const topic = (value: SwarmreadyRow) => ({ ...value, branch: "topic" });
  const { report, shapes } = await run(t, { branch: "topic" }, [
    [topic(eligible("/w/a")), eligible("/w/b")],
    [topic(retired("/w/a"))],
  ]);
  assert.deepEqual(shapes, ["retire", "retire --path /w/a --apply", "retire"]);
  assert.equal(report.retired, 1);
});

void test("a non-UTF-8 registration outside the filter still blocks and says why", async (t) => {
  const listing = [
    row("/w/a", { branch: "topic" }),
    row("/w/x", { reason: "non-utf8-registration" }),
  ];
  for (const operation of ["preview", "retire"] as const) {
    const { report, shapes } = await run(t, { operation, branch: "topic" }, [listing]);
    assert.equal(shapes.length, 1);
    assert.deepEqual(
      report.rows.map((r) => r.path),
      ["/w/a"],
    );
    assert.match(report.line ?? "", pythonRegex(String.raw`^action: .*non-utf8-registration`));
  }
});

void test("a path request sees a non-UTF-8 registration that swarmready filters out", async (t) => {
  const bad = (repo: string) =>
    register(repo, "bad", Buffer.from("/w/bad"), Buffer.from([0x62, 0xff]));
  for (const operation of ["preview", "retire"] as const) {
    const request = { operation, path: "/w/a" };
    const { report, shapes } = await run(t, request, [[eligible("/w/a")]], "", bad);
    assert.deepEqual(shapes, ["inventory --path /w/a"]);
    assert.equal(report.retired, 0);
    assert.match(report.line ?? "", pythonRegex(String.raw`^action: .*non-utf8-registration`));
  }
});

void test("a later macOS failure keeps the confirmed retirements and stops", async (t) => {
  const unseen = (path: string) => row(path, { reason: "unknown-checkout-process" });
  const { report, shapes } = await run(t, { platform: "darwin" }, [
    [unseen("/w/a"), unseen("/w/b"), unseen("/w/c")],
    [retired("/w/a")],
    "timeout",
  ]);
  const visible = "--process-visibility same-uid-visible";
  assert.deepEqual(shapes, [
    "inventory",
    `retire --path /w/a ${visible}`,
    `retire --path /w/b ${visible}`,
    "retire",
  ]);
  assert.equal(report.retired, 1);
  assert.deepEqual(
    report.rows.map((r) => [r.path, r.verdict]),
    [
      ["/w/c", "keep"],
      ["/w/a", "retired"],
      ["/w/b", "indeterminate"],
    ],
  );
  assert.match(report.line ?? "", pythonRegex(String.raw`^action: .*timed out`));
});

void test("an automatic structured failure is a non-blocking note", async (t) => {
  const body = JSON.stringify({
    data: [row("/w/a", { reason: "admission-unavailable" })],
    error: { message: "Action required.", nextAction: "git worktree list" },
  });
  const assets = "preferences:\n  worktrees:\n    retire: auto\n";
  const { report } = await run(t, { mode: "auto" }, [{ status: 1, body }], assets);
  assert.equal(report.ok, false);
  assert.equal(report.rows.length, 1);
  assert.equal(report.line, "note: Action required. Next: git worktree list");
});

void test("a user config is located by inode, so an unresolved alias of the repository is rejected", async (t) => {
  const { dir, env } = scratch(t);
  const alias = join(dir, "REPO");
  // As APFS does with another letter case: the name reaches the directory and realpath keeps it.
  const modules = process.getBuiltinModule("node:module");
  t.mock.method(process.getBuiltinModule("node:fs"), "realpathSync", (path: string) => path);
  modules.syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    modules.syncBuiltinESMExports();
  });
  const request = {
    env: { ...env, XDG_CONFIG_HOME: join(alias, "config") },
    platform: "darwin" as const,
  };
  const { report, calls } = await run(t, request, [[]], "", (repo) => {
    fs.mkdirSync(join(repo, "config/swarmready"), { recursive: true });
    fs.writeFileSync(join(repo, "config/swarmready/worktree.json"), "{}", { mode: 0o600 });
    fs.symlinkSync(repo, alias);
  });
  assert.deepEqual(calls, []);
  assert.equal(report.ok, false);
  assert.match(report.line ?? "", pythonRegex(String.raw`worktree\.json`));
});

void test("a structured failure stops the macOS sequence at that checkout", async (t) => {
  const unseen = (path: string) => row(path, { reason: "unknown-checkout-process" });
  const body = JSON.stringify({
    data: [row("/w/b", { reason: "admission-unavailable" })],
    error: { message: "Action required.", nextAction: "git worktree list" },
  });
  const { report, shapes } = await run(t, { platform: "darwin" }, [
    [unseen("/w/a"), unseen("/w/b"), unseen("/w/c")],
    [retired("/w/a")],
    { status: 1, body },
  ]);
  const visible = "--process-visibility same-uid-visible";
  assert.deepEqual(shapes, [
    "inventory",
    `retire --path /w/a ${visible}`,
    `retire --path /w/b ${visible}`,
    "retire",
  ]);
  assert.equal(report.retired, 1);
  assert.equal(report.line, "action: Action required. Next: git worktree list");
});

void test("a first retire call that times out is reported as indeterminate", async (t) => {
  const unseen = (path: string) => row(path, { reason: "unknown-checkout-process" });
  const { report, shapes } = await run(t, { platform: "darwin" }, [
    [unseen("/w/a"), unseen("/w/b")],
    "timeout",
  ]);
  assert.equal(shapes.length, 2);
  assert.equal(report.ok, false);
  assert.deepEqual(
    report.rows.map((r) => [r.path, r.verdict]),
    [
      ["/w/b", "keep"],
      ["/w/a", "indeterminate"],
    ],
  );
  assert.match(report.line ?? "", pythonRegex(String.raw`^action: .*timed out`));
});

void test("a failed listing authorizes no retire call", async (t) => {
  const body = JSON.stringify({
    data: [eligible("/w/a")],
    error: { message: "Action required.", nextAction: "git worktree list" },
  });
  for (const platform of ["linux", "darwin"] as const) {
    const { report, shapes } = await run(t, { platform }, [{ status: 1, body }]);
    assert.equal(shapes.length, 1);
    assert.equal(report.retired, 0);
    assert.equal(report.line, "action: Action required. Next: git worktree list");
  }
});

void test("a git common directory ending in a space is kept whole", async (t) => {
  const { report, shapes } = await run(t, { operation: "preview" }, [[]], "", (repo) => {
    execFileSync("git", ["init", "-q", "--separate-git-dir", `${repo}-git `, repo]);
  });
  assert.equal(report.ok, true, report.line);
  assert.equal(shapes.length, 1);
});

void test("the unfiltered Linux listing passes no selector and nothing that mutates", async (t) => {
  for (const mode of ["manual", "auto"] as const) {
    const { calls, shapes } = await run(t, { operation: "preview", mode }, [[eligible("/w/a")]]);
    assert.deepEqual(shapes, ["retire"]);
    for (const flag of ["--apply", "--mode", "--path", "--branch"])
      assert.equal(calls[0]?.args.includes(flag), false, flag);
    assert.equal(calls[0]?.args.includes("none"), false, "--ownership none");
  }
});

void test("an answer outside the contract reports only confirmed retirements", async (t) => {
  const error = { message: "bad", nextAction: "help" };
  for (const [status, data] of [
    [2, [retired("/w/a"), row("/w/b")]],
    [1, [retired("/w/a"), null, row("/w/b")]],
    [0, [retired("/w/a"), null, row("/w/b")]],
  ] as const) {
    const body = JSON.stringify({ data, error: status === 0 ? null : error });
    const { report } = await run(t, {}, [[eligible("/w/a"), eligible("/w/b")], { status, body }]);
    assert.equal(report.ok, false);
    assert.equal(report.retired, 1);
    assert.deepEqual(
      report.rows.map((r) => `${r.verdict} ${r.path}`),
      ["retired /w/a", "indeterminate /w/b"],
    );
    assert.match(report.line ?? "", pythonRegex("^action: retirement outcome is indeterminate"));
  }
  const body = JSON.stringify({ data: [row("/w/a")], error });
  const single = await run(t, { path: "/w/a" }, [{ status: 2, body }]);
  assert.deepEqual(
    single.report.rows.map((r) => r.verdict),
    ["indeterminate"],
  );
});

void test("a wall-clock rollback cannot stretch the shared budget", async (t) => {
  let wall = 1_000_000;
  t.mock.method(Date, "now", () => (wall -= 1000));
  const limits: number[] = [];
  const body = Buffer.from(JSON.stringify({ data: [retired("/w/a")], error: null }));
  const exec: Exec = ({ timeoutMs }) => {
    limits.push(timeoutMs ?? Number.NaN);
    return { kind: "exit", status: 0, stdout: body, stderr: Buffer.alloc(0) };
  };
  await run(t, { path: "/w/a", budgetMs: 30_000, exec });
  assert.equal(limits.length, 2);
  for (const limit of limits) {
    assert.ok(Number.isInteger(limit) && limit <= 30_000, String(limit));
  }
});
