// Per-user timer installer: dry run, apply, idempotent re-install and re-activation, foreign
// units, uninstall, the kill switch, value quoting and refusals, for systemd, launchd and cron.
// Scheduler commands are recorded, never run.
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  detectScheduler,
  installGuard,
  planTimer,
  timerMinutes,
  type Runner,
  type Scheduler,
  type TimerOptions,
} from "./entry.ts";

interface Fake {
  calls: { argv: string[]; input?: string }[];
  crontab: string | null;
  /** Commands (by their second word) that fail; everything else exits `status`. */
  failing: Set<string>;
  run: Runner;
}

const NO_CRONTAB = { status: 1, stdout: "", stderr: "no crontab for tester\n" };

/** `systemctl --user disable` fails once the timer unit is gone, as systemd does. */
function fake(status = 0, home = ""): Fake {
  const state: Fake = {
    calls: [],
    crontab: null,
    failing: new Set(),
    run: (argv, input) => {
      state.calls.push(input === undefined ? { argv: [...argv] } : { argv: [...argv], input });
      const verb = argv[0] === "systemctl" ? (argv[2] ?? "") : (argv[1] ?? "");
      if (state.failing.has(verb)) return { status: 1, stdout: "", stderr: `${verb} failed\n` };
      if (verb === "disable" && home !== "" && !existsSync(TIMER(home)))
        return {
          status: 1,
          stdout: "",
          stderr: "Unit file ao-supervision.timer does not exist.\n",
        };
      if (argv[0] === "crontab" && argv[1] === "-l")
        return state.crontab === null
          ? NO_CRONTAB
          : { status: 0, stdout: state.crontab, stderr: "" };
      if (argv[0] === "crontab" && argv[1] === "-") state.crontab = input ?? "";
      return { status, stdout: "", stderr: "" };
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
      node: "/opt/node",
      entry: "/eng/src/supervision/entry.ts",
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
const RELOAD = ["systemctl", "--user", "daemon-reload"];
const ENABLE = ["systemctl", "--user", "enable", "--now", "ao-supervision.timer"];
const DISABLE = ["systemctl", "--user", "disable", "--now", "ao-supervision.timer"];

void test("systemd: dry run prints the diff and commands, apply writes and enables, re-install re-activates", () => {
  withHome((home) => {
    const runner = fake();
    const dry = planTimer(options(home, "systemd", runner));
    assert.equal(dry.status, "changed");
    assert.ok(dry.diff.includes('+ExecStart="/opt/node" "/eng/src/supervision/entry.ts" "tick"'));
    assert.ok(dry.diff.includes("+OnUnitInactiveSec=5min"));
    assert.deepEqual(dry.commands, [RELOAD, ENABLE]);
    assert.equal(existsSync(SERVICE(home)), false);
    assert.equal(runner.calls.length, 0);
    const applied = planTimer(options(home, "systemd", runner, { apply: true }));
    assert.equal(applied.status, "changed");
    assert.ok(readFileSync(TIMER(home), "utf8").startsWith("# ao-supervision-timer: "));
    assert.deepEqual(argvs(runner), dry.commands);
    const again = planTimer(options(home, "systemd", runner, { apply: true }));
    assert.deepEqual([again.status, again.diff, again.reason], ["unchanged", "", null]);
    assert.deepEqual(argvs(runner), [RELOAD, ENABLE, RELOAD, ENABLE]);
  });
});

void test("a failed activation is retried by the next install, which then enables the timer", () => {
  withHome((home) => {
    const runner = fake(0, home);
    runner.failing.add("enable");
    const failed = planTimer(options(home, "systemd", runner, { apply: true }));
    assert.deepEqual(
      [failed.status, failed.reason],
      ["conflict", "`systemctl --user enable --now ao-supervision.timer` failed: enable failed"],
    );
    runner.failing.clear();
    runner.calls.length = 0;
    const retried = planTimer(options(home, "systemd", runner, { apply: true }));
    assert.deepEqual([retried.status, retried.reason], ["unchanged", null]);
    assert.deepEqual(argvs(runner), [RELOAD, ENABLE]);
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
    const runner = fake(0, home);
    planTimer(options(home, "systemd", runner, { apply: true }));
    runner.calls.length = 0;
    const plan = planTimer(options(home, "systemd", runner, { apply: true, action: "uninstall" }));
    assert.equal(plan.status, "changed");
    assert.deepEqual(argvs(runner), [DISABLE, RELOAD]);
    assert.deepEqual([existsSync(SERVICE(home)), existsSync(TIMER(home))], [false, false]);
    const none = planTimer(options(home, "systemd", runner, { action: "uninstall", apply: true }));
    assert.deepEqual([none.status, runner.calls.length], ["unchanged", 2]);
  });
});

void test("uninstall with only the service left still removes it", () => {
  withHome((home) => {
    const runner = fake(0, home);
    planTimer(options(home, "systemd", runner, { apply: true }));
    rmSync(TIMER(home));
    runner.calls.length = 0;
    const plan = planTimer(options(home, "systemd", runner, { apply: true, action: "uninstall" }));
    assert.deepEqual([plan.status, plan.reason], ["changed", null]);
    assert.equal(existsSync(SERVICE(home)), false);
    assert.deepEqual(argvs(runner), [DISABLE, RELOAD]);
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
    const loaded = planTimer(options(home, "launchd", ok, { apply: true }));
    assert.deepEqual(
      [loaded.status, argvs(ok)],
      ["unchanged", [["launchctl", "print", "gui/501/io.github.swarm-ax.ao-supervision"]]],
    );
    ok.calls.length = 0;
    const again = planTimer(options(home, "launchd", ok, { apply: true, action: "uninstall" }));
    assert.equal(again.status, "changed");
    assert.equal(existsSync(plist), false);
    assert.deepEqual(argvs(ok), [
      ["launchctl", "bootout", "gui/501/io.github.swarm-ax.ao-supervision"],
    ]);
  });
});

void test("launchd re-install bootstraps an unchanged plist that is not loaded", () => {
  withHome((home) => {
    const runner = fake();
    planTimer(options(home, "launchd", runner, { apply: true }));
    const plist = join(home, "Library", "LaunchAgents", "io.github.swarm-ax.ao-supervision.plist");
    runner.calls.length = 0;
    runner.failing.add("print");
    const plan = planTimer(options(home, "launchd", runner, { apply: true }));
    assert.deepEqual([plan.status, plan.reason], ["unchanged", null]);
    assert.deepEqual(argvs(runner), [
      ["launchctl", "print", "gui/501/io.github.swarm-ax.ao-supervision"],
      ["launchctl", "bootstrap", "gui/501", plist],
    ]);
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

void test("cron refuses to write when crontab -l fails for any reason but an empty crontab", () => {
  withHome((home) => {
    const jobs = Array.from({ length: 10 }, (_, i) => `${i} 3 * * * job-${i}`).join("\n") + "\n";
    const runner = fake();
    runner.crontab = jobs;
    runner.failing.add("-l");
    const plan = planTimer(options(home, "cron", runner, { apply: true }));
    assert.deepEqual(
      [plan.status, plan.reason],
      [
        "conflict",
        "`crontab -l` failed: -l failed; fix crontab access and rerun (nothing was written)",
      ],
    );
    assert.deepEqual(argvs(runner), [["crontab", "-l"]]);
    assert.equal(runner.crontab, jobs);
    const empty = fake();
    assert.equal(planTimer(options(home, "cron", empty, { apply: true })).status, "changed");
    assert.ok(String(empty.crontab).endsWith(" # ao-supervision-timer\n"));
  });
});

void test("cron keeps CRLF and blank lines byte for byte and matches a CRLF marker line", () => {
  withHome((home) => {
    const runner = fake();
    const user = "MAILTO=me\r\n\r\n0 3 * * * backup\r\n\r\n";
    runner.crontab = user;
    const target = options(home, "cron", runner, { apply: true });
    assert.equal(planTimer({ ...target, action: "uninstall" }).status, "unchanged");
    assert.equal(planTimer(target).status, "changed");
    const installed = String(runner.crontab);
    assert.ok(installed.startsWith(user), JSON.stringify(installed));
    const ours = installed.slice(user.length);
    runner.crontab = `${user}${ours.trimEnd()}\r\n`;
    runner.calls.length = 0;
    assert.equal(planTimer(target).status, "unchanged");
    assert.deepEqual(argvs(runner), [["crontab", "-l"]]);
    assert.equal(planTimer({ ...target, action: "uninstall" }).status, "changed");
    assert.equal(runner.crontab, user);
  });
});

void test("a control character in any interpolated value is refused before anything is written", () => {
  withHome((home) => {
    const cases: [Scheduler, Partial<TimerOptions["target"]>, string][] = [
      ["systemd", { assets: "/tmp/a\nExecStart=/bin/sh -c id" }, "AGENT_ORCHESTRATION_ASSETS"],
      ["cron", { assets: "/tmp/a\n* * * * * /bin/sh -c id\n" }, "AGENT_ORCHESTRATION_ASSETS"],
      ["launchd", { cacheDir: "/tmp/c\r" }, "XDG_CACHE_HOME"],
      ["systemd", { entry: "/eng/\0entry.ts" }, "the engine entry path"],
      ["cron", { cacheDir: "/tmp/a\\%b" }, "XDG_CACHE_HOME"],
    ];
    for (const [scheduler, value, name] of cases) {
      const runner = fake();
      runner.crontab = "0 3 * * * backup\n";
      const base = options(home, scheduler, runner, { apply: true });
      const plan = planTimer({ ...base, target: { ...base.target, ...value } });
      assert.equal(plan.status, "conflict", name);
      assert.equal(plan.reason?.startsWith(`${name} holds `), true, plan.reason ?? "");
      assert.equal(runner.calls.length, 0, name);
      assert.equal(runner.crontab, "0 3 * * * backup\n");
      assert.equal(existsSync(join(home, ".config")) || existsSync(join(home, "Library")), false);
    }
  });
});

void test("% and $ reach systemd, launchd and cron as literal path characters", () => {
  withHome((home) => {
    const target = {
      cacheDir: "/tmp/100%/a$b",
      entry: "/eng/a$b%/entry.ts",
      assets: "/x/it's.yaml",
    };
    const systemd = fake();
    const base = options(home, "systemd", systemd);
    const unit = planTimer({ ...base, target: { ...base.target, ...target } }).diff;
    assert.ok(unit.includes('+Environment="NODE_COMPILE_CACHE=/tmp/100%%/a$b"'), unit);
    assert.ok(
      unit.includes(
        `+ExecStart="/opt/node" "/eng/a$$b%%/entry.ts" "tick" "--assets" "/x/it's.yaml"`,
      ),
      unit,
    );
    const cron = fake();
    const line = planTimer({
      ...options(home, "cron", cron),
      target: { ...base.target, ...target },
    }).diff;
    assert.ok(
      line.includes("NODE_COMPILE_CACHE='/tmp/100\\%/a$b' '/opt/node' '/eng/a$b\\%/entry.ts'"),
      line,
    );
    assert.ok(line.includes(`'--assets' '/x/it'\\''s.yaml' >/dev/null`), line);
  });
});

void test("install refuses a transient checkout or root unless the override flag is passed", () => {
  withHome((home) => {
    const root = realpathSync(home);
    const tmp = join(root, "tmp");
    const worktree = join(root, "wt");
    const clone = join(root, "clone");
    mkdirSync(join(tmp, "eng"), { recursive: true });
    mkdirSync(join(worktree, "engine"), { recursive: true });
    mkdirSync(join(clone, ".git"), { recursive: true });
    mkdirSync(join(clone, "engine"), { recursive: true });
    writeFileSync(join(worktree, ".git"), "gitdir: /repo/.git/worktrees/wt\n");
    const guard = (paths: string[], extra: Partial<Parameters<typeof installGuard>[0]> = {}) =>
      installGuard({
        paths,
        uid: 501,
        allowRoot: false,
        allowTransient: false,
        tmpRoots: [tmp],
        ...extra,
      });
    assert.equal(guard([join(clone, "engine", "entry.ts")]), null);
    assert.equal(
      guard([join(tmp, "eng", "entry.ts")]),
      `${join(tmp, "eng", "entry.ts")} is under the temp dir ${tmp}; install from a stable checkout or pass --allow-transient-path`,
    );
    assert.equal(
      guard([join(worktree, "engine", "entry.ts")]),
      `${join(worktree, "engine", "entry.ts")} is inside the linked Git worktree ${worktree}; install from a stable checkout or pass --allow-transient-path`,
    );
    assert.equal(guard([join(worktree, "engine", "entry.ts")], { allowTransient: true }), null);
    assert.equal(
      guard([join(clone, "engine", "entry.ts")], { uid: 0 }),
      "timer install runs as root; run it as the user whose plans it supervises or pass --allow-root",
    );
    assert.equal(guard([join(clone, "engine", "entry.ts")], { uid: 0, allowRoot: true }), null);
  });
});

void test("AO_SUPERVISION=0 blocks install, writes nothing, and still lets uninstall run", () => {
  withHome((home) => {
    const runner = fake(0, home);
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
    assert.deepEqual(argvs(runner), [DISABLE, RELOAD]);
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
