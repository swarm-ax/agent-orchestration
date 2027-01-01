import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { answers, fakeHost, type FakeHost } from "./swarmready-fake.test.ts";

const cli = new URL("../../cli.ts", import.meta.url).pathname;

function orch(host: FakeHost, args: string[], env: Record<string, string> = {}) {
  return spawnSync(process.execPath, [cli, "worktrees", "--assets", host.assets, ...args], {
    cwd: host.repo,
    env: { ...host.env, ...env },
    encoding: "utf8",
  });
}

const AUTO = '## Orchestration\n- Worktrees: {"retire":"auto"}\n';
const OFF = "preferences:\n  worktrees:\n    retire: off\n";

void test("orch worktrees: an assets retire: off is never re-enabled by AGENTS.md", (t) => {
  const host = fakeHost(t, answers([]));
  fs.writeFileSync(host.assets, OFF);
  fs.writeFileSync(join(host.repo, "AGENTS.md"), AUTO);
  for (const extra of [[], ["--path", host.tree], ["--branch", "topic"]]) {
    const run = orch(host, ["--retire", ...extra]);
    assert.deepEqual(
      [run.status, run.stdout],
      [0, "action: retirement disabled; set preferences.worktrees.retire to advise to enable it\n"],
      run.stderr,
    );
  }
  assert.deepEqual(host.calls(), []);
  assert.ok(fs.existsSync(host.tree));
});

void test("orch worktrees --path lists and retires one checkout through swarmready", (t) => {
  const row = { path: "/w/a b", branch: null, verdict: "retired", reason: "retired" };
  const host = fakeHost(
    t,
    `case " $* " in
      *" --apply "*) ${answers([row])} ;;
      *" --path "*) printf '{"data":[{"path":"%s","verdict":"keep","reason":"dirty"}],"error":null}' "\${CALLS%/*}/linked" ;;
      *) ${answers([])} ;;
    esac`,
  );
  const retire = orch(host, ["--retire", "--path", "../linked"]);
  assert.deepEqual([retire.status, retire.stdout], [0, "retired '/w/a b'\naction: ok\n"]);
  const preview = orch(host, ["--path", host.tree]);
  assert.equal(preview.status, 0, preview.stderr);
  const [applied, refreshed, listed] = host.calls();
  assert.ok(applied?.includes(`--path ${host.tree} --apply`) === true, applied);
  assert.ok(refreshed?.startsWith("worktree retire ") === true, refreshed);
  const command = process.platform === "darwin" ? "inventory" : "retire";
  assert.ok(listed?.startsWith(`worktree ${command} `) === true, listed);
  assert.ok(listed.includes(`--path ${host.tree}`));
  assert.ok(!listed.includes("--apply"));
  assert.ok(!listed.includes("--mode auto"));
});

void test("orch worktrees: a missing or failing swarmready exits 1 and deletes nothing", (t) => {
  for (const script of [undefined, "exit 2"]) {
    const host = fakeHost(t, script);
    const run = orch(host, ["--retire"], { AO_OFFLINE: "1" });
    assert.equal(run.status, 1, run.stderr);
    assert.ok(run.stdout.startsWith("action: "), run.stdout);
    assert.ok(fs.existsSync(host.tree));
  }
});

void test("orch worktrees prints kept rows with their reason and quotes control characters", (t) => {
  const rows = [
    { path: "/w/a", verdict: "keep", reason: "dirty" },
    { path: "/w/b\naction: ok", verdict: "keep", reason: "recent" },
  ];
  const run = orch(fakeHost(t, answers(rows)), []);
  assert.equal(run.stdout, 'keep /w/a dirty\nkeep "/w/b\\naction: ok" recent\naction: ok\n');
});

void test("orch worktrees detects the GitHub repository with or without --adapter github", (t) => {
  const host = fakeHost(t, answers([]));
  host.git("remote", "add", "origin", "git@github.com:Example/Project.git");
  assert.equal(orch(host, []).status, 0);
  assert.equal(orch(host, ["--adapter", "github"]).status, 0);
  assert.equal(host.calls().length, 2);
  for (const call of host.calls()) assert.ok(call.includes("--github-repo example/project "), call);
});

