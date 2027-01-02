import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { pythonRegex } from "../parity/regex.ts";
import { runQueueWatch } from "./cli.ts";
import { runServiceInstall } from "./service-install.ts";
import { tryLock } from "./store.ts";

/*
| Route / interruption | Answer | Preserved | Forbidden |
| --- | --- | --- | --- |
| Preview install / uninstall | Plans name file and supervisor effects | Unit, marker, records | Locks, writes or supervisor mutations |
| Linux user manager / macOS GUI domain | Install stable launcher, start, then mark enabled | Records | Node paths, checkout paths or cached launchers |
| No available supervisor | Successful action line | Everything | Warnings, locks, writes or mutating commands |
| Same install / repeated uninstall | Converge or report absent | Running job on repeat install, records on removal | Duplicate agent or removal of unrelated files |
| Unit saved, start fails | Retry activates the existing file | Records and unit | Enable marker before successful activation |
| Stop fails, or cut after stop before marker removal | Keep files and retry stop | Records, marker and unit | Unlink before confirmed stop |
| Cut after marker removal / second writer holds lifecycle lock | Retry removal / busy action | Records | Unlocked mutation or use of the daemon's lease as an installer lock |
| Foreign unit, symlink or marker | Actionable conflict | Existing files | Overwrite, read through a link, or stop another service |
| Checkout, cache or invalid flags | Actionable refusal | Everything | Any mutation |
*/

