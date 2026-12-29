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
) {
  const { repo, assetsFile, env } = scratch(t, assets);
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
  const { report, shapes, repo } = await run(
    t,
    { mode: "auto", platform: "darwin" },
    [[eligible("/w/a b")]],
    assets,
  );
  assert.deepEqual(shapes, ["inventory"]);
  assert.equal(
    report.line,
    `action: macOS does not retire automatically; run scripts/orch worktrees --repo-dir ${repo} --retire --path '/w/a b'`,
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
