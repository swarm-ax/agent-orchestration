import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { runTick } from "./entry.ts";
import { runCases, tick, type Case } from "./harness.process.test.ts";

// The batch tick on a host with assets, a repository policy, a ledger or a worktree summary. The
// options it reads are Python's; what `_tick_tier_actions`, a quality claim or a worktree note
// would act on defers before any write. Each answered case runs the real orch.py on a twin sandbox.
const NOW = ["--now", "2026-03-04T05:06:07Z"];
const plan = (state = "in progress"): string =>
  [
    "# plan",
    "",
    "## Current state",
    "",
    "- Owner thread: owner-1",
    "",
    "### Items",
    "| ID | Item | State | Needs owner | Threads |",
    "| --- | --- | --- | --- | --- |",
    `| a-1 | a-1 title | ${state} | no | t-1 |`,
    "",
  ].join("\n");
const thread = (at = "2026-03-04T05:00:00Z", status = "running") => ({
  id: "t-1",
  status,
  last_run_outcome: "unknown",
  last_activity_at: at,
});
const STALLED = thread("2026-03-04T01:00:00Z", "idle");
const LEDGER = '{"event": "usage", "ts": "2026-03-04T00:00:00Z", "tier": "fast"}\n';
const USAGE_ON = "preferences:\n  ledger:\n    usage_enabled: true\n";
const POLICY = ".agents/orchestration.md";
const prefs = (section: string, body: string): string =>
  `preferences:\n  ${section}:\n${body
    .split("\n")
    .map((line) => "    " + line)
    .join("\n")}\n`;

/** A plans folder with one supervised item on thread `t-1`, and a snapshot of `threads`. */
function host(
  home: Record<string, string>,
  threads: unknown[] = [thread()],
  extra: Partial<Case> = {},
): Partial<Case> {
  return {
    ...extra,
    files: { "s.json": JSON.stringify({ threads }), ...extra.files },
    home: { "plans/p.md": plan(), ...home },
    homeDirs: ["plans"],
    mutates: true,
  };
}
const run = (name: string, extra: Partial<Case>): Case =>
  tick(name, ["--snapshot", "s.json", ...NOW], extra);
const defers = (name: string, extra: Partial<Case>, reason: string): Case =>
  run(name, { ...extra, mutates: false, defers: true, reason });

// An item whose thread the open t3 listing does not show: `not open`, a thread no longer at work.
const listed = [
  "# plan",
  "",
  "## Current state",
  "",
  "- Owner thread: owner-1",
  "",
  "### Items",
  "| ID | Item | State | Needs owner | Threads | Thread harnesses |",
  "| --- | --- | --- | --- | --- | --- |",
  '| a-1 | a-1 title | in progress | no | t-1 | {"t-1": "t3"} |',
  "",
].join("\n");
const unlisted = JSON.stringify({
  threads: [{ ...thread(), harness: "cursor" }],
  listing: { coverage: "open", harness: "t3" },
});

const claimed = JSON.stringify({ days: { '["owner-1", "t-1"]': "2026-03-04" } }) + "\n";
const repo = {
  files: { ".git/HEAD": "ref: refs/heads/main\n" },
  dirs: [".git/objects", ".git/refs"],
};

