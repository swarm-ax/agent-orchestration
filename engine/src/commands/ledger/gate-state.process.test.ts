// Differential tests against `orch_gate_state.py` under `python3 -I`: labels, digests, `.gates.json`
// bytes and mode, ledger rows, warnings, stats and the friction report.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";

import { parseInstant } from "../../supervision/text.ts";
import {
  followupsCleared,
  gateStats,
  nodeStateFiles,
  pyJsonLoads,
  recordGate,
  reportGateFriction,
  type Gate,
  type GatePorts,
  type PyJson,
  type PyObject,
} from "../entry.ts";
import { gateDigest, gateFollowup, gateLabel, gateRepoLabel } from "./gate-rows.ts";

const scripts = join(import.meta.dirname, "../../../../skills/agent-orchestration/scripts");
const sandbox = mkdtempSync(join(tmpdir(), "gate-state-"));
after(() => rmSync(sandbox, { recursive: true, force: true }));
let cases = 0;
const folder = (): string => {
  const made = join(sandbox, `${cases++}`);
  mkdirSync(made);
  return made;
};

const reference = String.raw`
import base64, contextlib, io, json, os, sys
from argparse import Namespace
from datetime import datetime
sys.path.insert(0, sys.argv[1])
import orch_core as core
state = core._sibling_module("orch_gate_state")

def when(text):
    return datetime.fromisoformat(text) if text else None

def snapshot(index):
    if not os.path.exists(index):
        return None
    mode = oct(os.stat(index).st_mode & 0o777)
    try:
        with open(index, "rb") as fh:
            return [mode, base64.b64encode(fh.read()).decode()]
    except OSError:
        return [mode, "unreadable"]

def steps(folder, path, script):
    out = []
    ledger = os.path.join(folder, path)
    for step in script:
        rows, printed = [], io.StringIO()
        core._append_ledger = lambda _path, row, companion=None: rows.append([row, companion])
        core._action = lambda _text: None
        with contextlib.redirect_stdout(printed):
            if step["op"] == "cleared":
                state._gate_followups_cleared(core, Namespace(ledger=ledger), step["entries"], when(step["now"]),
                                              reason=step.get("reason", "resolved-followups-done"))
            else:
                gate = state._Gate(core, Namespace(ledger=ledger), step["gate"], step["label"],
                                   assets={}, repo=step["repo"], now=when(step["now"]))
                gate.inputs, gate.retry_after, gate.grants = step["inputs"], step["retry_after"], step["grants"]
                if step["op"] == "hold":
                    gate.hold(step["reason"], step.get("action"), followups=step["followups"])
                else:
                    gate.passed(manual=step.get("manual"))
        out.append([rows, printed.getvalue().splitlines(), snapshot(os.path.realpath(ledger) + ".gates.json")])
    return out

def stats(rows, since, repo, ref, routes, cfg):
    entries = list(enumerate(rows))
    found = state._gate_stats(core, "unused", since=when(since), repo=repo, ref=ref, retro_routes=routes, entries=entries)
    printed = io.StringIO()
    with contextlib.redirect_stdout(printed):
        state._gate_stats = lambda *a, **k: found
        flagged = state._report_gate_friction(core, "unused", repo, when(since), cfg, routes=routes, entries=entries)
    return [found, flagged, printed.getvalue().splitlines()]

OPS = {
    "labels": lambda values: [[state._gate_label(core, v), state._gate_repo_label(core, v or "")] for v in values],
    "digests": lambda values: [state._gate_digest(v) for v in values],
    "followups": lambda values: [state._gate_followup(v) for v in values],
    "steps": steps,
    "stats": stats,
}
op = json.load(sys.stdin)
real_stats = state._gate_stats
print(json.dumps(OPS[op[0]](*op[1:])))
`;

