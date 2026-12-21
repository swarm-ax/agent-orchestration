// Per-user timer installer: dry run, apply, idempotent re-install, foreign units, uninstall and
// the kill switch, for systemd, launchd and cron. Scheduler commands are recorded, never run.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  detectScheduler,
  planTimer,
  timerMinutes,
  type Runner,
  type Scheduler,
  type TimerOptions,
} from "./entry.ts";

interface Fake {
  calls: { argv: string[]; input?: string }[];
  crontab: string | null;
  run: Runner;
}

function fake(status = 0): Fake {
  const state: Fake = {
    calls: [],
    crontab: null,
    run: (argv, input) => {
      state.calls.push(input === undefined ? { argv: [...argv] } : { argv: [...argv], input });
      if (argv[0] === "crontab" && argv[1] === "-l")
        return state.crontab === null
          ? { status: 1, stdout: "" }
          : { status: 0, stdout: state.crontab };
      if (argv[0] === "crontab" && argv[1] === "-") state.crontab = input ?? "";
      return { status, stdout: "" };
    },
  };
  return state;
}

function argvs(runner: Fake): string[][] {
  return runner.calls.map((call) => call.argv);
}

function withHome(run: (home: string) => void): void {
  const home = mkdtempSync(join(tmpdir(), "orch-supervision-timer-"));
  try {
    run(home);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

function options(
  home: string,
  scheduler: Scheduler,
  runner: Fake,
  extra: Partial<TimerOptions> = {},
): TimerOptions {
  return {
    action: "install",
    scheduler,
    apply: false,
    uid: 501,
    env: {},
    run: runner.run,
    target: {
      minutes: 5,
      argv: ["/opt/node", "/eng/src/supervision/entry.ts", "tick"],
      cacheDir: join(home, ".cache", "ao-node"),
      home,
      configHome: join(home, ".config"),
    },
    ...extra,
  };
}

const SERVICE = (home: string) =>
  join(home, ".config", "systemd", "user", "ao-supervision.service");
const TIMER = (home: string) => join(home, ".config", "systemd", "user", "ao-supervision.timer");

void test("systemd: dry run prints the diff and commands, apply writes and enables, re-install is unchanged", () => {
  withHome((home) => {
    const runner = fake();
    const dry = planTimer(options(home, "systemd", runner));
    assert.equal(dry.status, "changed");
    assert.ok(dry.diff.includes('+ExecStart="/opt/node" "/eng/src/supervision/entry.ts" "tick"'));
    assert.ok(dry.diff.includes("+OnUnitInactiveSec=5min"));
    assert.deepEqual(dry.commands, [
      ["systemctl", "--user", "daemon-reload"],
      ["systemctl", "--user", "enable", "--now", "ao-supervision.timer"],
    ]);
    assert.equal(existsSync(SERVICE(home)), false);
    assert.equal(runner.calls.length, 0);
    const applied = planTimer(options(home, "systemd", runner, { apply: true }));
    assert.equal(applied.status, "changed");
    assert.ok(readFileSync(TIMER(home), "utf8").startsWith("# ao-supervision-timer: "));
    assert.deepEqual(argvs(runner), dry.commands);
    const again = planTimer(options(home, "systemd", runner, { apply: true }));
    assert.deepEqual([again.status, again.diff, runner.calls.length], ["unchanged", "", 2]);
  });
});

void test("a unit without the marker is a conflict and is never overwritten", () => {
  withHome((home) => {
    mkdirSync(join(home, ".config", "systemd", "user"), { recursive: true });
    writeFileSync(SERVICE(home), "[Service]\nExecStart=/bin/true\n");
    const runner = fake();
    const plan = planTimer(options(home, "systemd", runner, { apply: true }));
    assert.equal(plan.status, "conflict");
    assert.equal(plan.reason?.includes("without the ao-supervision-timer marker"), true);
    assert.equal(readFileSync(SERVICE(home), "utf8"), "[Service]\nExecStart=/bin/true\n");
    assert.equal(runner.calls.length, 0);
  });
});

void test("systemd uninstall stops the timer, removes only marked files and reloads", () => {
  withHome((home) => {
    const runner = fake();
    planTimer(options(home, "systemd", runner, { apply: true }));
    runner.calls.length = 0;
    const plan = planTimer(options(home, "systemd", runner, { apply: true, action: "uninstall" }));
    assert.equal(plan.status, "changed");
    assert.deepEqual(argvs(runner), [
      ["systemctl", "--user", "disable", "--now", "ao-supervision.timer"],
      ["systemctl", "--user", "daemon-reload"],
    ]);
    assert.deepEqual([existsSync(SERVICE(home)), existsSync(TIMER(home))], [false, false]);
    const none = planTimer(options(home, "systemd", runner, { action: "uninstall" }));
    assert.equal(none.status, "unchanged");
  });
});

void test("launchd writes one plist with the interval and bootstraps it", () => {
  withHome((home) => {
    const runner = fake(1);
    const plan = planTimer(options(home, "launchd", runner, { apply: true }));
    const plist = join(home, "Library", "LaunchAgents", "io.github.swarm-ax.ao-supervision.plist");
    const text = readFileSync(plist, "utf8");
    const comment = text.slice(text.indexOf("<!--") + 4, text.indexOf("-->"));
    assert.equal(comment.includes("--"), false, "XML comments cannot hold a double hyphen");
    assert.equal(plan.status, "conflict", "bootstrap failing is reported");
    assert.ok(
      readFileSync(plist, "utf8").includes("<key>StartInterval</key><integer>300</integer>"),
    );
    assert.deepEqual(argvs(runner), [
      ["launchctl", "bootout", "gui/501/io.github.swarm-ax.ao-supervision"],
      ["launchctl", "bootstrap", "gui/501", plist],
    ]);
    const ok = fake();
    const again = planTimer(options(home, "launchd", ok, { apply: true, action: "uninstall" }));
    assert.equal(again.status, "changed");
    assert.equal(existsSync(plist), false);
  });
});

void test("cron keeps other lines and replaces only the marked one", () => {
  withHome((home) => {
    const runner = fake();
    runner.crontab = "0 3 * * * backup\n";
    const target = options(home, "cron", runner, { apply: true });
    assert.equal(planTimer(target).status, "changed");
    const lines = String(runner.crontab).trimEnd().split("\n");
    assert.equal(lines[0], "0 3 * * * backup");
    assert.ok((lines[1] ?? "").startsWith("*/5 * * * * NODE_COMPILE_CACHE="));
    assert.ok((lines[1] ?? "").endsWith(" >/dev/null # ao-supervision-timer"));
    assert.equal(planTimer(target).status, "unchanged");
    planTimer({ ...target, action: "uninstall" });
    assert.equal(runner.crontab, "0 3 * * * backup\n");
  });
});

void test("AO_SUPERVISION=0 blocks install, writes nothing, and still lets uninstall run", () => {
  withHome((home) => {
    const runner = fake();
    const off = { AO_SUPERVISION: "0" };
    planTimer(options(home, "systemd", runner, { apply: true }));
    runner.calls.length = 0;
    rmSync(TIMER(home));
    const plan = planTimer(options(home, "systemd", runner, { apply: true, env: off }));
    assert.equal(plan.status, "disabled");
    assert.equal(plan.reason, "supervision disabled via AO_SUPERVISION=0");
    assert.equal(existsSync(TIMER(home)), false);
    assert.equal(runner.calls.length, 0);
    const removed = planTimer(
      options(home, "systemd", runner, { apply: true, env: off, action: "uninstall" }),
    );
    assert.equal(removed.status, "changed");
    assert.equal(existsSync(SERVICE(home)), false);
  });
});

void test("timer_minutes defaults to 5 and keeps 2 to 60", () => {
  assert.deepEqual(timerMinutes(undefined), { minutes: 5 });
  assert.deepEqual(timerMinutes(2), { minutes: 2 });
  assert.deepEqual(timerMinutes(60), { minutes: 60 });
  for (const bad of [1, 61, 2.5, "5", true])
    assert.deepEqual(timerMinutes(bad), {
      minutes: 5,
      note: "set preferences.tick.timer_minutes to an integer from 2 to 60",
    });
});

void test("scheduler detection: launchd on macOS, systemd when the user manager answers, else cron", () => {
  assert.equal(detectScheduler("darwin", fake(1).run), "launchd");
  assert.equal(detectScheduler("linux", fake(0).run), "systemd");
  assert.equal(detectScheduler("linux", fake(1).run), "cron");
});
