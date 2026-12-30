import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { pythonRegex } from "../../parity/regex.ts";
import { holdLockDb } from "../shared/lock-db.ts";
import { runRetroUpstream } from "./entry.ts";
// `retro-check --dispatch` against `orch.py`: the same ledger, `--now` pinned, and the answer and
// every ledger row must agree; a deferred form may not create a lock or touch the ledger.

const SKILL = join(import.meta.dirname, "../../../../skills/agent-orchestration");
const ORACLE = join(SKILL, "scripts/orch.py");
const VERSION = pythonRegex(String.raw`version: *"([0-9.]+)"`).exec(
  readFileSync(join(SKILL, "SKILL.md"), "utf8"),
)?.[1];
const KEY = pythonRegex(String.raw`("idempotency_key": ?")[0-9a-f]{32}`, "g");
const NOW = "2026-12-20T12:00:00-05:00";

type Row = Record<string, unknown>;

const row = (event: string, ref: string, ts: string, more: Row = {}): Row => ({
  ts,
  event,
  repo: "demo",
  ref,
  ...more,
});

const held = (ref: string, more: Row = {}): Row =>
  row("dispatch", ref, "2026-12-20T11:00:00-05:00", {
    reservation_state: "reserved",
    expires_at: "2026-12-20T13:00:00-05:00",
    ...more,
  });

const counted = (ref: string, hour: string): Row =>
  row("dispatch", ref, `2026-12-20T${hour}:00:00+00:00`);

function makeBox(root: string): Box {
  const cfg = join(root, "cfg");
  const work = join(root, "work");
  const state = join(root, "state/agent-orchestration");
  for (const dir of [cfg, work, state]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(state, "host-id"), "0123456789abcdef0123456789abcdef\n", { mode: 0o600 });
  const assetsPath = join(cfg, "assets.yaml");
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: root,
    XDG_STATE_HOME: join(root, "state"),
    XDG_CONFIG_HOME: join(root, ".config"),
    AGENT_ORCHESTRATION_ASSETS: assetsPath,
    LANG: "C.UTF-8",
    PYTHONDONTWRITEBYTECODE: "1",
    _AO_HANDED_OFF: "1",
    ...(process.env.TZ === undefined ? {} : { TZ: process.env.TZ }),
  };
  return { cfg, work, assetsPath, env, ledger: join(cfg, "ledger.jsonl") };
}

