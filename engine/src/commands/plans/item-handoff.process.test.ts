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
  handoff("plan missing", "", { files: {} }),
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
  handoff(
    "--full shows every check and dependency blocker",
    plan(
      [
        ...Array.from({ length: 11 }, (_, i) => row(`k${i}`, `K${i}`)),
        row("z", "Z", "pending", "no", Array.from({ length: 11 }, (_, i) => `k${i}`).join(", ")),
      ],
      ["Checks:", ...many],
    ),
    {
      args: ["handoff", "p.md", "--full"],
      env: { AO_ALLOW_PYTHON: "0" },
    },
  ),
  ...(
    [
      ["paused plan", '{"plan":"wait","item a":"item wait"}'],
      ["paused item", '{"item a":"wait","item z":"other wait"}'],
      ["paused ref", '{"ref #1":"wait"}'],
    ] as const
  ).map(([name, pauses]) =>
    handoff(name, plan(rows, [...fields, `<!-- orch:paused ${pauses} -->`]), {
      env: { AO_ALLOW_PYTHON: "0" },
    }),
  ),
  ...["a", "b", "First", "missing", "Unmatched title", "Duplicate"].map((selector) =>
    handoff(
      `--only ${selector}`,
      plan(
        [
          row("a", "First"),
          row("b", "Second", "pending", "no", "a"),
          row("dup1", "Duplicate"),
          row("dup2", "Duplicate"),
        ],
        fields,
      ),
      {
        args: ["handoff", "p.md", "--only", selector],
        env: { AO_ALLOW_PYTHON: "0" },
      },
    ),
  ),
  handoff(
    "--only on a paused reference",
    plan(rows, [...fields, '<!-- orch:paused {"ref #1":"wait"} -->']),
    {
      args: ["handoff", "p.md", "--only", "a"],
      env: { AO_ALLOW_PYTHON: "0" },
    },
  ),
  handoff("--only ignores reservations for another item", plan(rows, fields), {
    args: ["handoff", "p.md", "--only", "a"],
    env: { AO_ALLOW_PYTHON: "0" },
    files: {
      "p.md": plan(rows, fields),
      "p.md.dispatch.json": `{"launch-${"1".repeat(32)}": {"item": "b", "step": "review", "state": "pending"}}`,
    },
  }),
  handoff("accented plan", plan([row("a", "caf\u00e9")], ["Phase: se\u00f1al \u2014 fin"])),
];

await runCases(cases);

const IDEMPOTENCY_VALUE = pythonRegex(String.raw`^[a-f0-9]{32}\Z`);
const ISO_TS = pythonRegex(
  String.raw`^([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2}):([0-9]{2})([+-])([0-9]{2}):([0-9]{2})\Z`,
);

type RunWindow = { startMs: number; endMs: number };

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
  if (!(
    year >= 1000 &&
    offsetHour >= 0 &&
    offsetHour <= 23 &&
    offsetMinute >= 0 &&
    offsetMinute <= 59
  ))
    return false;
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

function normalizeStamp(value: unknown, minMs: number, maxMs: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const m = ISO_TS.exec(value);
  if (m === null) return undefined;
  const [y, mo, d, h, mi, s, sign, oh, om] = m.slice(1);
  if (sign === undefined || oh === undefined || om === undefined) return undefined;
  const epochMs = Date.parse(value);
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
    ) ||
    !(epochMs >= minMs && epochMs <= maxMs)
  )
    return undefined;
  return `<ts>${sign}${oh}:${om}`;
}

function normalizeLedgerLine(line: string, minMs: number, maxMs: number, stamps: string[]): string {
  if (line === "") return line;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return line;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return line;
  const record = parsed as Record<string, unknown>;
  if (JSON.stringify(record) !== line) return line;
  const next: Record<string, unknown> = { ...record };
  if (typeof record.idempotency_key === "string" && IDEMPOTENCY_VALUE.test(record.idempotency_key))
    next.idempotency_key = "random";
  const ts = normalizeStamp(record.ts, minMs, maxMs);
  if (ts !== undefined && typeof record.ts === "string") {
    stamps.push(record.ts);
    next.ts = ts;
  }
  return JSON.stringify(next);
}

function normalizeLedger(ledger: string, window: RunWindow): { text: string; stamps: string[] } {
  const minMs = Math.floor(window.startMs / 1000) * 1000;
  const maxMs = Math.floor(window.endMs / 1000) * 1000;
  const stamps: string[] = [];
  const lines = ledger.split("\n").map((line) => normalizeLedgerLine(line, minMs, maxMs, stamps));
  return { text: lines.join("\n"), stamps };
}

