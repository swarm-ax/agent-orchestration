// `retro-check --file` and the `--assets`/`--ledger` forms against `orch.py`: the same rows,
// `--now` pinned, and the answer and every ledger row must agree.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../../tooling/process-timeout.fixture.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { runRetroUpstream } from "./entry.ts";
import { runFiling } from "./filing.ts";

const SKILL = join(import.meta.dirname, "../../../../skills/agent-orchestration");
const ORACLE = join(SKILL, "scripts/orch.py");
const VERSION = pythonRegex(String.raw`version: *"([0-9.]+)"`).exec(
  readFileSync(join(SKILL, "SKILL.md"), "utf8"),
)?.[1];
const KEY = pythonRegex(String.raw`("idempotency_key": ?")[0-9a-f]{32}`, "g");
const NOW = "2026-12-20T12:00:00-05:00";

type Row = Record<string, unknown>;
type Box = { work: string; assets: string; ledger: string; env: Record<string, string> };

function withBox(run: (box: Box) => void): void {
  const root = mkdtempSync(join(tmpdir(), "retro-filing-"));
  try {
    const cfg = join(root, "cfg");
    const work = join(root, "work");
    const state = join(root, "state/agent-orchestration");
    for (const dir of [cfg, work, state]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(state, "host-id"), "0123456789abcdef0123456789abcdef\n", { mode: 0o600 });
    const env = {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: root,
      XDG_STATE_HOME: join(root, "state"),
      XDG_CONFIG_HOME: join(root, ".config"),
      LANG: "C.UTF-8",
      PYTHONDONTWRITEBYTECODE: "1",
      _AO_HANDED_OFF: "1",
      ...(process.env.TZ === undefined ? {} : { TZ: process.env.TZ }),
    };
    run({ work, assets: join(cfg, "assets.yaml"), ledger: join(cfg, "ledger.jsonl"), env });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const friction = (severity = "P2", more: Row = {}): Row => ({
  ts: "2026-12-20T08:00:00-05:00",
  event: "friction",
  repo: "demo",
  severity,
  ...more,
});
const start = (claim = "c1", ts = "2026-12-20T11:00:00-05:00"): Row => ({
  ts,
  event: "retro",
  repo: "demo",
  phase: "start",
  claim,
});
const filing = (more: Row = {}): Row => ({
  ts: "2026-12-20T11:30:00-05:00",
  event: "filing",
  repo: "demo",
  ref: "g1",
  rows: [1],
  claim: "c1",
  severity: "P2",
  ...more,
});

const serialized = (rows: readonly Row[]): string =>
  rows.map((each) => JSON.stringify(each) + "\n").join("");
const read = (path: string): string => readFileSync(path, "utf8").replaceAll(KEY, "$1<key>");

const where = (box: Box) => ({
  cwd: box.work,
  assetsPath: join(box.work, "unused.yaml"),
  env: box.env,
  skillVersion: VERSION,
});
const port = (box: Box, argv: string[]) => runRetroUpstream("retro-check", argv, where(box));

/** Runs both engines over the same rows; returns the agreed answer and the rows added. */
function same(box: Box, rows: readonly Row[], ...flags: string[]) {
  return replay(box, rows, ["--assets", box.assets, "--ledger", box.ledger, "--now", NOW], flags);
}

function replay(box: Box, rows: readonly Row[], places: string[], flags: string[]) {
  const argv = ["--repo", "demo", ...flags, ...places];
  writeFileSync(box.ledger, serialized(rows));
  const python = spawnSync("python3", [ORACLE, "retro-check", ...argv], {
    cwd: box.work,
    env: box.env,
    encoding: "utf8",
    timeout: PROCESS_HANG_TIMEOUT_MS,
  });
  const expected = read(box.ledger);
  writeFileSync(box.ledger, serialized(rows));
  const ts = port(box, argv);
  assert.ok(ts.status === "handled", ts.status === "defer" ? ts.reason : "");
  assert.deepEqual(
    { exitCode: ts.exitCode, stdout: ts.stdout, stderr: ts.stderr },
    { exitCode: python.status, stdout: python.stdout, stderr: python.stderr },
  );
  assert.equal(read(box.ledger), expected);
  return { stdout: ts.stdout, written: expected.split("\n").length - 1 - rows.length };
}

const check = (out: { stdout: string; written: number }, written: number, part: string) => {
  assert.ok(out.stdout.includes(part), `${part} not in ${out.stdout}`);
  assert.equal(out.written, written);
};

const G = ["--file", "g1", "--claim", "c1"];

void test("a group is reserved from this claim's friction rows only", () => {
  withBox((box) => {
    const seeded = [friction(), friction("P1"), start(), friction()];
    check(same(box, seeded, ...G, "--rows", "2,1,2", "--severity", "P3"), 1, "file g1, then");
    check(same(box, seeded, ...G, "--rows", "1,2"), 0, "--severity P1 --assets ");
    check(same(box, seeded, ...G, "--rows", "4", "--severity", "P3"), 0, "claim's cutoff");
    check(same(box, seeded, ...G), 0, "pass --rows");
    check(same(box, seeded, ...G, "--rows", "1;2"), 0, "pass --rows");
    check(same(box, seeded, "--file", "g1", "--claim", "zz", "--rows", "1"), 0, "fresh retro");
    check(same(box, seeded, "--file", "g1", "--rows", "1"), 0, "fresh retro");
    const old = [friction(), start("c1", "2026-12-20T05:00:00-05:00")];
    check(same(box, old, ...G, "--rows", "1"), 0, "fresh retro");
  });
});

void test("rows that another filing or an issue holds are not claimable", () => {
  withBox((box) => {
    const seeded = [friction(), start(), filing({ ref: "g0" })];
    check(same(box, seeded, ...G, "--rows", "1", "--severity", "P2"), 0, "choose unclaimed");
    const linked = [friction(), start(), filing({ ref: "g0", issue: "o-r#1" })];
    check(same(box, linked, ...G, "--rows", "1", "--severity", "P2"), 0, "choose unclaimed");
    const closed = [...G, "--rows", "1", "--severity", "P2", "--closed-issue", "o/r#1"];
    check(same(box, linked, ...closed), 1, "file g1");
    const released = [friction(), start(), filing({ ref: "g0", released: true })];
    check(same(box, released, ...G, "--rows", "1", "--severity", "P2"), 1, "file g1");
    const named = [friction("P2", { issue: "o/r#2" }), start()];
    check(same(box, named, ...G, "--rows", "1", "--severity", "P2"), 0, "choose unclaimed");
  });
});

void test("a finished retro keeps only the rows it deferred", () => {
  withBox((box) => {
    const done = {
      ts: "2026-12-20T09:00:00-05:00",
      event: "retro",
      repo: "demo",
      claim: "c0",
      deferred: [2],
    };
    const seeded = [friction(), friction(), start("c0"), done, start()];
    seeded.splice(2, 1, start("c0", "2026-12-20T08:30:00-05:00"));
    check(same(box, seeded, ...G, "--rows", "1", "--severity", "P3"), 0, "claim's cutoff");
    check(same(box, seeded, ...G, "--rows", "2", "--severity", "P3"), 1, "file g1");
  });
});

void test("a reservation is released once, linked once and never moved", () => {
  withBox((box) => {
    const held = [friction(), start(), filing({ host_id: "h", idempotency_key: "k" })];
    check(same(box, held, ...G, "--release"), 1, "released reservation");
    check(same(box, [...held, filing({ released: true })], ...G, "--release"), 0, "released");
    check(same(box, held, ...G, "--issue", "o/r#1"), 1, "linked g1 to o-r#1");
    check(same(box, held, ...G), 0, "reconcile the reservation");
    check(same(box, held, ...G, "--rows", "2"), 0, "new --file group ID");
    check(same(box, held, "--file", "g1", "--claim", "c1", "--rows", "1"), 0, "reconcile");
    const linked = [friction(), start(), filing({ issue: "o-r#1" })];
    check(same(box, linked, ...G, "--release"), 0, "no filed issue");
    check(same(box, linked, ...G, "--issue", "o/r#2"), 0, "link its actual issue");
    check(same(box, linked, ...G, "--issue", "o/r#1"), 0, "linked g1");
    check(same(box, linked, ...G), 0, "already linked to o-r#1");
    check(same(box, [friction(), start()], ...G, "--issue", "o/r#1"), 0, "link its actual");
    check(same(box, held, ...G, "--issue", "o/r#1", "--severity", "P1"), 0, "reserving a new");
  });
});

void test("dispatch and its release read the named assets and ledger", () => {
  withBox((box) => {
    check(same(box, [], "--dispatch", "12", "--claim", "c1"), 1, "dispatch 12 (reserved");
    const held = {
      ts: "2026-12-20T11:00:00-05:00",
      event: "dispatch",
      repo: "demo",
      ref: "12",
      claim: "c1",
      reservation_state: "reserved",
      expires_at: "2026-12-20T13:00:00-05:00",
    };
    check(same(box, [held], "--dispatch", "12"), 0, "--assets ");
    check(same(box, [held], "--dispatch", "12", "--claim", "c1", "--release"), 1, "released");
  });
});

void test("a filing row this writer would spell differently defers untouched", () => {
  withBox((box) => {
    const spaced = serialized([friction(), start(), filing()]).replaceAll('","', '", "');
    writeFileSync(box.ledger, spaced);
    const places = ["--assets", box.assets, "--ledger", box.ledger, "--now", NOW];
    const out = runFiling(["--repo", "demo", ...G, "--release", ...places], where(box));
    assert.deepEqual(out, { status: "defer", reason: "filing row needs Python json" });
    assert.equal(readFileSync(box.ledger, "utf8"), spaced);
    const other = runFiling(
      ["--repo", "demo", ...G, "--ledger", box.ledger + ".other"],
      where(box),
    );
    assert.deepEqual(other, { status: "defer", reason: "ledger has another name" });
  });
});

await test("--assets alone names the ledger a --now row goes to", () => {
  withBox((box) => {
    const places = ["--assets", box.assets, "--now", NOW];
    const out = replay(box, [friction(), start()], places, [
      "--claim",
      "c1",
      "--file",
      "g1",
      "--rows",
      "1",
      "--severity",
      "P2",
    ]);
    assert.equal(out.written, 1, out.stdout);
  });
});

await test("a writer defers an assets path that ends in a slash", () => {
  withBox((box) => {
    const seeded = serialized([friction(), start()]);
    writeFileSync(box.ledger, seeded);
    writeFileSync(box.assets, "preferences: {}\n");
    for (const tail of ["/", "/."]) {
      const places = ["--assets", box.assets + tail, "--now", NOW];
      const out = runFiling(["--repo", "demo", ...G, "--rows", "1", ...places], where(box));
      assert.deepEqual(out, { status: "defer", reason: "path needs Python" });
    }
    assert.equal(readFileSync(box.ledger, "utf8"), seeded);
  });
});
