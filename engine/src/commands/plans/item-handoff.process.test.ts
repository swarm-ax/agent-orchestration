import assert from "node:assert/strict";
import { readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { guardDefer } from "../../../tooling/parity/write-guard.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { runPlansItem } from "./entry.ts";
import {
  build,
  type Case,
  envOf,
  oracleRun,
  plan,
  row,
  runCases,
  tree,
} from "./item-harness.process.test.ts";

// Differential parity for `item handoff` (see item-harness.process.test.ts).
const SHA = "0123456789abcdef0123456789abcdef01234567";
const SHA64 = `${SHA}0123456789abcdef0123456789abcdef`.slice(0, 64);
const handoff = (name: string, files: string, extra: Partial<Case> = {}): Case => ({
  name: `handoff ${name}`,
  args: ["handoff", "p.md"],
  files: { "p.md": files },
  ...extra,
});
const rows = [
  row("a", "First"),
  row("b", "Second", "pending", "no", "a"),
  row("c", "Running", "in progress"),
  row("d", "Stuck", "blocked"),
  row("e", "Asks", "pending", "yes: pick one"),
  row("f", "Asks too", "pending", "yes"),
  row("g", "Done", "done"),
  row("h", "Weird", "weird"),
];
const spanish = [
  row("a", "First"),
  row("c", "Running", "en curso"),
  row("d", "Stuck", "bloqueado"),
  row("g", "Done", "hecho"),
];
const fields = [
  "Phase: build",
  `Verified head: ${SHA}`,
  "Checks: unit; lint",
  "Blockers: waiting on CI",
  "Approvals: plan approved",
  "Owner decisions: pick a model",
  "Artifacts: docs/x.md",
  "Skills: review",
  "Owner thread: t-1",
];
const many = Array.from({ length: 12 }, (_, i) => `- check ${i}`);

const cases: Case[] = [
  handoff("full plan", plan(rows, fields)),
  handoff("host: custom words classify the rows", plan(spanish, fields), {
    home: {
      "assets.yaml":
        "preferences:\n  board:\n    state_prefixes:\n      in-progress: [en curso]\n      blocked: [bloqueado]\n      done: [hecho]\n",
    },
  }),
  handoff("only ready rows", plan([row("a", "First")])),
  handoff("only active rows", plan([row("c", "Running", "in progress")])),
  handoff("only blocked rows", plan([row("d", "Stuck", "blocked")])),
  handoff("only an owner question", plan([row("e", "Asks", "pending", "yes: pick one")])),
  handoff("empty table", plan([])),
  handoff("only checks", plan([], ["Checks: unit"])),
  handoff("only a blocker field", plan([], ["Blockers: CI is red"])),
  handoff("no head", plan(rows, ["Phase: build"])),
  handoff("short head", plan(rows, ["Verified head: abc123"])),
  handoff("64 hex head", plan(rows, [`Verified head: ${SHA64}`])),
  handoff("backticked head", plan(rows, [`Last verified commit: \`${SHA}\``])),
  handoff("latest valid head wins", plan(rows, [`Verified head: ${SHA}`, "Verified head: nope"])),
  handoff(
    "latest of two valid heads wins",
    plan(rows, [`Verified head: ${SHA}`, `Verified head: ${SHA.replaceAll("0", "9")}`]),
  ),
  handoff(
    "forty-character token is redacted",
    plan(rows, [`Phase: ${"A".repeat(40)} and ${"B".repeat(39)}`]),
  ),
  handoff("bold field names", plan(rows, ["**Phase**: build", "- **Checks**: unit"])),
  handoff(
    "heading sections with bullets",
    plan(rows, ["### Checks", "- unit", "- lint", "", "### Skills", "  - review"]),
  ),
  handoff(
    "alias field names",
    plan(rows, ["Remaining checks: a", "Approved checkpoints: b", "Phase skills: c"]),
  ),
  handoff(
    "nested bullets are skipped",
    plan(rows, ["Checks:", "  - one", "    - deeper", "  - two"]),
  ),
  handoff("more than ten values", plan(rows, ["Checks:", ...many])),
  handoff(
    "many blocked rows",
    plan(Array.from({ length: 12 }, (_, i) => row(`b${i}`, `B${i}`, "blocked"))),
  ),
  handoff(
    "blocker reasons are capped",
    plan([row("a", "A", "pending", "no", "x1, x2, x3, x4, x5, x6, x7, x8, x9, x10, x11, x12")]),
  ),
  handoff(
    "secret-looking lines",
    plan(
      [row("a", "token abc")],
      [
        "Phase: password: hunter2",
        "Checks: run --password hunter2",
        "Skills: Bearer abc.def",
        "Artifacts: https://u:p@host/x",
      ],
    ),
  ),
  handoff(
    "PEM block in Current state",
    plan(rows, [
      "Phase: ok",
      "-----BEGIN RSA PRIVATE KEY-----",
      "MIIB",
      "-----END RSA PRIVATE KEY-----",
      "Checks: unit",
    ]),
  ),
  handoff(
    "unterminated PEM block",
    plan(rows, ["Phase: ok", "-----BEGIN PRIVATE KEY-----", "Checks: unit"]),
  ),
  handoff("long value is cut", plan(rows, [`Phase: ${"word ".repeat(60)}end`])),
  handoff("non-printable characters", plan(rows, ["Phase: a\tb\u0001c\u007fd"])),
  handoff(
    "cycle and duplicates",
    plan([
      row("a", "A", "pending", "no", "b"),
      row("b", "B", "pending", "no", "a"),
      row("b", "B2"),
    ]),
  ),
  handoff("closed plan", plan([row("a", "A")], ["<!-- orch:closed 2026-01-01T00:00:00+00:00 -->"])),
  handoff("no Items table", "# Plan\n\n## Current state\nPhase: x\n"),
  handoff("no Current state", "# Plan\n"),
  handoff("plan inside the home folder", "", {
    files: {},
    home: { "p.md": plan(rows, fields) },
    cwd: "home",
  }),
  handoff(
    "blocker list cut at ten keeps its ellipsis",
    plan([
      ...Array.from({ length: 11 }, (_, i) => row(`k${i}`, `K${i}`)),
      row("z", "Z", "pending", "no", Array.from({ length: 11 }, (_, i) => `k${i}`).join(", ")),
    ]),
  ),
  handoff("no home folder defers", plan(rows, fields), { noHome: true, defers: true }),
  handoff("plan missing", "", { files: {}, defers: true }),
  handoff("empty receipts", plan(rows, fields), {
    files: { "p.md": plan(rows, fields), "p.md.dispatch.json": "{}" },
  }),
  handoff("receipts with non-ASCII state and target words", plan(rows, fields), {
    files: {
      "p.md": plan(rows, fields),
      "p.md.dispatch.json": `{"launch-${"1".repeat(32)}": {"item": "a", "step": "implement", "state": "en revisi\u00f3n \u2192 se\u00f1al", "thread": "t-1", "harness": "t3", "run": "r-1"}, "complete-${"2".repeat(32)}": {"item": "a", "step": "review", "state": "a\u00f1adido", "target": "se\u00f1alado \u2265 1", "thread": "t-1", "applied": true}}`,
    },
  }),
  handoff("--json defers", plan(rows, fields), {
    args: ["handoff", "p.md", "--json"],
    defers: true,
  }),
  handoff("--full defers", plan(rows, fields), {
    args: ["handoff", "p.md", "--full"],
    defers: true,
  }),
  handoff("accented plan", plan([row("a", "caf\u00e9")], ["Phase: se\u00f1al \u2014 fin"])),
];

await runCases(cases);

const LEDGER_IDEMPOTENCY = pythonRegex('"idempotency_key":"[a-f0-9]{32}"', "g");
const LEDGER_TS = pythonRegex(
  String.raw`"ts":"(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})([+-])(\d{2}):(\d{2})"`,
  "g",
);

function validIsoStamp(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  offsetHour: number,
  offsetMinute: number,
): boolean {
  if (year < 1000 || offsetHour > 23 || offsetMinute > 59) return false;
  const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() + 1 === month &&
    date.getUTCDate() === day &&
    date.getUTCHours() === hour &&
    date.getUTCMinutes() === minute &&
    date.getUTCSeconds() === second
  );
}