void test("orch worktrees refuses --adapter github on an origin outside GitHub", (t) => {
  const host = fakeHost(t, answers([]));
  host.git("remote", "add", "origin", "https://github.com.example.org/a/b");
  const other = orch(host, ["--adapter", "github"]);
  assert.equal(other.status, 2);
  assert.ok(other.stderr.includes("needs an origin on github.com"), other.stderr);
  assert.deepEqual(host.calls(), []);
  assert.equal(orch(host, [], { GH_HOST: "example.org" }).status, 0);
  assert.equal(
    host.calls().some((call) => call.includes("--github-repo")),
    false,
  );
});

void test("orch worktrees rejects GH_REPO and GH_HOST before invoking a GitHub adapter", (t) => {
  const host = fakeHost(t, answers([]));
  host.git("remote", "add", "origin", "https://github.com/example/project.git");
  for (const key of ["GH_REPO", "GH_HOST"]) {
    for (const args of [[], ["--adapter", "github"]]) {
      const run = orch(host, args, { [key]: "override" });
      assert.deepEqual([run.status, run.stdout], [2, ""], key);
      assert.ok(run.stderr.includes("action: unset GH_REPO and GH_HOST, then rerun"), run.stderr);
    }
  }
  assert.deepEqual(host.calls(), []);
});

void test("orch worktrees requires sessions from a file or the configured command", (t) => {
  const host = fakeHost(
    t,
    `
    while [ "$#" -gt 1 ] && [ "$1" != "--ownership" ]; do shift; done
    cat "$2" > "$CALLS.ownership"
    ${answers([])}
  `,
  );
  for (const file of [true, false]) {
    const args = file ? ["--sessions-file", "../sessions.json"] : [];
    const result = orch(host, args, { AO_WORKTREES_SESSIONS_COMMAND: '["exporter"]' });
    assert.equal(result.status, 0, result.stderr);
    const { command, requiredSources } = JSON.parse(
      fs.readFileSync(join(host.top, "calls.ownership"), "utf8"),
    ) as { command: string[]; requiredSources: string[] };
    assert.deepEqual(requiredSources, ["plans", "ledger", "sessions"]);
    assert.equal(command.includes("--sessions-file"), file);
    if (file)
      assert.equal(
        command[command.indexOf("--sessions-file") + 1],
        join(host.top, "sessions.json"),
      );
  }
});

void test("orch worktrees rejects a saved sessions snapshot for retirement", (t) => {
  const host = fakeHost(t, answers([]));
  const run = orch(host, ["--retire", "--sessions-file", "sessions.json"], {
    AO_WORKTREES_SESSIONS_COMMAND: '["exporter"]',
  });
  assert.deepEqual([run.status, run.stdout], [2, ""]);
  assert.ok(
    run.stderr.includes("remove --sessions-file and set AO_WORKTREES_SESSIONS_COMMAND"),
    run.stderr,
  );
  const help = orch(host, ["--help"]).stdout;
  assert.ok(help.includes("read a saved sessions snapshot for preview only"), help);
  assert.deepEqual(host.calls(), []);
  assert.ok(fs.existsSync(host.tree));
});

void test("orch worktrees refuses unusable arguments before any call", (t) => {
  const host = fakeHost(t, answers([]));
  for (const args of [
    ["--branch", "topic", "--path", host.tree],
    ["--repo", ".", "--repo-dir", "."],
    ["--adapter", "other"],
    ["--unknown"],
    ["extra"],
    ["--path", ""],
  ]) {
    const run = orch(host, ["--retire", ...args]);
    assert.deepEqual([run.status, run.stdout], [2, ""], args.join(" "));
    assert.ok(run.stderr.includes("action: "), run.stderr);
  }
  assert.equal(orch(host, ["--retire"], { GIT_DIR: host.repo }).status, 2);
  assert.ok(orch(host, ["--help"]).stdout.includes("--path DIR"));
  assert.deepEqual(host.calls(), []);
});

void test("orch worktrees warns about an override for its removed runtime choice", (t) => {
  const host = fakeHost(t, answers([]));
  fs.writeFileSync(
    host.assets,
    "preferences:\n  runtime:\n    slice_overrides:\n      worktrees: node\n",
  );
  assert.equal(
    orch(host, []).stderr,
    "warning: remove preferences.runtime.slice_overrides['worktrees'] (invalid entry)\n",
  );
});