const cases: Case[] = [
  run(
    "assets the batch tick reads nothing from",
    host({ "assets.yaml": prefs("tick", "sources: [local]\ntimer_minutes: 30") }),
  ),
  run(
    "custom state prefixes",
    host({
      "assets.yaml": prefs("board", "state_prefixes:\n  in-progress: [working]"),
      "plans/p.md": plan("working"),
    }),
  ),
  run("the nudge time zone UTC", host({ "assets.yaml": prefs("board", "nudge_timezone: UTC") })),
  run(
    "a repository policy without tick fields",
    host({}, [thread()], { files: { [POLICY]: "# Policy\n" } }),
  ),
  run("a ledger and no thread at work", host({ "ledger.jsonl": LEDGER }, [])),
  run("the usage ledger on and no stalled block", host({ "assets.yaml": USAGE_ON }, [])),
  run(
    "the usage ledger on and a finished thread",
    host({ "assets.yaml": USAGE_ON }, [
      { ...thread(), status: "idle", last_run_outcome: "completed" },
    ]),
  ),
  run(
    "the usage ledger on and a stalled block claimed today",
    host({ "assets.yaml": USAGE_ON, "plans/.conversations.tick.json": claimed }, [STALLED]),
  ),
  ...["ts", "python", "hybrid"].map((engine) =>
    run(
      `a launcher's engine choice ${engine}`,
      host({}, [thread()], { vars: { AO_ENGINE: engine } }),
    ),
  ),
  run(
    "the launcher's other variables",
    host({}, [thread()], {
      vars: {
        GIT_EDITOR: "true",
        AO_NATIVE: "0",
        AO_ENGINE_SHADOW: "0",
        AO_ENGINE_RECORD: "x",
        AO_ENGINE_DIR: "/x",
        AO_PYTHON_CLI: "1",
        AO_BIN_CACHE_DIR: "/x",
        _AO_LAUNCHER_PID: "1",
        _AO_HANDED_OFF: "1",
      },
    }),
  ),
  run("an empty Codex home", host({}, [thread()], { vars: { CODEX_HOME: "" } })),
  run(
    "a worktree summary of another checkout",
    host({ [`.worktrees-${"0".repeat(64)}.json`]: "{}\n" }, [thread()], repo),
  ),
  run(
    "a worktree summary outside a checkout",
    host({ [`.worktrees-${"0".repeat(64)}.json`]: "{}\n" }),
  ),
  tick(
    "assets in a folder that does not exist",
    ["--snapshot", "s.json", "--plans-dir", "plans", ...NOW],
    {
      files: { "s.json": JSON.stringify({ threads: [thread()] }), "plans/p.md": plan() },
      assetsAt: "nowhere/assets.yaml",
      mutates: true,
    },
  ),
  run("an empty provider list", host({ "assets.yaml": "providers: []\n" })),
  run("a provider list left empty", host({ "assets.yaml": "providers:\n" })),
  run(
    "fast flags off, a ledger and a thread at work",
    host({ "assets.yaml": prefs("usage", "flag_unapproved_fast: false"), "ledger.jsonl": LEDGER }),
  ),
  run("a stalled block with the usage ledger off", host({}, [STALLED])),
  run(
    "a ledger and a thread the open listing does not show",
    host({ "ledger.jsonl": LEDGER, "plans/p.md": listed }, [], { files: { "s.json": unlisted } }),
  ),
  ...[
    ["finished", "completed"],
    ["cancelled", "cancelled"],
  ].map(([name = "", outcome = ""]) =>
    run(
      `a ledger and a ${name} thread`,
      host({ "ledger.jsonl": LEDGER }, [
        { ...thread(), status: "idle", last_run_outcome: outcome },
      ]),
    ),
  ),

  run("provider pools without a native probe", host({ "assets.yaml": "providers:\n  - id: p1\n" })),
  run("fast approvals", host({ "assets.yaml": prefs("approved_fast", "") })),
  run("Codex tier settings", host({ ".codex/config.toml": 'service_tier = "fast"\n' })),
  run(
    "Claude settings in their own folder",
    host({}, [thread()], {
      files: { "claude/settings.json": "{}\n" },
      vars: { CLAUDE_CONFIG_DIR: "claude" },
    }),
  ),
  run("a Codex home under the tilde", host({}, [thread()], { vars: { CODEX_HOME: "~/c" } })),
  run(
    "an empty Codex home beside a Codex config",
    host({ ".codex/config.toml": 'service_tier = "fast"\n' }, [thread()], {
      vars: { CODEX_HOME: "" },
    }),
  ),
  run("a local catalog", host({ "catalog.local.yaml": "models: []\n" })),
  run("a ledger and a thread at work", host({ "ledger.jsonl": LEDGER })),
  run(
    "a ledger archive and a thread at work",
    host({ "ledger.jsonl.archive-0000000000000001": LEDGER }),
  ),
  ...["Tick", "Board", "Usage", "Ledger", "Worktrees"].map((field) =>
    defers(
      `a policy that overrides ${field}`,
      host({}, [thread()], { files: { [POLICY]: `# Policy\n\n- ${field}: {}\n` } }),
      "repository policy overrides tick options",
    ),
  ),
  ...[
    ["tick", "stall_minutes: 30"],
    ["tick", "stall_minutes_by_work_type:\n  review: 30"],
    ["worktrees", "retire: off"],
  ].map(([section = "", body = ""]) =>
    defers(
      `assets that set ${body.split(":")[0]}`,
      host({ "assets.yaml": prefs(section, body) }),
      "tick or worktree preferences need Python",
    ),
  ),
  run(
    "a nudge time zone",
    host({ "assets.yaml": prefs("board", "nudge_timezone: Europe/Madrid") }),
  ),
  run(
    "a claim on the previous date in the preferred zone",
    host({ "assets.yaml": prefs("board", "nudge_timezone: America/Los_Angeles") }, [STALLED]),
  ),
  run(
    "the local nudge zone matches Python near midnight",
    host({ "assets.yaml": prefs("board", "nudge_timezone: local") }, [STALLED], {
      vars: { TZ: "America/Los_Angeles" },
    }),
  ),
  ...["TZDIR", "PYTHONTZPATH"].map((variable) =>
    defers(
      `the local nudge zone with ${variable} overridden`,
      host({ "assets.yaml": prefs("board", "nudge_timezone: local") }, [STALLED], {
        vars: { TZ: "America/New_York", [variable]: "/nonexistent" },
      }),
      "configured time zone database needs Python",
    ),
  ),
  run(
    "an invalid nudge zone uses UTC",
    host({ "assets.yaml": prefs("board", "nudge_timezone: No/Such_Zone") }, [STALLED]),
  ),
  run(
    "a policy nudge zone overrides the assets zone",
    host({ "assets.yaml": prefs("board", "nudge_timezone: America/Los_Angeles") }, [STALLED], {
      files: { [POLICY]: '- Board: {"nudge_timezone":"UTC"}\n' },
    }),
  ),
  run(
    "policy fast flags off override the assets preference",
    host(
      {
        "assets.yaml": prefs("usage", "flag_unapproved_fast: true"),
        "ledger.jsonl":
          '{"event":"usage","tier_thread":"t-1","source":"codex","service_tier":"fast","ts":"2026-03-04T00:00:00Z"}\n',
      },
      [thread()],
      {
        files: { [POLICY]: '- Usage: {"flag_unapproved_fast":false}\n' },
      },
    ),
  ),
  defers(
    "a thread ID limit",
    host({ "assets.yaml": prefs("board", "thread_id_max_chars: 100") }),
    "board.thread_id_max_chars is not the default",
  ),
  defers(
    "a ledger index choice",
    host({}, [thread()], { vars: { AO_LEDGER_INDEX: "0" } }),
    "steering variable",
  ),
];