function snapLedgerTree(
  dir: string,
  window: RunWindow,
): { files: Record<string, string>; stamps: string[] } {
  const files = tree(dir);
  const ledger = files["home/ledger.jsonl"];
  if (ledger === undefined) return { files, stamps: [] };
  const sep = ledger.indexOf(" ");
  if (sep < 0) return { files, stamps: [] };
  const normalized = normalizeLedger(ledger.slice(sep + 1), window);
  files["home/ledger.jsonl"] = `${ledger.slice(0, sep + 1)}${normalized.text}`;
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

void test("handoff --only on an open request records a gate hold", () => {
  const c: Case = handoff("selected open request", plan(rows, fields), {
    args: ["handoff", "p.md", "--only", "zz"],
    env: { ...hostEnv(), AO_ALLOW_PYTHON: "0" },
    files: {
      "p.md": plan(rows, fields),
      "p.md.dispatch.json": `{"launch-${"0".repeat(32)}": {"item": "zz", "step": "review", "state": "x"}}`,
    },
  });
  const box = build(c);
  try {
    resetBox(box, c);
    const pyStart = Date.now();
    const py = oracleRun(c, box);
    const pyEnd = Date.now();
    const pySnap = snapLedgerTree(box.dir, { startMs: pyStart, endMs: pyEnd });
    assert.equal(pySnap.stamps.length, 1);
    const expected = {
      status: "handled" as const,
      exitCode: py.status,
      stdout: py.stdout,
      stderr: py.stderr,
      files: pySnap.files,
    };
    resetBox(box, c);
    const tsStart = Date.now();
    const ts = guardDefer(["item", ...c.args], () => runPlansItem(c.args, envOf(box, c)));
    const tsEnd = Date.now();
    assert.equal(ts.status, "handled");
    const tsSnap = snapLedgerTree(box.dir, { startMs: tsStart, endMs: tsEnd });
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
  const t1 = Date.parse("2026-12-28T06:18:41.999Z");
  const t2 = Date.parse("2026-12-28T06:18:42.001Z");
  const box = build(c);
  t.mock.timers.enable({ apis: ["Date"], now: t1 });
  try {
    resetBox(box, c);
    const firstStart = Date.now();
    const first = guardDefer(["item", ...c.args], () => runPlansItem(c.args, envOf(box, c)));
    const firstEnd = Date.now();
    assert.equal(first.status, "handled");
    const firstSnap = snapLedgerTree(box.dir, { startMs: firstStart, endMs: firstEnd });
    resetBox(box, c);
    t.mock.timers.setTime(t2);
    const secondStart = Date.now();
    const second = guardDefer(["item", ...c.args], () => runPlansItem(c.args, envOf(box, c)));
    const secondEnd = Date.now();
    assert.equal(second.status, "handled");
    const secondSnap = snapLedgerTree(box.dir, { startMs: secondStart, endMs: secondEnd });

    assert.equal(firstSnap.stamps.length, 1);
    assert.equal(secondSnap.stamps.length, 1);
    const [firstStamp = ""] = firstSnap.stamps;
    const [secondStamp = ""] = secondSnap.stamps;
    assert.notEqual(secondStamp, firstStamp);
    assert.equal(Date.parse(secondStamp) - Date.parse(firstStamp), 1000);
    assert.deepEqual({ ...second, files: secondSnap.files }, { ...first, files: firstSnap.files });

    const window: RunWindow = { startMs: t1, endMs: t2 };
    resetBox(box, c);
    t.mock.timers.setTime(t2 + 86_400_000);
    const skewed = guardDefer(["item", ...c.args], () => runPlansItem(c.args, envOf(box, c)));
    assert.equal(skewed.status, "handled");
    const skewedSnap = snapLedgerTree(box.dir, window);
    assert.equal(skewedSnap.stamps.length, 0);
    assert.notDeepEqual(skewedSnap.files, firstSnap.files);

    for (const bad of [
      '{"ts":"2026-02-30T06:18:42+00:00"}',
      '{"ts":"2026-12-28T06:18:42+25:00"}',
      '{"ts":"2026-12-28T06:18:42Z"}',
      '{"ts":"2026-12-28T06:18:42.123+00:00"}',
      '{"ts":"2026-12-29T06:18:42+00:00"}',
      '{"ts":"2026-12-28T06:18:40+00:00"}',
      '{"ts":"2026-12-28T06:18:43+00:00"}',
      '{"ts":"2026-12-28T01:18:41-\u0660\u0665:\u0660\u0660"}',
      '{"ts":"2026-12-28T06:18:42+00:00"',
      '{"other\\"ts":"2026-12-28T06:18:42+00:00"}',
      '{"other":"other\\"ts\\":\\"2026-12-28T06:18:42+00:00\\""}',
      '{"nested":{"ts":"2026-12-28T06:18:42+00:00"}}',
    ]) {
      const res = normalizeLedger(bad, window);
      assert.deepEqual(res, { text: bad, stamps: [] });
    }
    assert.notEqual(
      normalizeLedger('{"ts":"2026-12-28T06:18:42+00:00"}', window).text,
      normalizeLedger('{"ts":"2026-12-28T01:18:42-05:00"}', window).text,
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
