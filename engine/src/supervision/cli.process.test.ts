// `node src/supervision/entry.ts tick|timer`: the command a per-user timer runs, and its installer.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const entry = fileURLToPath(new URL("./entry.ts", import.meta.url));

const PLAN = [
  "# sample",
  "",
  "## Current state",
  "",
  "- Owner thread: owner-a",
  "",
  "| ID | Item | State | Needs owner | Threads |",
  "| --- | --- | --- | --- | --- |",
  "| child | child | in progress | no | worker-1 |",
  "",
].join("\n");

/** `entry.ts args` with HOME at `root`, under the shell `limit` (a ulimit) when one is given. */
function run(root: string, args: string[], env: Record<string, string> = {}, limit = "") {
  const command = [process.execPath, entry, ...args];
  const argv = limit === "" ? command : ["bash", "-c", `${limit} && exec "$@"`, "bash", ...command];
  return spawnSync(argv[0] ?? "", argv.slice(1), {
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", HOME: root, ...env },
    cwd: root,
    // A run that hangs (on a FIFO, say) fails its test instead of stalling the suite.
    timeout: 20_000,
  });
}

const NOW = "2026-11-20T21:00:00Z";
const SNAPSHOT = JSON.stringify({
  threads: [
    {
      id: "worker-1",
      status: "idle",
      last_run_outcome: "completed",
      last_activity_at: "2026-11-20T20:55:00Z",
    },
  ],
});

const errorLines = (stderr: string): string[] =>
  stderr.split("\n").filter((line) => line.startsWith("error:"));

/** A HOME whose assets.yaml turns the fleet supervisor on over the dirs `names` under it. */
function fleetHome(names: string[]): { root: string; dirs: string[] } {
  const root = mkdtempSync(join(tmpdir(), "orch-supervision-cli-fleet-"));
  const dirs = names.map((name) => join(root, name));
  const config = join(root, ".config", "agent-orchestration");
  mkdirSync(config, { recursive: true });
  writeFileSync(
    join(config, "assets.yaml"),
    `preferences:\n  tick:\n    sources: local\n  fleet:\n    supervisor: on\n    supervisor_plans_dirs:\n${dirs.map((dir) => `      - ${dir}\n`).join("")}`,
  );
  return { root, dirs };
}