await runCases(cases);

const scripts = new URL("../../../../skills/agent-orchestration/scripts/", import.meta.url)
  .pathname;
const LOCATION =
  "import sys; sys.path.insert(0, sys.argv[1]); import orch_worktrees as w; " +
  "print(w._worktree_summary_location(None, sys.argv[2])[0])";

await test("the batch tick defers on an empty home folder", () => {
  const dir = mkdtempSync(join(tmpdir(), "tick-host-"));
  try {
    mkdirSync(join(dir, "plans"));
    writeFileSync(join(dir, "s.json"), JSON.stringify({ threads: [thread()] }));
    writeFileSync(join(dir, "plans/p.md"), plan());
    // Python's `expanduser` reads an empty HOME as the root folder.
    const vars = { PATH: process.env.PATH, HOME: "", LANG: "C.UTF-8", TZ: process.env.TZ };
    const result = runTick(["--snapshot", "s.json", ...NOW], {
      cwd: dir,
      assetsPath: join(dir, "assets.yaml"),
      home: "",
      env: vars,
    });
    assert.deepEqual(result, { status: "defer", reason: "tier settings path needs Python" });
    assert.deepEqual(readdirSync(join(dir, "plans")), ["p.md"], "a deferral must not write");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test("the batch tick answers on its own checkout's worktree summary", () => {
  const dir = mkdtempSync(join(tmpdir(), "tick-host-"));
  try {
    const home = join(dir, "home");
    const work = join(dir, "work");
    mkdirSync(join(home, "plans"), { recursive: true });
    mkdirSync(join(work, ".git/objects"), { recursive: true });
    mkdirSync(join(work, ".git/refs"));
    writeFileSync(join(work, ".git/HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(work, "s.json"), JSON.stringify({ threads: [thread()] }));
    writeFileSync(join(home, "plans/p.md"), plan());
    const assets = join(home, "assets.yaml");
    const vars = { PATH: process.env.PATH, HOME: home, LANG: "C.UTF-8", TZ: process.env.TZ };
    const where = spawnSync("python3", ["-I", "-c", LOCATION, scripts, assets], {
      cwd: work,
      env: vars,
      encoding: "utf8",
    });
    assert.equal(where.status, 0, where.stderr);
    writeFileSync(where.stdout.trim(), "{}\n", { mode: 0o600 });
    const result = runTick(["--snapshot", "s.json", ...NOW], {
      cwd: work,
      assetsPath: assets,
      home,
      env: vars,
    });
    assert.deepEqual(result, {
      status: "handled",
      exitCode: 0,
      stdout: "conversations: 1 healthy\naction: none\n",
      stderr: "",
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