function python(...op: unknown[]): unknown {
  const result = spawnSync("python3", ["-I", "-c", reference, scripts], {
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", HOME: sandbox, AO_NO_DAEMON: "1" },
    input: JSON.stringify(op),
    maxBuffer: 64 * 1024 * 1024,
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout) as unknown;
}

const says = (text: string) => (error: unknown) => String(error).includes(text);
const py = (value: unknown): PyJson => pyJsonLoads(JSON.stringify(value));
const dict = (value: unknown): PyObject => py(value) as PyObject;

const secret = `ghp_${"a".repeat(20)}`;
const labels = [
  null,
  "",
  "   ",
  "12",
  "#12",
  "pr-7",
  "PR-7",
  "Pr-70",
  "#0",
  "owner/repo#5",
  "github.com/o/r#5",
  "github.com:443/o/r#5",
  "o/r#05",
  "o/r#abc",
  "Org/Repo#9",
  "a/b/c#3",
  "../b#1",
  "a/#1",
  `#${"1".repeat(159)}`,
  `#${"1".repeat(160)}`,
  `#${"1".repeat(39)}`,
  `#${"1".repeat(40)}`,
  secret,
  `o/${secret}#1`,
  "free text label",
  "  #3  ",
  "﻿#3",
  "#3\r\n",
  "#3\n4",
  "réf",
  "\ud800",
  "#١",
  "x".repeat(64),
  "x".repeat(65),
  "my-repo",
  "_x",
  "item-000000000000000000000000",
  "unreferenced",
];

void test("labels match the oracle", () => {
  const mine = labels.map((value) => [gateLabel(value), gateRepoLabel(value ?? "")]);
  assert.deepEqual(mine, python("labels", labels));
});

void test("digests of inputs and follow-ups match the oracle", () => {
  const values = [
    null,
    true,
    0,
    -5,
    9007199254740991,
    'é\u007f\n"\\',
    "\udc00",
    [],
    {},
    [1, [null, "a"]],
    { b: 1, a: { d: false, c: "x" }, "10": 2, __proto__x: 3 },
  ];
  assert.deepEqual(
    values.map((value) => gateDigest(py(value))),
    python("digests", values),
  );
  const followups = [
    {},
    { ref: "o/r#1", kind: "review", needs: "a", after: "2026-01-01", extra: 1 },
    { on_recovery: true, fail_on_low: false, ref: null },
  ];
  assert.deepEqual(
    followups.map((entry) => gateFollowup(dict(entry))),
    python("followups", followups),
  );
});

type Step = Record<string, unknown>;
const NOW = "2026-03-01T10:00:00+00:00";
const hold = (over: Step = {}): Step => ({
  op: "hold",
  gate: "land-check",
  label: "#12",
  repo: "demo",
  reason: "review-required",
  now: NOW,
  inputs: { head: "abc" },
  retry_after: null,
  grants: {},
  followups: [],
  ...over,
});
const pass = (over: Step = {}): Step => hold({ op: "pass", ...over });

function snapshot(index: string): unknown {
  if (!existsSync(index)) return null;
  const mode = `0o${(statSync(index).mode & 0o777).toString(8)}`;
  try {
    return [mode, readFileSync(index).toString("base64")];
  } catch {
    return [mode, "unreadable"];
  }
}

function ports(dir: string, ledger: string, rows: unknown[], printed: string[]): GatePorts {
  return {
    files: nodeStateFiles(dir),
    // Python opens the lock file with `a+b` before it locks it.
    locks: {
      lock: (path, work) => {
        closeSync(openSync(path, "a"));
        return work();
      },
      tryLock: (path, work) => {
        closeSync(openSync(path, "a"));
        return { value: work() };
      },
    },
    clock: { monotonic: () => 0, sleep: () => {} },
    ledger,
    append: (row, companion) => rows.push([row, companion ?? null]),
    print: (line) => printed.push(line),
  };
}

function gateOf(step: Step): Gate {
  const now = step["now"] as string;
  return {
    gate: step["gate"] as string,
    label: step["label"] as string,
    repo: () => step["repo"] as string,
    now: () => ({ stamp: now, micros: parseInstant(now)?.micros ?? 0 }),
    inputs: () => py(step["inputs"]),
    retryAfter: step["retry_after"] as string | null,
    grants: dict(step["grants"]),
  };
}

function local(dir: string, path: string, script: readonly Step[]): unknown[] {
  const ledger = join(dir, path);
  return script.map((step) => {
    const rows: unknown[] = [];
    const printed: string[] = [];
    const bound = ports(dir, ledger, rows, printed);
    if (step["op"] === "cleared")
      followupsCleared(
        bound,
        (step["entries"] as unknown[]).map(dict),
        step["now"] as string,
        step["reason"] as string | undefined,
      );
    else if (step["op"] === "hold") {
      const action = step["action"] as string | undefined;
      recordGate(bound, gateOf(step), {
        reason: step["reason"] as string,
        ...(action === undefined ? {} : { action }),
        followups: (step["followups"] as unknown[]).map(dict),
      });
    } else {
      const manual = step["manual"] as string | undefined;
      recordGate(bound, { ...gateOf(step), ...(manual === undefined ? {} : { manual }) }, null);
    }
    return [rows, printed, snapshot(`${nodeStateFiles(dir).realpath(ledger)}.gates.json`)];
  });
}

/** Runs one script on both sides, each in its own folder prepared alike. */
function same(
  script: readonly Step[],
  prepare: (dir: string) => void = () => {},
  path = "l",
): void {
  const [mine, theirs] = [folder(), folder()];
  prepare(mine);
  prepare(theirs);
  try {
    assert.deepEqual(local(mine, path, script), python("steps", theirs, path, script));
  } finally {
    for (const dir of [mine, theirs]) chmodSync(dir, 0o700);
  }
}

const followup = { ref: "#1", kind: "review" };
const other = { ref: "#2", kind: "review", needs: "x" };

void test("hold, dedup, resolution and removal match the oracle", () => {
  same([
    pass(),
    hold(),
    hold(),
    hold({ inputs: { head: "def" } }),
    hold({ reason: "checks-pending" }),
    hold({ gate: "review-round", reason: "redesign", label: "o/r#3" }),
    hold({
      gate: "land-check-merge",
      reason: "preflight",
      action: "hold landing; do it; rerun with x",
    }),
    hold({ gate: "other", reason: "redesign", label: "free words" }),
    pass(),
    pass({ inputs: { head: "zzz" } }),
    pass({ gate: "review-round", label: "o/r#3", inputs: null }),
    pass({ gate: "other", label: "free words", manual: "override" }),
    pass({ gate: "land-check-merge" }),
  ]);
});

void test("grants and deadlines pick the resolution", () => {
  for (const kind of ["exception", "association", "override"])
    same([hold({ grants: { [kind]: "a" } }), pass({ grants: { [kind]: "a" } })]);
  same([hold(), pass({ grants: { override: "b", exception: "c" } })]);
  const late = "2026-03-02T10:00:00+00:00";
  for (const retry of [late, "2026-03-02T10:00:00Z", "2026-03-02T09:00:00", "bad", "0000-01-01"])
    for (const now of [NOW, late]) same([hold({ retry_after: retry }), pass({ now })]);
});

void test("cleared follow-ups remove only the holds they emptied", () => {
  same([
    hold({ followups: [followup, followup, other] }),
    hold({ label: "#13", followups: [other] }),
    { op: "cleared", entries: [followup], now: NOW },
    { op: "cleared", entries: [{ ref: "#9" }], now: NOW },
    { op: "cleared", entries: [followup, other], now: NOW },
    { op: "cleared", entries: [], now: NOW },
  ]);
});

const good = {
  gate: "land-check",
  ref: "demo/#12",
  reason: "x",
  inputs: null,
  grants: {},
  followups: [],
};
const bodies: (string | Buffer)[] = [
  "",
  "{}",
  "[]",
  "null",
  "{",
  "﻿{}",
  Buffer.from([0xff, 0xfe]),
  "NaN",
  `${JSON.stringify({ "land-check:demo/#12": good })}\r\n`,
  JSON.stringify({ "land-check:demo/#12": good, bad: good, "x:y": 1 }),
  JSON.stringify({ "land-check:demo/#12": { ...good, followups: ["z"] } }),
  JSON.stringify({ "land-check:demo/#12": { ...good, ref: "demo/item-z" } }),
  JSON.stringify({ "land-check:demo/#12": { ...good, inputs: 1 } }),
  `{"land-check:demo/#12":${JSON.stringify(good)},"land-check:demo/#12":${JSON.stringify({ ...good, note: "é" })}}`,
  // No `inputs` key: valid, but Python's `previous["inputs"]` then raises.
  JSON.stringify({ "land-check:demo/#12": { ...good, inputs: undefined } }),
];

void test("a damaged index is handled as the oracle does", () => {
  for (const body of bodies)
    for (const step of [pass(), hold(), { op: "cleared", entries: [followup], now: NOW }])
      same([step], (dir) => writeFileSync(join(dir, "l.gates.json"), body, { mode: 0o644 }));
});

void test("unwritable, unreadable and odd index paths warn as the oracle does", () => {
  same([hold()], (dir) => mkdirSync(join(dir, "l.gates.json")));
  same([hold()], (dir) => writeFileSync(join(dir, "l.gates.json"), "{}", { mode: 0 }));
  same([hold()], (dir) => chmodSync(dir, 0o500));
  same([pass(), hold()], (dir) => symlinkSync("missing", join(dir, "l.gates.json")));
  same([hold(), pass()], (dir) => {
    mkdirSync(join(dir, "real"));
    symlinkSync("real/l", join(dir, "l"));
  });
  same([pass()], () => {}, "absent/l");
  same([hold()], () => {}, "made/deeper/l");
});

void test("a non-regular index and unmirrored values defer", () => {
  const dir = folder();
  assert.equal(spawnSync("mkfifo", [join(dir, "l.gates.json")]).status, 0);
  assert.throws(() => local(dir, "l", [hold()]), says("not a plain file"));
  assert.throws(() => gateDigest(py(1.5)), says("number"));
  assert.throws(() => gateFollowup(dict({ after: 2 })), says("number"));
  assert.throws(
    () => local(folder(), "l", [hold({ retry_after: "2026-W01-1" }), pass()]),
    says("week"),
  );
  const action = "hold landing; read ";
  same([hold({ gate: "land-check", reason: "preflight", action: action + "/etc/x" })]);
  const step = hold({ reason: "preflight", action: action + "é" });
  assert.throws(() => local(folder(), "l", [step]), says("_clean_note"));
});

const row = (ts: unknown, gate: unknown, ref: unknown, reason: unknown, component?: unknown) => ({
  event: "gate",
  ts,
  gate,
  ref,
  reason,
  ...(component === undefined ? {} : { component }),
});
const at = (hour: number) => `2026-03-01T${String(hour).padStart(2, "0")}:00:00+00:00`;
const history = [
  row(at(1), "g", "demo/#1", "x"),
  row(at(2), "g", "demo/#1", "y"),
  row(at(3), "g", "demo/#1", "resolved-changed"),
  row(at(3), "g", "demo/#1", "resolved-changed"),
  row(at(4), "g", "demo/#2", "x"),
  row(at(5), "g", "demo/#2", "resolved-unchanged"),
  row(at(6), "g", "demo/#3", "x"),
  row(at(5), "g", "demo/#3", "resolved-override"),
  row(at(7), "h", "other/#1", "x", "comp"),
  row(at(8), "h", "other/#1", "resolved-unclassified"),
  row(at(8), "h", "demo/#4", "x", 3),
  row("2026-03-01T09:00:00", "g", "demo/#5", "x"),
  row("2026-03-01T09:00:00Z", "g", "demo/#5", "x"),
  row(20_260_101, "g", "demo/#6", "x"),
  row(at(9), 1, "demo/#7", "x"),
  { event: "other", ts: at(9) },
];

void test("stats, --since boundaries and filters match the oracle", () => {
  const routes = { comp: "DEMO" };
  const config = { gate_manual_clear_ratio: 0.3, gate_min_resolved: 1 };
  for (const since of [null, at(1), at(2), at(4), at(8)])
    for (const [repo, ref, retro] of [
      [null, null, null],
      ["demo", null, null],
      ["demo", "#1", null],
      [null, "#2", {}],
      ["demo", null, routes],
    ] as const) {
      const stats = gateStats(history, {
        since: since === null ? null : (parseInstant(since)?.micros ?? 0),
        repo: repo ?? "",
        ref: ref ?? "",
        routes: new Map(Object.entries(retro ?? {})),
      });
      const printed: string[] = [];
      const flagged = reportGateFriction(stats, config, (line) => printed.push(line));
      assert.deepEqual(
        [Object.fromEntries(stats), flagged, printed],
        python("stats", history, since, repo, ref, retro, config),
      );
    }
});

const everything = { since: null, repo: "", ref: "", routes: new Map<string, string>() };

void test("percentages print as Python's g", () => {
  const config = { gate_manual_clear_ratio: 0.0000001, gate_min_resolved: 1 };
  for (const [manual, auto] of [
    [1, 2],
    [2, 1],
    [1, 6],
    [1, 0],
    [1, 2_000],
  ] as const) {
    const rows = Array.from({ length: manual + auto }, (_, index) => [
      row(at(1), "g", `demo/#${index + 1}`, "x"),
      row(
        at(2),
        "g",
        `demo/#${index + 1}`,
        index < manual ? "resolved-override" : "resolved-changed",
      ),
    ]).flat();
    const printed: string[] = [];
    const flagged = reportGateFriction(gateStats(rows, everything), config, (line) =>
      printed.push(line),
    );
    const theirs = python("stats", rows, null, null, null, null, config) as unknown[];
    assert.deepEqual([flagged, printed], theirs.slice(1));
  }
});

void test("offsets with fractional seconds defer where Python reads them", () => {
  const held = "2026-03-01T10:00:00+00:00:00.5";
  for (const ts of [
    held,
    "2026-03-01T10:00:00+00:00:01,5",
    "2026-03-01T10:00:00+00:00:01.1234567",
  ]) {
    const rows = [row(ts, "g", "demo/#1", "x")];
    const theirs = python("stats", rows, null, null, null, null, {
      gate_manual_clear_ratio: 0.3,
      gate_min_resolved: 1,
    }) as [Record<string, unknown>];
    assert.deepEqual(Object.keys(theirs[0]), ["g"], ts);
    assert.throws(() => gateStats(rows, everything), says("fractional offset"), ts);
  }
  const retry = [hold({ retry_after: held }), pass()];
  assert.throws(() => local(folder(), "l", retry), says("fractional offset"));
  // Whole seconds in an offset, and a fraction of the time itself, stay mirrored.
  for (const ts of ["2026-03-01T10:00:00+00:00:01", "2026-03-01T10:00:00.5+00:00"])
    same([hold({ retry_after: ts }), pass()]);
});

void test("an inherited object key is no friction reason", () => {
  for (const reason of ["constructor", "tostring", "valueof", "redesign", "dirty-range"])
    same([hold({ gate: "review-round", reason })]);
});

void test("an unknown clearing reason warns and keeps the index", () => {
  for (const reason of ["resolved-custom", "resolved-association", "resolved-followups-done"])
    same([
      hold({ followups: [followup] }),
      { op: "cleared", entries: [followup], now: NOW, reason },
    ]);
  same([{ op: "cleared", entries: [followup], now: NOW, reason: "resolved-custom" }]);
});