void test("tick prints one informational envelope per crossing, then stays silent", () => {
  const root = mkdtempSync(join(tmpdir(), "orch-supervision-cli-"));
  try {
    const plans = join(root, ".config", "agent-orchestration", "plans");
    mkdirSync(plans, { recursive: true });
    writeFileSync(
      join(root, ".config", "agent-orchestration", "assets.yaml"),
      "preferences:\n  tick:\n    sources: local\n",
    );
    writeFileSync(join(plans, "sample.md"), PLAN);
    const row = {
      id: "worker-1",
      status: "idle",
      last_run_outcome: "completed",
      last_activity_at: "2026-11-20T20:55:00Z",
    };
    writeFileSync(join(plans, ".conversations.snapshot.json"), JSON.stringify({ threads: [row] }));
    const first = run(root, ["tick", "--now", "2026-11-20T21:00:00Z"]);
    assert.equal(first.status, 0, first.stderr);
    const lines = first.stdout.trimEnd().split("\n");
    assert.equal(lines.length, 1, first.stdout);
    const envelope = JSON.parse(lines[0] ?? "") as Record<string, unknown>;
    assert.deepEqual(
      [envelope.recipient, envelope.requiresResponse, envelope.requestsWork],
      ["owner-a", false, false],
    );
    const quiet = run(root, ["tick", "--now", "2026-11-20T21:05:00Z"]);
    assert.deepEqual([quiet.status, quiet.stdout, quiet.stderr], [0, "", ""]);
    const off = run(root, ["tick"], { AO_SUPERVISION: "0" });
    assert.deepEqual([off.status, off.stdout, off.stderr], [0, "", ""]);
    const usage = run(root, ["tick", "--bogus"]);
    assert.equal(usage.status, 2);
    assert.ok(usage.stderr.startsWith("usage: tick "), usage.stderr);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

void test("timer install is a dry run without --apply and rejects every unknown flag", () => {
  const root = mkdtempSync(join(tmpdir(), "orch-supervision-timer-cli-"));
  try {
    const config = join(root, "config");
    const env = { XDG_CONFIG_HOME: config, XDG_CACHE_HOME: join(root, "cache") };
    const flags = ["--scheduler", "systemd", "--allow-transient-path"];
    const dry = run(root, ["timer", "install", ...flags], env);
    assert.equal(dry.status, 0, dry.stderr);
    assert.ok(dry.stdout.includes("+OnUnitInactiveSec=5min"), dry.stdout);
    assert.ok(dry.stdout.includes(`${entry}" "tick"`), dry.stdout);
    const tail = dry.stderr.trimEnd().split("\n");
    assert.equal(
      tail[0]?.startsWith("note: tick.sources is llm, so each tick only says so;"),
      true,
    );
    assert.equal(tail[1], "changed: systemd timer");
    assert.equal(tail.at(-1), "action: rerun timer install with --apply to write and activate");
    assert.equal(existsSync(join(config, "systemd")), false);
    for (const bad of [
      ["--scheduler", "upstart"],
      ["--bogus"],
      ["--no-apply", "--apply"],
      ["--scheduler"],
      ["--apply", "--scheduler", "cron", "extra"],
    ]) {
      const usage = run(root, ["timer", "install", ...bad]);
      assert.equal(usage.status, 2, bad.join(" "));
      assert.ok(usage.stderr.startsWith("usage: timer install|uninstall"), usage.stderr);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function runAsync(
  root: string,
  args: string[],
): Promise<{ status: number | null; stdout: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [entry, ...args], {
      env: { PATH: process.env.PATH ?? "", HOME: root },
      cwd: root,
    });
    let stdout = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.on("close", (status) => resolve({ status, stdout }));
  });
}

void test("two concurrent ticks send one envelope; operational errors exit 0 with an error line", async () => {
  const root = mkdtempSync(join(tmpdir(), "orch-supervision-cli-"));
  try {
    const plans = join(root, ".config", "agent-orchestration", "plans");
    mkdirSync(plans, { recursive: true });
    writeFileSync(
      join(root, ".config", "agent-orchestration", "assets.yaml"),
      "preferences:\n  tick:\n    sources: local\n",
    );
    writeFileSync(join(plans, "sample.md"), PLAN);
    const row = {
      id: "worker-1",
      status: "idle",
      last_run_outcome: "completed",
      last_activity_at: "2026-11-20T20:55:00Z",
    };
    writeFileSync(join(plans, ".conversations.snapshot.json"), JSON.stringify({ threads: [row] }));
    const args = ["tick", "--now", "2026-11-20T21:00:00Z"];
    const both = await Promise.all([runAsync(root, args), runAsync(root, args)]);
    assert.deepEqual(
      both.map((one) => one.status),
      [0, 0],
    );
    const printed = both
      .map((one) => one.stdout)
      .join("")
      .trimEnd()
      .split("\n");
    assert.equal(printed.length, 1, JSON.stringify(both));
    const outbox = readFileSync(join(plans, ".supervision.envelopes.jsonl"), "utf8");
    assert.equal(outbox.trimEnd().split("\n").length, 1);
    writeFileSync(join(plans, ".conversations.snapshot.json"), "{");
    const broken = run(root, ["tick"]);
    assert.equal(broken.status, 0);
    assert.equal(
      broken.stderr,
      "error: 1 problem(s); action: provide readable conversation snapshot JSON\n",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

void test("tick delegates to the fleet supervisor while it is on; supervise exit codes", () => {
  const { root, dirs } = fleetHome(["a", "b", "c", "file/plans"]);
  try {
    for (const dir of dirs.slice(0, 2)) mkdirSync(dir, { recursive: true });
    writeFileSync(join(root, "file"), "");
    writeFileSync(join(dirs[0] ?? "", "sample.md"), PLAN);
    writeFileSync(join(dirs[0] ?? "", ".conversations.snapshot.json"), SNAPSHOT);
    writeFileSync(join(dirs[1] ?? "", ".conversations.snapshot.json"), "{");
    const first = run(root, ["tick", "--now", NOW]);
    assert.equal(first.status, 0, "a dir's operational error exits 0");
    assert.equal(first.stdout.trimEnd().split("\n").length, 1, first.stdout);
    assert.ok(
      first.stderr.includes(
        `note: plans dir ${dirs[2]} does not exist; create it or remove it from preferences.fleet.supervisor_plans_dirs\n`,
      ),
    );
    assert.deepEqual(errorLines(first.stderr), [
      `error: ${dirs[1]}: provide readable conversation snapshot JSON`,
      `error: ${dirs[3]}: restore access to it and its supervisor files, or remove it from preferences.fleet.supervisor_plans_dirs (ENOTDIR)`,
    ]);
    assert.ok(existsSync(join(dirs[0] ?? "", ".supervision.index.json")));
    const quiet = run(root, [
      "supervise",
      "--rebuild-index",
      "--now",
      "2026-11-20T21:05:00Z",
      "--plans-dir",
      dirs[0] ?? "",
    ]);
    assert.deepEqual([quiet.status, quiet.stdout, quiet.stderr], [0, "", ""]);
    for (const verb of ["supervise", "tick"]) {
      const bogus = run(root, [verb], { AO_FLEET_SUPERVISOR: "bogus" });
      assert.deepEqual(
        [bogus.status, bogus.stdout, bogus.stderr],
        [1, "", "error: 1 problem(s); action: set AO_FLEET_SUPERVISOR to on or off\n"],
        verb,
      );
    }
    const off = run(root, ["supervise"], { AO_FLEET_SUPERVISOR: "off" });
    assert.deepEqual(
      [off.status, off.stderr],
      [
        0,
        "note: fleet supervisor is off; use orch.py board --json --exceptions or per-plan tick\n",
      ],
    );
    for (const usage of [
      ["tick", "--rebuild-index"],
      ["supervise", "--plans-dir"],
    ]) {
      const wrong = run(root, usage);
      assert.equal(wrong.status, 2, usage.join(" "));
      assert.ok(wrong.stderr.startsWith("usage: tick "), wrong.stderr);
      assert.ok(wrong.stderr.includes("supervise"), wrong.stderr);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

void test("timer uninstall names a timer another scheduler still holds and exits 1", () => {
  // Installed with systemd, uninstalled where detection (or --scheduler) picks cron.
  const root = mkdtempSync(join(tmpdir(), "orch-supervision-timer-left-"));
  try {
    const config = join(root, "config");
    const units = join(config, "systemd", "user");
    mkdirSync(units, { recursive: true });
    writeFileSync(join(units, "ao-supervision.timer"), "# ao-supervision-timer: generated\n");
    const bin = join(root, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "crontab"), "#!/bin/sh\necho 'no crontab for test' >&2\nexit 1\n", {
      mode: 0o755,
    });
    const env = { XDG_CONFIG_HOME: config, PATH: `${bin}:${process.env.PATH ?? ""}` };
    const left = run(root, ["timer", "uninstall", "--scheduler", "cron"], env);
    assert.equal(left.status, 1, left.stderr);
    assert.ok(left.stderr.includes("unchanged: cron timer\n"), left.stderr);
    assert.ok(
      left.stderr.includes(
        "error: 1 problem(s); action: a systemd timer remains; rerun timer uninstall --scheduler systemd --apply\n",
      ),
      left.stderr,
    );
    assert.ok(existsSync(join(units, "ao-supervision.timer")), "a dry run removes nothing");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

void test("AO_SUPERVISION=0 stops tick and supervise; AO_FLEET_SUPERVISOR=off stops only supervise", () => {
  // The stop paths docs/agents/fleet-supervisor.md names, on the default plans dir.
  const { root, dirs } = fleetHome([join(".config", "agent-orchestration", "plans")]);
  try {
    const plans = dirs[0] ?? "";
    mkdirSync(plans, { recursive: true });
    writeFileSync(join(plans, "sample.md"), PLAN);
    writeFileSync(join(plans, ".conversations.snapshot.json"), SNAPSHOT);
    const stopped = { AO_SUPERVISION: "0" };
    for (const verb of ["tick", "supervise"]) {
      const off = run(root, [verb, "--now", NOW], stopped);
      assert.deepEqual([off.status, off.stdout, off.stderr], [0, "", ""], verb);
    }
    const supervise = run(root, ["supervise", "--now", NOW], { AO_FLEET_SUPERVISOR: "off" });
    assert.deepEqual(
      [supervise.status, supervise.stdout, supervise.stderr],
      [
        0,
        "",
        "note: fleet supervisor is off; use orch.py board --json --exceptions or per-plan tick\n",
      ],
    );
    const written = (): string[] => readdirSync(plans).sort();
    assert.deepEqual(written(), [".conversations.snapshot.json", "sample.md"], "nothing written");
    const tick = run(root, ["tick", "--now", NOW], { AO_FLEET_SUPERVISOR: "off" });
    assert.equal(tick.status, 0, tick.stderr);
    const printed = tick.stdout.trimEnd().split("\n");
    assert.equal(printed.length, 1, "the single-dir local tick still runs");
    assert.equal((JSON.parse(printed[0] ?? "") as { recipient: unknown }).recipient, "owner-a");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

void test("a FIFO as a dir's snapshot or claim state is that dir's error; it never blocks the run", () => {
  const { root, dirs } = fleetHome(["a", "b", "c"]);
  try {
    const [a = "", b = "", c = ""] = dirs;
    for (const dir of dirs) mkdirSync(dir);
    assert.equal(spawnSync("mkfifo", [join(a, ".conversations.snapshot.json")]).status, 0);
    writeFileSync(join(b, ".conversations.snapshot.json"), SNAPSHOT);
    assert.equal(spawnSync("mkfifo", [join(b, ".conversations.local.json")]).status, 0);
    writeFileSync(join(c, "sample.md"), PLAN);
    writeFileSync(join(c, ".conversations.snapshot.json"), SNAPSHOT);
    const ran = run(root, ["tick", "--now", NOW]);
    assert.equal(ran.status, 0, `exit ${ran.status} (null: killed after hanging) ${ran.stderr}`);
    assert.equal(ran.stdout.trimEnd().split("\n").length, 1, ran.stdout);
    assert.deepEqual(errorLines(ran.stderr), [
      `error: ${a}: provide readable conversation snapshot JSON`,
      `error: ${b}: restore access to valid plan and conversation tick state`,
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const ULIMIT = spawnSync("bash", ["-c", "ulimit -f 1"]).status === 0;

void test(
  "an outbox append the file size limit cuts short keeps the envelope pending and the cursor still",
  { skip: !ULIMIT && "ulimit -f is unavailable in bash here, so this case did not run" },
  () => {
    const { root, dirs } = fleetHome(["a"]);
    try {
      const [a = ""] = dirs;
      mkdirSync(a);
      writeFileSync(join(a, "sample.md"), PLAN);
      writeFileSync(join(a, ".conversations.snapshot.json"), SNAPSHOT);
      const outbox = join(a, ".supervision.envelopes.jsonl");
      const held = JSON.stringify({ pad: "x".repeat(989) }) + "\n";
      writeFileSync(outbox, held);
      // Under `ulimit -f 1` a file stops at 1024 bytes, so the envelope's append is cut short.
      const limited = run(root, ["tick", "--now", NOW], {}, "ulimit -f 1");
      assert.equal(limited.status, 0, limited.stderr);
      assert.equal(limited.stdout, "", "an envelope not delivered is not printed");
      assert.deepEqual(errorLines(limited.stderr), [
        `error: ${a}: restore write access to regular state files in ${a}`,
      ]);
      assert.equal(readFileSync(outbox, "utf8"), held, "no torn line is left behind");
      const state = JSON.parse(readFileSync(join(a, ".conversations.local.json"), "utf8")) as {
        pending: string[];
      };
      assert.equal(state.pending.length, 1, "the envelope is still to deliver");
      assert.equal(existsSync(join(a, ".supervision.cursor.json")), false, "the cursor is still");
      const retry = run(root, ["tick", "--now", NOW]);
      assert.equal(retry.status, 0, retry.stderr);
      assert.equal(readFileSync(outbox, "utf8").split("\n").length, 3, "delivered once on retry");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);