function normalizeLedger(ledger: string): { text: string; stamps: string[] } {
  const stamps: string[] = [];
  const text = ledger
    .replaceAll(LEDGER_IDEMPOTENCY, '"idempotency_key":"random"')
    .replaceAll(
      LEDGER_TS,
      (
        full,
        y: string,
        mo: string,
        d: string,
        h: string,
        mi: string,
        s: string,
        sign: string,
        oh: string,
        om: string,
      ) => {
        if (
          !validIsoStamp(
            Number(y),
            Number(mo),
            Number(d),
            Number(h),
            Number(mi),
            Number(s),
            Number(oh),
            Number(om),
          )
        )
          return full;
        stamps.push(`${y}-${mo}-${d}T${h}:${mi}:${s}${sign}${oh}:${om}`);
        return `"ts":"<ts>${sign}${oh}:${om}"`;
      },
    );
  return { text, stamps };
}

function snapLedgerTree(dir: string): { files: Record<string, string>; stamps: string[] } {
  const files = tree(dir);
  const ledger = files["home/ledger.jsonl"];
  if (ledger === undefined) return { files, stamps: [] };
  const normalized = normalizeLedger(ledger);
  files["home/ledger.jsonl"] = normalized.text;
  return { files, stamps: normalized.stamps };
}

