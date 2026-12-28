// `retro-check --dispatch` against `orch.py`: the same ledger, `--now` pinned, and the answer and
// every ledger row must agree; a deferred form may not create a lock or touch the ledger.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { pythonRegex } from "../../parity/regex.ts";
import { runRetroUpstream } from "./entry.ts";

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

function withBox(run: (box: Box) => void): void {
  const root = mkdtempSync(join(tmpdir(), "retro-dispatch-"));
  try {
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
    run({ cfg, work, assetsPath, env, ledger: join(cfg, "ledger.jsonl") });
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

void test("unsupported forms and states defer before any lock or write", () => {
  withBox((box) => {
    const dispatch = ["--repo", "demo", "--dispatch", "12", "--now", NOW];
    const rows = [counted("1", "08")];
    const refuses = (argv: string[]): void => {
      const before = readdirSync(box.cfg).sort();
      const ledger = text(box.ledger);
      const got = port(box, argv);
      assert.ok(got.status === "defer", argv.join(" "));
      assert.ok(got.reason.length > 0);
      assert.deepEqual(readdirSync(box.cfg).sort(), before);
      assert.equal(text(box.ledger), ledger);
    };
    seed(box, rows);
    // The entry keeps the upstream router's reason; the dry decision itself wrote nothing.
    for (const extra of [
      ["--issue-body", "b.md"],
      ["--owner-approved", "x"],
      ["--paths", "a"],
    ])
      refuses([...dispatch, ...extra]);
    refuses(["--repo", "demo", "--dispatch", "org/repo#12"]);
    seed(box, [...rows, held("8", { reservation_state: "odd" })]);
    refuses(dispatch);
    seed(box, rows);
    writeFileSync(box.ledger + ".order", "");
    refuses(dispatch);
    rmSync(box.ledger + ".order");
    writeFileSync(box.assetsPath, "preferences:\n  retro: {max_groups_per_day: 9}\n");
    refuses(dispatch);
  });
});