void test("ownership, preview and retirement share the verified binary and identify callback failures", (t) => {
  const host = fakeHost(
    t,
    `case "$2" in
      contract)
        echo '{"schema":1,"ok":true,"data":{"ownership":{"schema":1,"closedRoot":true,"unclaimed":["unknown","clear"]}}}'
        ;;
      sessions)
        exec "$NODE_TEST" "$EXPORT_TEST" "$@"
        ;;
      *)
        exec "$NODE_TEST" "$CONSUMER_TEST" "$@"
        ;;
    esac`,
  );
  fs.mkdirSync(join(host.top, "plans"));
  fs.writeFileSync(join(host.top, "ledger.jsonl"), "");
  const decoy = join(host.top, "decoy");
  fs.mkdirSync(decoy);
  fs.writeFileSync(join(decoy, "swarmready"), "#!/bin/sh\nexit 42\n", { mode: 0o700 });
  const producer = join(host.top, "export.mjs");
  const consumer = join(host.top, "consumer.mjs");
  fs.writeFileSync(
    producer,
    `if (process.argv.includes('--fail')) process.exit(7);
     console.log(JSON.stringify({ repo: process.cwd(), observed_at: new Date().toISOString(),
       complete: true, sessions: [] }));`,
  );
  fs.writeFileSync(
    consumer,
    `import { spawnSync } from "node:child_process";
     import { readFileSync } from "node:fs";
     const args = process.argv.slice(2);
     const { command } = JSON.parse(readFileSync(args[args.indexOf("--ownership") + 1], "utf8"));
     const child = spawnSync(command[0], command.slice(1).map((arg) =>
       arg === "{repo-dir}" ? process.cwd() : arg), { encoding: "utf8" });
     const complete = child.status === 0 && JSON.parse(child.stdout).complete;
     console.log(JSON.stringify({ data: [{ path: process.env.TARGET_TEST, verdict: "keep",
       reason: "unknown-orchestration-owner", ownership: complete ? "snapshot" : "unknown" }] }));`,
  );
  // The built-in exporter uses a restricted environment. Embed the fake's absolute inputs so
  // the session probe works through the same boundary as the real executable.
  const binary = join(host.top, "package", "bin", "swarmready");
  const script = fs.readFileSync(binary, "utf8");
  const literal = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
  fs.writeFileSync(
    binary,
    script
      .replace('"$NODE_TEST"', literal(process.execPath))
      .replace('"$EXPORT_TEST"', literal(producer))
      .replace('"$NODE_TEST"', literal(process.execPath))
      .replace('"$CONSUMER_TEST"', literal(consumer))
      .replace('"$CALLS"', literal(join(host.top, "calls"))),
  );
  const cwdEnv = {
    ...host.env,
    PATH: [decoy, host.env.PATH, process.env.PATH].join(":"),
    AO_NODE: process.execPath,
    AO_ENGINE: "node",
    AGENT_ORCHESTRATION_ASSETS: host.assets,
    AO_OFFLINE: "1",
    TARGET_TEST: host.tree,
  };
  const sessions = (extra: string[] = []) =>
    JSON.stringify(["swarmready", "worktree", "sessions", ...extra]);
  const run = (args: string[], extra: string[] = []) =>
    spawnSync(process.execPath, [cli, "worktrees", ...args], {
      cwd: host.repo,
      env: { ...cwdEnv, AO_WORKTREES_SESSIONS_COMMAND: sessions(extra) },
      encoding: "utf8",
    });
  const ownership = run(["ownership", "--repo-dir", host.repo, "--json"]);
  assert.equal(ownership.status, 0, ownership.stderr);
  assert.equal(
    (JSON.parse(ownership.stdout) as { complete: boolean }).complete,
    true,
    ownership.stderr,
  );
  for (const args of [[], ["--path", host.tree], ["--retire", "--path", host.tree]]) {
    const success = run(args);
    assert.ok(success.stdout.includes("action: ok"), success.stderr + success.stdout);
    const failed = run(args, ["--fail"]);
    assert.equal(failed.status, 1, failed.stderr);
    assert.ok(failed.stdout.includes("ownership check failed: sessions"), failed.stdout);
  }
  assert.ok(fs.existsSync(host.tree));
});