function resetBox(box: ReturnType<typeof build>, c: Case): void {
  for (const dir of [box.work, box.home])
    for (const name of readdirSync(dir))
      if (name !== ".git") rmSync(join(dir, name), { recursive: true, force: true });
  for (const [name, data] of Object.entries(c.files ?? {}))
    writeFileSync(join(box.work, name), data);
}

const hostEnv = (): Record<string, string> => ({
  AO_HOST_ID: "fixture",
  ...(process.env.TZ === undefined ? {} : { TZ: process.env.TZ }),
});

void test("handoff an open request records a gate hold", () => {
  const c: Case = handoff("open request", plan(rows, fields), {
    env: hostEnv(),
    files: {
      "p.md": plan(rows, fields),
      "p.md.dispatch.json": `{"launch-${"0".repeat(32)}": {"item": "zz", "step": "review", "state": "x"}}`,
    },
  });
  const box = build(c);
  try {
    resetBox(box, c);
    const py = oracleRun(c, box);
    const pySnap = snapLedgerTree(box.dir);
    assert.equal(pySnap.stamps.length, 1);
    const expected = {
      status: "handled" as const,
      exitCode: py.status,
      stdout: py.stdout,
      stderr: py.stderr,
      files: pySnap.files,
    };
    resetBox(box, c);
    const ts = guardDefer(["item", ...c.args], () => runPlansItem(c.args, envOf(box, c)));
    assert.equal(ts.status, "handled");
    const tsSnap = snapLedgerTree(box.dir);
    assert.equal(tsSnap.stamps.length, 1);
    assert.deepEqual({ ...ts, files: tsSnap.files }, expected);
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

void test("handoff gate-hold snapshot stays parity-equal across an adjacent-second boundary", (t) => {
  const c: Case = handoff("open request boundary", plan(rows, fields), {
    env: hostEnv(),
    files: {
      "p.md": plan(rows, fields),
      "p.md.dispatch.json": `{"launch-${"0".repeat(32)}": {"item": "zz", "step": "review", "state": "x"}}`,
    },
  });
  const box = build(c);
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-28T06:18:41.999Z") });
  try {
    resetBox(box, c);
    const first = guardDefer(["item", ...c.args], () => runPlansItem(c.args, envOf(box, c)));
    assert.equal(first.status, "handled");
    const firstSnap = snapLedgerTree(box.dir);
    resetBox(box, c);
    t.mock.timers.setTime(Date.parse("2026-12-28T06:18:42.001Z"));
    const second = guardDefer(["item", ...c.args], () => runPlansItem(c.args, envOf(box, c)));
    assert.equal(second.status, "handled");
    const secondSnap = snapLedgerTree(box.dir);

    assert.equal(firstSnap.stamps.length, 1);
    assert.equal(secondSnap.stamps.length, 1);
    const [firstStamp = ""] = firstSnap.stamps;
    const [secondStamp = ""] = secondSnap.stamps;
    assert.notEqual(secondStamp, firstStamp);
    assert.equal(Date.parse(secondStamp) - Date.parse(firstStamp), 1000);
    assert.deepEqual({ ...second, files: secondSnap.files }, { ...first, files: firstSnap.files });

    for (const bad of [
      '{"ts":"2026-02-30T06:18:42+00:00"}',
      '{"ts":"2026-12-28T06:18:42+25:00"}',
      '{"ts":"2026-12-28T06:18:42Z"}',
      '{"ts":"2026-12-28T06:18:42.123+00:00"}',
    ]) {
      const res = normalizeLedger(bad);
      assert.deepEqual(res, { text: bad, stamps: [] });
    }
    assert.notEqual(
      normalizeLedger('{"ts":"2026-12-28T06:18:42+00:00"}').text,
      normalizeLedger('{"ts":"2026-12-28T01:18:42-05:00"}').text,
    );
  } finally {
    t.mock.timers.reset();
    rmSync(box.dir, { recursive: true, force: true });
  }
});

void test("handoff open request with 81-char step under non-UTF-8 locale defers without writing", () => {
  const c: Case = handoff("open request non-utf8 truncated step", plan(rows, fields), {
    env: { AO_HOST_ID: "fixture", PYTHONUTF8: "1", LC_ALL: "en_US.ISO-8859-1" },
    files: {
      "p.md": plan(rows, fields),
      "p.md.dispatch.json": `{"launch-${"0".repeat(32)}": {"item": "zz", "step": "${"a".repeat(81)}", "state": "x"}}`,
    },
  });
  const box = build(c);
  try {
    resetBox(box, c);
    const before = tree(box.dir);
    const ts = guardDefer(["item", ...c.args], () => runPlansItem(c.args, envOf(box, c)));
    assert.equal(ts.status, "defer");
    assert.deepEqual(tree(box.dir), before);
    const py = oracleRun(c, box);
    assert.equal(py.status, 0);
    assert.ok(py.stdout.includes(`dispatch: zz --dispatch ${"a".repeat(79)}\u2026\n`));
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});