function withBox(run: (box: Box) => void): void {
  const root = mkdtempSync(join(tmpdir(), "retro-dispatch-"));
  try {
    run(makeBox(root));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

type Box = {
  cfg: string;
  work: string;
  assetsPath: string;
  ledger: string;
  env: Record<string, string>;
};

const seed = (box: Box, rows: readonly Row[]): void =>
  writeFileSync(box.ledger, rows.map((each) => JSON.stringify(each) + "\n").join(""));

const text = (path: string): string => (existsSync(path) ? readFileSync(path, "utf8") : "");

const masked = (ledger: string): string => ledger.replaceAll(KEY, "$1<key>");

const port = (box: Box, argv: string[]) =>
  runRetroUpstream("retro-check", argv, {
    cwd: box.work,
    assetsPath: box.assetsPath,
    env: box.env,
    skillVersion: VERSION,
  });

/** Runs both engines over the same rows and returns what they agreed on. */
function same(box: Box, rows: readonly Row[], ...flags: string[]) {
  const argv = ["--repo", "demo", ...flags, "--now", NOW];
  seed(box, rows);
  const python = spawnSync("python3", [ORACLE, "retro-check", ...argv], {
    cwd: box.work,
    env: box.env,
    encoding: "utf8",
    timeout: 30_000,
  });
  const expected = masked(text(box.ledger));
  seed(box, rows);
  const ts = port(box, argv);
  assert.ok(ts.status === "handled", ts.status === "defer" ? ts.reason : "");
  assert.deepEqual(
    { exitCode: ts.exitCode, stdout: ts.stdout, stderr: ts.stderr },
    { exitCode: python.status, stdout: python.stdout, stderr: python.stderr },
  );
  assert.equal(masked(text(box.ledger)), expected);
  return { stdout: ts.stdout, written: expected.split("\n").length - 1 - rows.length };
}

const answers = (out: { stdout: string }, ...parts: string[]) => {
  for (const part of parts) assert.ok(out.stdout.includes(part), `${part} not in ${out.stdout}`);
};

const check = (out: { stdout: string; written: number }, written: number, ...parts: string[]) => {
  answers(out, ...parts);
  assert.equal(out.written, written);
};

void test("a reservation is taken, continued by its claim and held from another", () => {
  withBox((box) => {
    check(same(box, [], "--dispatch", "12"), 1, "dispatch 12 (reserved; 0/3");
    check(same(box, [], "--dispatch", "item-7", "--claim", "c-1"), 1, "dispatch item-7");
    const mine = [held("12", { claim: "c-1" })];
    check(same(box, mine, "--dispatch", "12", "--claim", "c-1"), 0, "continue 12: reservation");
    check(same(box, mine, "--dispatch", "12", "--claim", "c 2"), 0, "rerun ", "--claim 'c 2'");
  });
});

void test("an elapsed reservation is renewed and a confirmed one lasts a day", () => {
  withBox((box) => {
    const elapsed = [held("12", { expires_at: "2026-12-20T11:30:00-05:00" })];
    check(same(box, elapsed, "--dispatch", "12"), 1, "dispatch 12 (reserved");
    const confirmed = [held("12", { reservation_state: "confirmed", claim: "c-1" })];
    check(same(box, confirmed, "--dispatch", "12"), 0, "after 2026-12-21T11:00:00-05:00");
    const almost = held("12", { claim: "c-1", expires_at: "2026-12-20T12:00:00.000001-05:00" });
    check(same(box, [almost], "--dispatch", "12"), 0, "owns this cause");
    check(same(box, [counted("12", "10")], "--dispatch", "12"), 0, "already counted on");
  });
});

void test("a hold repeats only after its dedupe window", () => {
  withBox((box) => {
    const full = [counted("1", "08"), counted("2", "09"), counted("3", "10")];
    const repeated = row("dispatch-hold", "12", "2026-12-20T11:50:00-05:00", {
      severity: "P3",
      hold_dedupe_minutes: 60,
    });
    check(same(box, [...full, repeated], "--dispatch", "12"), 0, "hold 12 for the next");
  });
});

void test("the daily cap holds a new group, and a P0 filing is exempt", () => {
  withBox((box) => {
    const full = [counted("1", "08"), counted("2", "09"), counted("3", "10")];
    const out = same(box, full, "--dispatch", "12", "--claim", "c-1");
    check(out, 1, "hold 12 for the next batch", "after 2026-12-21T08:00:00+00:00");
    const filing = row("filing", "g-1", "2026-12-20T07:00:00+00:00", {
      issue: "12",
      severity: "P0",
    });
    check(same(box, [...full, filing], "--dispatch", "12"), 1, "(P0, exempt from");
  });
});

void test("held groups sort by severity before ref and cap the list at 10", () => {
  withBox((box) => {
    const full = [counted("1", "08"), counted("2", "09"), counted("3", "10")];
    const heldRows = [
      row("dispatch-hold", "z", "2026-12-20T11:50:00-05:00", { severity: "P2" }),
      ...Array.from({ length: 10 }, (_, i) =>
        row("dispatch-hold", `a-${String(i).padStart(2, "0")}`, "2026-12-20T11:51:00-05:00", {
          severity: i % 2 === 0 ? "P3" : "P2",
        }),
      ),
    ];
    const out = same(box, [...full, ...heldRows], "--dispatch", "12");
    check(
      out,
      1,
      "cap holds in priority order: a-01 (P2), a-03 (P2), a-05 (P2), a-07 (P2), a-09 (P2), z (P2), 12 (P3), a-00 (P3), a-02 (P3), a-04 (P3), … 2 more (rerun with --full)",
    );
  });
});

function assertRefused(result: ReturnType<typeof port>): void {
  assert.equal(result.status, "handled");
  assert.equal(result.exitCode, 1);
  assert.match(result.stdout, pythonRegex("^error: ", "m"));
  assert.match(result.stdout, pythonRegex("^action: ", "m"));
}

void test("unsupported forms and invalid states stop before any lock or write", () => {
  withBox((box) => {
    const dispatch = ["--repo", "demo", "--dispatch", "12", "--now", NOW];
    const rows = [counted("1", "08")];
    const refuses = (argv: string[], native = false): void => {
      const before = readdirSync(box.cfg).sort();
      const ledger = text(box.ledger);
      const got = port(box, argv);
      if (native) assertRefused(got);
      else assert.ok(got.status === "defer", JSON.stringify(got));
      assert.deepEqual(readdirSync(box.cfg).sort(), before);
      assert.equal(text(box.ledger), ledger);
    };
    seed(box, rows);
    for (const extra of [
      ["--issue-body", "b.md"],
      ["--owner-approved", "x"],
      ["--paths", "a"],
    ])
      refuses([...dispatch, ...extra]);
    seed(box, [...rows, held("8", { reservation_state: "odd" })]);
    refuses(dispatch, true);
    seed(box, rows);
    writeFileSync(box.ledger + ".order", "");
    refuses(dispatch);
    rmSync(box.ledger + ".order");
    writeFileSync(box.assetsPath, "preferences:\n  retro: {max_groups_per_day: 9}\n");
    refuses(dispatch);
    for (const ranking of ["priority: {thresholds: {P1: 5}}", "backlog: {half_life_days: 1}"]) {
      writeFileSync(box.assetsPath, `harnesses:\n  t3:\n    preferences:\n      ${ranking}\n`);
      refuses(dispatch);
    }
  });
});

void test("dispatch preserves legacy handling for an unresolved writer version or linked assets", () => {
  withBox((box) => {
    const argv = ["--repo", "demo", "--dispatch", "12", "--now", NOW];
    seed(box, []);
    const before = readdirSync(box.cfg).sort();
    assert.deepEqual(
      runRetroUpstream("retro-check", argv, {
        cwd: box.work,
        assetsPath: box.assetsPath,
        env: box.env,
      }),
      { status: "defer", reason: "skill version unknown" },
    );
    assert.deepEqual(readdirSync(box.cfg).sort(), before);

    const target = join(box.cfg, "custom.yaml");
    writeFileSync(target, "providers: []\n");
    symlinkSync(target, box.assetsPath);
    const linked = readdirSync(box.cfg).sort();
    assert.deepEqual(port(box, argv), {
      status: "defer",
      reason: "assets path is a link to a regular file",
    });
    assert.deepEqual(readdirSync(box.cfg).sort(), linked);
    assert.equal(text(box.ledger), "");
  });
});

// Python follows `link` before `..`, so it reads other assets than the normalized name does.
void test("an assets path that climbs out of a link defers before any write", () => {
  withBox((box) => {
    const other = join(box.work, "other/inside");
    mkdirSync(other, { recursive: true });
    symlinkSync(other, join(box.cfg, "link"));
    writeFileSync(box.assetsPath, "version: 1\n");
    const assetsPath = `${box.cfg}/link/../assets.yaml`;
    seed(box, [counted("1", "08")]);
    const before = readdirSync(box.cfg).sort();
    const argv = ["--repo", "demo", "--dispatch", "12", "--now", NOW];
    const env = { ...box.env, AGENT_ORCHESTRATION_ASSETS: assetsPath };
    assert.equal(port({ ...box, assetsPath, env }, argv).status, "defer");
    assert.deepEqual(readdirSync(box.cfg).sort(), before);
  });
});

const opened = (pid: number, path: string): boolean => {
  const dir = `/proc/${String(pid)}/fd`;
  return readdirSync(dir).some((fd) => {
    try {
      return readlinkSync(join(dir, fd)) === path;
    } catch {
      return false; // the descriptor closed between the listing and the read
    }
  });
};

/** Starts the port in a child, runs `meanwhile` once it waits for the retro lock, then lets it go. */
async function whileLocked(box: Box, argv: string[], meanwhile: () => void): Promise<string> {
  const lock = join(realpathSync(box.cfg), "ledger.jsonl.retro.lock.sqlite");
  const release = holdLockDb(lock).release;
  const call = { cwd: box.work, assetsPath: box.assetsPath, env: box.env, skillVersion: VERSION };
  const script = `const { runRetroUpstream } = await import(${JSON.stringify(join(import.meta.dirname, "entry.ts"))});
    console.log(JSON.stringify(runRetroUpstream("retro-check", ${JSON.stringify(argv)}, ${JSON.stringify(call)})));`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
    env: box.env,
    timeout: 30_000,
  });
  let out = "";
  child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()));
  const closed = new Promise((done) => child.on("close", done));
  try {
    while (!opened(child.pid ?? 0, lock)) {
      assert.equal(child.exitCode, null, out);
      await delay(10);
    }
    meanwhile();
  } finally {
    release();
  }
  await closed;
  return out;
}