function fixture(t: TestContext, platform: NodeJS.Platform = "linux") {
  const home = mkdtempSync(join(tmpdir(), "ao-install-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const skill = join(home, "stable skill & % $", "agent-orchestration");
  const launcher = join(skill, "scripts", "orch");
  const config = join(home, "config");
  const state = join(home, "state");
  const dir = join(state, "agent-orchestration", "queue-watch");
  const marker = join(dir, "enabled");
  const unit =
    platform === "darwin"
      ? join(home, "Library", "LaunchAgents", "io.github.swarm-ax.ao-queue-watch.plist")
      : join(config, "systemd", "user", "ao-queue-watch.service");
  mkdirSync(dirname(launcher), { recursive: true });
  writeFileSync(
    launcher,
    String.raw`#!/bin/sh
[ "$*" = "queue-watch status --help" ] || exit 99
[ ! -f "$HOME/fail-launcher" ] || exit 1
[ -z "${"$"}{AO_NATIVE:-}${"$"}{GH_TOKEN:-}" ] || exit 98
if [ -f "$HOME/uncached" ]; then printf '%s\n' fallback >> "$HOME/commands"; fi
`,
  );
  writeFileSync(join(skill, "SKILL.md"), "test skill\n");
  const log = join(home, "commands");
  const loaded = join(home, "loaded");
  const env = {
    HOME: home,
    PATH: home,
    XDG_CONFIG_HOME: config,
    XDG_STATE_HOME: state,
    AO_SKILL_DIR: skill,
    AO_NODE: "/unexpected/node",
    GH_TOKEN: "test-token",
    TEST_NODE: process.execPath,
    T3CODE_HOME: join(home, "profile"),
    AGENT_ORCHESTRATION_ASSETS: join(home, "assets"),
    GH_CONFIG_DIR: join(home, "gh-config"),
    AO_BIN_CACHE_DIR: join(home, "engine-cache"),
  };
  writeFileSync(
    join(home, "daemon.cjs"),
    `const fs = require("node:fs");
const { DatabaseSync } = require("node:sqlite");
const lock = new DatabaseSync(process.argv[2]);
lock.exec("PRAGMA busy_timeout=3000; BEGIN EXCLUSIVE");
setInterval(() => {
  if (!fs.existsSync(process.argv[3])) process.exit(0);
}, 25);
setTimeout(() => process.exit(0), 30000).unref();
`,
  );
  t.after(() => {
    const pidFile = join(home, "daemon-pid");
    if (existsSync(pidFile)) {
      const pid = Number(readFileSync(pidFile, "utf8"));
      if (pid > 1) {
        try {
          process.kill(pid, "SIGTERM");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
        }
      }
    }
  });
  const script = String.raw`#!/bin/sh
printf '%s\n' "$*" >> "$HOME/commands"
case "$*" in
  *show-environment|print\ gui/*) [ ! -f "$HOME/offline" ] || exit 1 ;;
esac
case "$*" in
  *show-environment|*daemon-reload) ;;
  *FragmentPath*) [ ! -f "$HOME/foreign-fragment" ] || printf '/etc/foreign.service\n' ;;
  print\ gui/*/io.github.swarm-ax.ao-queue-watch)
    [ -f "$HOME/loaded" ] || exit 113
    IFS= read -r path < "$HOME/loaded"
    printf '\tpath = %s\n' "$path" ;;
  print\ gui/*) ;;
  *enable\ --now*|bootstrap\ *)
    [ ! -f "$HOME/fail-start" ] || exit 1
    [ -f "$UNIT" ] || exit 91
    if [ ! -f "$HOME/loaded" ] && [ ! -f "$HOME/no-lease" ]; then
      "$TEST_NODE" "$HOME/daemon.cjs" "$XDG_STATE_HOME/agent-orchestration/queue-watch/service.lock" "$HOME/loaded" > /dev/null 2>&1 &
      printf '%s\n' "$!" > "$HOME/daemon-pid"
    fi
    printf '%s\n' "$UNIT" > "$HOME/loaded" ;;
  *disable\ --now*|bootout\ *)
    [ ! -f "$HOME/fail-stop" ] || exit 1
    [ -f "$UNIT" ] || exit 92
    if [ -f "$HOME/daemon-pid" ]; then
      IFS= read -r daemon < "$HOME/daemon-pid"
      kill "$daemon" 2>/dev/null || :
      /bin/rm -f "$HOME/daemon-pid"
    fi
    /bin/rm -f "$HOME/loaded" ;;
  *) exit 99 ;;
esac
`;
  for (const name of ["systemctl", "launchctl"])
    writeFileSync(join(home, name), script, { mode: 0o700 });
  writeFileSync(
    join(home, "gh"),
    '#!/bin/sh\n[ "$*" = "auth status" ] && [ ! -f "$HOME/fail-gh" ]\n',
    { mode: 0o700 },
  );
  const lines: string[] = [];
  t.mock.method(console, "log", (line: string) => void lines.push(line));
  t.mock.method(console, "error", (line: string) => void lines.push(line));
  const run = (...args: string[]) => {
    lines.length = 0;
    const code = runQueueWatch(args, { ...env, UNIT: unit, MARKER: marker }, platform);
    return { code, output: lines.join("\n") };
  };
  const flags = (name: string, active: boolean) =>
    active ? writeFileSync(join(home, name), "") : rmSync(join(home, name), { force: true });
  const readLog = () => (existsSync(log) ? readFileSync(log, "utf8") : "");
  return { home, env, dir, skill, launcher, unit, marker, loaded, run, flags, readLog };
}

for (const platform of ["linux", "darwin"] as const) {
  void test(`${platform} plans, starts once, stops before removal and retains records`, (t) => {
    const f = fixture(t, platform);
    const preview = f.run("install");
    assert.equal(preview.code, 0, preview.output);
    assert.ok(preview.output.includes(f.unit));
    assert.match(preview.output, pythonRegex(String.raw`--apply`));
    assert.equal(existsSync(dirname(f.unit)), false);
    assert.equal(existsSync(f.dir), false);
    assert.doesNotMatch(f.readLog(), pythonRegex(String.raw`enable|bootstrap|reload`));

    const install = f.run("install", "--apply");
    assert.equal(install.code, 0, install.output);
    assert.ok(existsSync(f.loaded));
    assert.ok(existsSync(f.marker));
    const text = readFileSync(f.unit, "utf8");
    assert.doesNotMatch(text, pythonRegex(String.raw`unexpected/node|test-token|AO_NODE`));
    if (platform === "linux") {
      assert.match(
        text,
        pythonRegex(
          String.raw`ExecStart=/bin/sh ".*stable skill & %% \$\$.*/scripts/orch" queue-watch serve`,
        ),
      );
      for (const setting of [
        "MemoryMax=512M",
        "CPUQuota=50%",
        "KillMode=process",
        "Restart=always",
        "RestartSec=30",
        "StartLimitIntervalSec=0",
        "UMask=0077",
      ])
        assert.ok(text.includes(setting), setting);
    } else {
      assert.match(text, pythonRegex(String.raw`stable skill &amp; % \$.*/scripts/orch`));
      assert.match(text, pythonRegex(String.raw`<key>KeepAlive</key><true/>`));
      assert.ok(text.includes("<key>AbandonProcessGroup</key><true/>"));
    }
    const again = f.run("install", "--apply");
    assert.equal(again.code, 0, again.output);
    assert.equal(readFileSync(f.unit, "utf8"), text);
    assert.equal(
      f.readLog().match(pythonRegex(String.raw`enable --now|bootstrap`, "g"))?.length,
      platform === "linux" ? 2 : 1,
    );

    const record = join(f.dir, "watches", "saved.json");
    mkdirSync(dirname(record), { recursive: true });
    writeFileSync(record, "pending notice");
    assert.equal(f.run("uninstall").code, 0);
    assert.ok(existsSync(f.loaded));
    assert.ok(existsSync(f.marker));
    f.env.AO_SKILL_DIR = "/missing";
    const stop = f.run("uninstall", "--apply");
    assert.equal(stop.code, 0, stop.output);
    assert.equal(existsSync(f.unit), false);
    assert.equal(existsSync(f.marker), false);
    assert.equal(existsSync(f.loaded), false);
    const calls = f.readLog();
    assert.equal(f.run("uninstall", "--apply").code, 0);
    assert.equal(
      f.readLog().match(pythonRegex(String.raw`disable --now|bootout`, "g"))?.length,
      calls.match(pythonRegex(String.raw`disable --now|bootout`, "g"))?.length,
    );
    assert.equal(readFileSync(record, "utf8"), "pending notice");
  });

  void test(`${platform} retries failed activation and stop without losing ownership`, (t) => {
    const f = fixture(t, platform);
    f.flags("fail-start", true);
    assert.equal(f.run("install", "--apply").code, 2);
    assert.ok(existsSync(f.unit));
    assert.equal(existsSync(f.marker), false);
    f.flags("fail-start", false);
    assert.equal(f.run("install", "--apply").code, 0);
    f.flags("fail-stop", true);
    assert.equal(f.run("uninstall", "--apply").code, 2);
    assert.ok(existsSync(f.marker));
    assert.ok(existsSync(f.unit));
    f.flags("fail-stop", false);
    rmSync(f.loaded);
    rmSync(f.marker);
    assert.equal(f.run("uninstall", "--apply").code, 0);
    assert.equal(existsSync(f.unit), false);
  });
}

void test("unavailable supervisors skip even the filesystem setup", (t) => {
  const f = fixture(t);
  f.flags("offline", true);
  for (const action of ["install", "uninstall"]) {
    const result = f.run(action, "--apply");
    assert.equal(result.code, 0, result.output);
    assert.match(result.output, pythonRegex(String.raw`^action: `));
    assert.doesNotMatch(result.output, pythonRegex(String.raw`warning:|error:`));
  }
  assert.equal(existsSync(f.dir), false);
  assert.equal(existsSync(dirname(f.unit)), false);
  assert.doesNotMatch(f.readLog(), pythonRegex(String.raw`enable|disable|reload`));
});

void test("foreign files, unit fragments and concurrent changes are refused", (t) => {
  const f = fixture(t);
  mkdirSync(dirname(f.unit), { recursive: true });
  symlinkSync(f.launcher, f.unit);
  for (const action of ["install", "uninstall"]) assert.equal(f.run(action, "--apply").code, 2);
  rmSync(f.unit);
  writeFileSync(f.unit, "foreign");
  for (const action of ["install", "uninstall"]) assert.equal(f.run(action, "--apply").code, 2);
  assert.equal(readFileSync(f.unit, "utf8"), "foreign");
  rmSync(f.unit);
  f.flags("foreign-fragment", true);
  assert.equal(f.run("install", "--apply").code, 2);
  assert.equal(existsSync(f.unit), false);
  f.flags("foreign-fragment", false);
  mkdirSync(f.dir, { recursive: true });
  writeFileSync(f.marker, "foreign");
  assert.equal(f.run("install", "--apply").code, 2);
  assert.equal(f.run("uninstall", "--apply").code, 2);
  assert.equal(readFileSync(f.marker, "utf8"), "foreign");
  rmSync(f.marker);
  const release = tryLock(join(f.dir, "install.lock"), 0);
  assert.ok(release);
  try {
    assert.match(f.run("install", "--apply").output, pythonRegex(String.raw`busy.*action:`));
    assert.equal(existsSync(f.unit), false);
  } finally {
    release();
  }
  assert.doesNotMatch(f.readLog(), pythonRegex(String.raw`enable|disable|reload`));
});

void test("flags are specific to lifecycle and installed skill paths exclude checkouts and caches", (t) => {
  const f = fixture(t);
  assert.equal(f.run("status", "--apply").code, 2);
  assert.equal(f.run("install", "--repo", "o/r", "--apply").code, 2);
  assert.equal(f.run("uninstall", "extra", "--apply").code, 2);
  assert.equal(f.readLog(), "");
  writeFileSync(join(dirname(f.skill), ".git"), "gitdir: /test/checkout");
  assert.match(
    f.run("install", "--apply").output,
    pythonRegex(String.raw`action: .*installed skill`),
  );
  const cached = join(f.home, ".claude", "plugins", "cache", "test", "v1");
  mkdirSync(join(cached, "scripts"), { recursive: true });
  writeFileSync(join(cached, "scripts", "orch"), "");
  writeFileSync(join(cached, "SKILL.md"), "");
  f.env.AO_SKILL_DIR = cached;
  assert.match(
    f.run("install", "--apply").output,
    pythonRegex(String.raw`action: .*installed skill`),
  );
  assert.doesNotMatch(f.readLog(), pythonRegex(String.raw`enable|disable|reload`));
  assert.equal(existsSync(f.dir), false);
});

void test("preflight failures preserve the supervisor and the filesystem", (t) => {
  const f = fixture(t);
  for (const failure of ["fail-gh", "fail-launcher"]) {
    f.flags(failure, true);
    const result = f.run("install", "--apply");
    assert.equal(result.code, 2, result.output);
    assert.ok(result.output.includes("action:"));
    assert.equal(existsSync(f.dir), false);
    assert.equal(existsSync(f.unit), false);
    f.flags(failure, false);
  }
  assert.doesNotMatch(f.readLog(), pythonRegex("enable|bootstrap|daemon-reload"));
});

void test("startup without the service lease fails before recording enablement", (t) => {
  const f = fixture(t);
  f.flags("no-lease", true);
  const result = f.run("install", "--apply");
  assert.equal(result.code, 2, result.output);
  assert.ok(result.output.includes("action:"));
  assert.equal(existsSync(f.marker), false);
});

void test("a new uncached skill uses fallback and can replace the owned unit", (t) => {
  const f = fixture(t);
  const first = f.run("install", "--apply");
  assert.equal(first.code, 0, first.output);
  f.flags("uncached", true);
  f.env.T3CODE_HOME = join(f.home, "second-profile");
  mkdirSync(join(f.home, "unrelated-bin"));
  f.env.PATH = [f.env.PATH, join(f.home, "unrelated-bin")].join(":");
  const next = f.run("install", "--apply");
  assert.equal(next.code, 0, next.output);
  const text = readFileSync(f.unit, "utf8");
  for (const key of [
    "T3CODE_HOME",
    "AGENT_ORCHESTRATION_ASSETS",
    "GH_CONFIG_DIR",
    "AO_BIN_CACHE_DIR",
  ])
    assert.ok(text.includes(key), key);
  assert.doesNotMatch(text, pythonRegex("AO_NATIVE|unrelated-bin|test-token"));
  assert.ok(f.readLog().includes("fallback"));
  assert.ok(f.readLog().includes("daemon-reload"));
});

void test("refuses non-temp unit paths even when XDG_STATE_HOME is inside temp dir (Cap-F1)", (t) => {
  const linux = fixture(t, "linux");
  const linuxEnv = {
    ...linux.env,
    NODE_TEST_CONTEXT: "child",
    XDG_CONFIG_HOME: "/nonexistent-ao-custom-xdg-config",
  };
  for (const action of ["install", "uninstall"] as const) {
    assert.equal(runQueueWatch([action, "--apply"], linuxEnv, "linux"), 2);
    assert.throws(
      () => runServiceInstall(action, true, linuxEnv, "linux"),
      pythonRegex("refusing to access queue-watch"),
    );
  }
  assert.equal(linux.readLog(), "");
  assert.equal(existsSync(linux.dir), false);

  const darwin = fixture(t, "darwin");
  const darwinEnv = {
    ...darwin.env,
    NODE_TEST_CONTEXT: "child",
    HOME: "/nonexistent-ao-decoy-home",
  };
  for (const action of ["install", "uninstall"] as const) {
    assert.equal(runQueueWatch([action, "--apply"], darwinEnv, "darwin"), 2);
    assert.throws(
      () => runServiceInstall(action, true, darwinEnv, "darwin"),
      pythonRegex("refusing to access queue-watch"),
    );
  }
  assert.equal(darwin.readLog(), "");
  assert.equal(existsSync(darwin.dir), false);
});

void test("refuses symlinked systemd/user or unit file escaping temp root", (t) => {
  const f = fixture(t, "linux");
  const systemdDir = join(f.env.XDG_CONFIG_HOME, "systemd");
  const userDir = join(systemdDir, "user");
  const env = { ...f.env, NODE_TEST_CONTEXT: "child" };

  // Existing outside-temp target on systemd/user
  mkdirSync(systemdDir, { recursive: true });
  symlinkSync("/etc", userDir);
  for (const action of ["install", "uninstall"] as const) {
    assert.equal(runQueueWatch([action, "--apply"], env, "linux"), 2);
    assert.throws(
      () => runServiceInstall(action, true, env, "linux"),
      pythonRegex("refusing to access queue-watch"),
    );
  }
  assert.equal(f.readLog(), "");

  // Dangling outside-temp target on systemd/user
  rmSync(userDir);
  symlinkSync("/nonexistent-ao-decoy-config", userDir);
  assert.throws(
    () => runServiceInstall("install", true, env, "linux"),
    pythonRegex("refusing to access queue-watch"),
  );
  assert.equal(f.readLog(), "");

  // Symlinked unit file escaping temp root
  rmSync(userDir);
  mkdirSync(userDir, { recursive: true });
  symlinkSync("/etc/hosts", f.unit);
  for (const action of ["install", "uninstall"] as const) {
    assert.equal(runQueueWatch([action, "--apply"], env, "linux"), 2);
    assert.throws(
      () => runServiceInstall(action, true, env, "linux"),
      pythonRegex("refusing to access queue-watch"),
    );
  }
  assert.equal(f.readLog(), "");
});