void test(
  "a second group held while waiting for the lock reports held groups in priority order",
  { skip: process.platform !== "linux" },
  async () => {
    const root = mkdtempSync(join(tmpdir(), "retro-dispatch-wait-"));
    try {
      const box = makeBox(root);
      const full = [counted("1", "08"), counted("2", "09"), counted("3", "10")];
      const second = row("dispatch-hold", "13", "2026-12-20T11:59:00-05:00", { severity: "P3" });
      seed(box, full);
      const argv = ["--repo", "demo", "--dispatch", "12", "--now", NOW];
      const out = await whileLocked(box, argv, () => seed(box, [...full, second]));
      const parsed = JSON.parse(out) as { status: string; stdout: string };
      assert.equal(parsed.status, "handled", out);
      assert.ok(parsed.stdout.includes("cap holds in priority order: 12 (P3), 13 (P3)"), out);
      assert.equal(text(box.ledger).split("\n").length - 1, full.length + 2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

// Python compares the unrounded wall clock, so a reservation a fraction of a second past has ended.
void test("without --now a reservation expires within the current second", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-20T12:00:00.500Z") });
  withBox((box) => {
    const expiry = { claim: "c-1", expires_at: "2026-12-20T12:00:00.000001Z" };
    seed(box, [held("12", { ts: "2026-12-20T11:00:00+00:00", ...expiry })]);
    const got = port(box, ["--repo", "demo", "--dispatch", "12"]);
    assert.ok(got.status === "handled", got.status);
    assert.ok(got.stdout.includes("dispatch 12 (reserved"), got.stdout);
    assert.equal(text(box.ledger).split("\n").length - 1, 2);
  });
});

void test("signature conflict writes a dispatch-hold row matching Python", () => {
  withBox((box) => {
    const owned = [held("12", { signature: "gate:review:timeout", claim: "c-1" })];
    check(
      same(box, owned, "--dispatch", "13", "--signature", "gate:review:timeout", "--claim", "c-2"),
      1,
      "hold 13; 12 owns this cause;",
    );
  });
});

void test("invalid --signature exits 1 with Python's action message and writes nothing", () => {
  withBox((box) => {
    seed(box, []);
    const before = readdirSync(box.cfg).sort();
    const ts = port(box, [
      "--repo",
      "demo",
      "--dispatch",
      "13",
      "--signature",
      "foo",
      "--now",
      NOW,
    ]);
    assert.equal(ts.status, "handled");
    assert.equal(ts.exitCode, 1);
    assert.deepEqual(readdirSync(box.cfg).sort(), before);
    check(
      same(box, [], "--dispatch", "13", "--signature", "foo"),
      0,
      "action: correct --issue-body or --signature and rerun retro-check --dispatch (pass a valid kind:source:reason with --signature)",
    );
  });
});

void test("dispatch-hold dedupe compares signature and reservation_conflict", () => {
  withBox((box) => {
    const sig = "gate:review:timeout";
    const full = [counted("1", "08"), counted("2", "09"), counted("3", "10")];
    const owned = [held("12", { signature: sig, claim: "c-1" })];
    // (a) repeated same signature conflict -> no extra row written
    const priorConflict = row("dispatch-hold", "13", "2026-12-20T11:50:00-05:00", {
      signature: sig,
      reservation_conflict: true,
      severity: "P3",
      claim: "c-2",
      hold_dedupe_minutes: 60,
    });
    check(
      same(
        box,
        [...owned, priorConflict],
        "--dispatch",
        "13",
        "--signature",
        sig,
        "--claim",
        "c-2",
      ),
      0,
      "hold 13; 12 owns this cause;",
    );
    // (b) repeated same quota hold with --signature -> no extra row written
    const priorSigHold = row("dispatch-hold", "14", "2026-12-20T11:50:00-05:00", {
      signature: sig,
      severity: "P3",
      hold_dedupe_minutes: 60,
    });
    check(same(box, [...full, priorSigHold], "--dispatch", "14", "--signature", sig), 0, "hold 14");
    // (c) hold without signature followed by hold with --signature -> writes the row with signature
    const priorPlainHold = row("dispatch-hold", "15", "2026-12-20T11:50:00-05:00", {
      severity: "P3",
      hold_dedupe_minutes: 60,
    });
    check(
      same(box, [...full, priorPlainHold], "--dispatch", "15", "--signature", sig),
      1,
      "hold 15",
    );
  });
});

void test("dispatch joins on cleaned labels and preserves the original retry argument", () => {
  withBox((box) => {
    check(
      same(box, [held("12")], "--dispatch", "/tmp/private/12", "--release"),
      1,
      "released dispatch reservation for 12",
    );
    check(same(box, [], "--dispatch", "fix/item"), 1, "dispatch fix-item");
    check(same(box, [], "--dispatch", "/tmp/private/12"), 1, "dispatch 12");
    check(
      same(box, [held("fix-item", { claim: "other" })], "--dispatch", "fix item"),
      0,
      "hold fix-item",
      "--dispatch 'fix item'",
    );
  });
});

void test("written dispatch identities match Python for cleaned local and forge labels", () =>
  withBox((box) => {
    for (const label of [
      "org/repo#12",
      "demo.git#abc",
      "pr-7",
      "PR_007",
      "#bad",
      "https://github.com/org/repo/issues/7",
      "a#b#4",
      "a".repeat(80),
    ]) {
      check(same(box, [], "--dispatch", label), 1, "action: dispatch ");
    }
    check(
      same(box, [held("org-repo#12")], "--dispatch", "org/repo#12", "--release"),
      1,
      "released dispatch reservation for org-repo#12",
    );
  }));

void test("a cleaned dispatch and its release preserve the same unverified identity", () =>
  withBox((box) => {
    const argv = ["--repo", "demo", "--dispatch", "org/repo#12", "--now", NOW];
    for (const args of [argv, [...argv, "--release"]]) {
      const result = port(box, args);
      assert.equal(result.status, "handled");
      assert.equal(result.exitCode, 0);
    }
    const rows = text(box.ledger)
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Row);
    assert.deepEqual(
      rows.map((entry) => entry.reservation_state),
      ["reserved", "released"],
    );
    for (const entry of rows) {
      assert.equal(entry.ref, "org-repo#12");
      assert.deepEqual(entry.ref_identity, {
        version: 1,
        kind: "unverified",
        item_kind: "unknown",
        item_id: "12",
        claim: "org-repo",
      });
    }
  }));
