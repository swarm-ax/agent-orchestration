// `select --now`, `--ledger` and `--paths` against orch.py: the same answer and the same rows,
// their `ts` included, from one host. The native call runs first, on an unchanged ledger.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import test from "node:test";

import {
  fixture,
  jsonLine,
  pythonSelect,
  type Box,
} from "../../tooling/parity/select-journal-fixture.ts";
import { runSelect } from "./entry.ts";

const NOW = "2026-06-01T12:00:00Z";
const OFFERS = ["--available", "claude:claude-opus-5-5,codex:gpt-6-2-sol"];
const LEVEL = ["--complexity", "standard", "--risk", "low"];
const WORK = [...OFFERS, ...LEVEL];
const REVIEW = [...WORK, "--role", "reviewer", "--implementer", "claude-opus-5-5"];
const RECEIPT = ["--ref", "item-7", "--run-id", "run-1"];
const IMPLEMENTER = [...WORK, "--role", "implementer", ...RECEIPT];
const REVIEWER = [...REVIEW, ...RECEIPT];

type Setup = {
  claude?: string[];
  codex?: string[];
  preferences?: string[];
  ledger?: string;
  policy?: string;
};

const pool = (id: string, lines: readonly string[] = ["status: ok"]) =>
  [`  - id: ${id}`, ...lines.map((line) => "    " + line)].join("\n");

function lay(box: Box, setup: Setup): void {
  const preferences = setup.preferences ?? [];
  const text = [
    "version: 1",
    "providers:",
    pool("claude", setup.claude),
    pool("codex", setup.codex),
  ];
  if (preferences.length > 0) text.push("preferences:", ...preferences.map((line) => "  " + line));
  writeFileSync(box.env.assetsPath, text.join("\n") + "\n");
  if (setup.policy !== undefined)
    writeFileSync(
      join(box.work, "AGENTS.md"),
      `## Orchestration\n\n- Repo-name: orchard\n${setup.policy}\n`,
    );
}

/** The rows a call appended to `file`, which goes back to its first text. */
function appended(file: string, start: string): Record<string, unknown>[] {
  const text = readFileSync(file, "utf8");
  assert.ok(text.startsWith(start), text);
  writeFileSync(file, start);
  return text
    .slice(start.length)
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => {
      const { idempotency_key, ...row } = JSON.parse(line) as Record<string, unknown>;
      assert.equal(typeof idempotency_key, "string", line);
      return row;
    });
}

type Expected = { says?: string; ts?: string; rows?: number; exit?: number; file?: string };

/** One call on both engines; `file` is the ledger it must write, relative to the checkout. */
function same(name: string, setup: Setup, args: string[], expected: Expected): void {
  void test("native: " + name, () => {
    fixture((box) => {
      lay(box, setup);
      const file = expected.file === undefined ? box.ledger : join(box.work, expected.file);
      writeFileSync(file, setup.ledger ?? "");
      const [start, beside] = [file, box.ledger].map((path) => readFileSync(path, "utf8"));
      const native = runSelect(args, box.env);
      assert.ok(native.kind === "handled", JSON.stringify(native));
      const mine = appended(file, start ?? "");
      const python = pythonSelect(box, args);
      const theirs = appended(file, start ?? "");
      assert.equal(native.stdout, python.stdout);
      assert.equal(native.stderr, python.stderr);
      assert.equal(native.exitCode, python.status);
      assert.deepEqual(mine, theirs);
      assert.equal(readFileSync(box.ledger, "utf8"), beside, "the default ledger changed");
      assert.equal(native.exitCode, expected.exit ?? 0);
      assert.ok((native.stdout + native.stderr).includes(expected.says ?? ""), native.stdout);
      assert.equal(mine.length, expected.rows ?? 0);
      if (expected.ts !== undefined) assert.equal(mine[0]?.["ts"], expected.ts);
    });
  });
}

function defers(name: string, setup: Setup, args: string[], reason: string): void {
  void test("defers: " + name, () => {
    fixture((box) => {
      lay(box, setup);
      const start = readFileSync(box.ledger, "utf8");
      assert.deepEqual(runSelect(args, box.env), { kind: "defer", reason });
      assert.equal(readFileSync(box.ledger, "utf8"), start);
    });
  });
}

const exhausted = (...more: string[]): Setup => ({
  codex: ["status: exhausted", "exhausted_until: 2026-06-01T12:00:00Z", ...more],
});
const windows = (low: string): Setup => ({
  codex: [
    "status: exhausted",
    "windows:",
    "  - {window: 5h, status: exhausted, used_percent: 100, resets_at: 2026-06-01T12:00:00Z, observed_at: 2026-06-01T11:00:00Z}",
    `  - {window: 7d, status: low, used_percent: 90, resets_at: ${low}, observed_at: 2026-06-01T11:00:00Z}`,
  ],
});
const CLAUDE = "dispatch claude/";
const REVIEW_CODEX = "dispatch reviewer codex/";
const REVIEW_CLAUDE = "dispatch reviewer claude/";

// The lock ends at 12:00Z: each offset below names an instant on one side of it.
for (const [now, ts, before] of [
  ["2026-06-01T11:59:59Z", "2026-06-01T11:59:59+00:00", true],
  ["2026-06-01T12:00:01Z", "2026-06-01T12:00:01+00:00", false],
  ["2026-06-01T13:59:59+02:00", "2026-06-01T13:59:59+02:00", true],
  ["2026-06-01T06:30:01-05:30", "2026-06-01T06:30:01-05:30", false],
] as const) {
  const says = before ? REVIEW_CLAUDE : REVIEW_CODEX;
  same("lock at " + now, exhausted(), [...REVIEWER, "--now", now], { says, ts, rows: 1 });
  same("untracked lock at " + now, exhausted(), [...WORK, "--now=" + now], {
    says: before ? CLAUDE : "previous exhaustion expired",
  });
}
same(
  "implementer with an active lock",
  exhausted(),
  [...IMPLEMENTER, "--now", "2026-06-01T11:00:00Z"],
  {
    says: CLAUDE,
    rows: 1,
  },
);
same(
  "expired to low",
  windows("2026-06-05T00:00:00Z"),
  [...IMPLEMENTER, "--now", "2026-06-01T12:30:00Z"],
  {
    says: "treating provider as low",
    rows: 1,
  },
);
same(
  "expired to ok",
  windows("2026-06-01T12:10:00Z"),
  [...IMPLEMENTER, "--now", "2026-06-01T12:30:00Z"],
  {
    says: "treating provider as ok",
    rows: 1,
  },
);

// The granted model is unrated: an open grant reaches that note, an ended one stops before it.
const FABLE = ["--available", "claude:claude-fable-5-2,codex:gpt-6-2-sol", ...LEVEL, ...RECEIPT];
for (const [name, when] of [
  ["dated grant", ""],
  ["dated grant on this call", ", when: {risk: [low]}"],
] as const) {
  const entry = `  - {target: claude-fable-5-2, until: "2026-06-01T14:00:00+02:00"${when}}`;
  const grant = { preferences: ["approved_emergency:", entry] };
  for (const [now, says] of [
    ["2026-06-01T11:59:59Z", "note: unrated"],
    ["2026-06-01T07:00:00-05:00", "note: emergency, skipped"],
  ] as const)
    same(`${name} at ${now}`, grant, [...FABLE, "--now", now], { says, rows: 1 });
}
// Python caches the history it reads beside the ledger, so this case cannot live in select-notes.
const reworked = ["claude", "codex"].flatMap((provider) =>
  [1, 2, 3, 4, 5].flatMap((at) => {
    const base = { ts: "2026-06-01T11:00:00Z", repo: "demo", ref: `${provider}-${at}` };
    const rung = { provider, model: "gpt-6-2-sol", effort: "low", complexity: "standard" };
    return [
      { ...base, event: "select", ...rung },
      { ...base, event: "complete", outcome: "rework" },
    ];
  }),
);
const history = reworked.map(jsonLine).join("");
same("history inside the window", { ledger: history }, [...WORK, "--now", NOW], {
  says: "note: calibration coverage",
});
same("a floor row takes --now", {}, [...REVIEW, "--ref", "item-7", "--now", NOW], {
  ts: "2026-06-01T12:00:00+00:00",
  rows: 1,
});
same("the last --now wins", {}, [...REVIEWER, "--now", "2026-01-01T00:00:00Z", `--now=${NOW}`], {
  ts: "2026-06-01T12:00:00+00:00",
  rows: 1,
});
same(
  "the orchestrator ladder",
  {},
  [...OFFERS, "--role", "orchestrator", "--coordination", "1", "--now", NOW],
  { says: "launch the orchestrator on " },
);

for (const [name, tail] of [
  ["at the end", ["--now"]],
  ["before a flag", ["--now", "--role", "zzz"]],
  ["before --now=", ["--now", "--now=" + NOW]],
] as const)
  same("--now without a value " + name, {}, [...IMPLEMENTER, ...tail], {
    says: "argument --now: expected one argument",
    exit: 2,
  });
same("a bad choice before --now without a value", {}, ["--role", "zzz", "--now"], {
  says: "argument --role: invalid choice",
  exit: 2,
});
same("--ledger without a value", {}, [...IMPLEMENTER, "--ledger"], {
  says: "argument --ledger: expected one argument",
  exit: 2,
});
same("--paths without a value", {}, [...IMPLEMENTER, "--paths", "--now", NOW], {
  says: "argument --paths: expected at least one argument",
  exit: 2,
});
// Python reads the first as local time and ignores the others: none is guessed here.
for (const bad of [
  "2026-06-01T12:00:00",
  "2026-06-01",
  "2026-06-01T12:00:00+25:00",
  "2026-06-31T12:00:00Z",
  "soon",
])
  defers("--now " + bad, {}, [...IMPLEMENTER, "--now", bad], "--now needs argparse");
same("another flag's value is not --now", {}, [...WORK, "--ref", "--now", NOW], {
  exit: 2,
  says: "argument --ref: expected one argument",
});

const paths = ["src/a.ts", "tests/test_b.py"];
for (const [name, given] of [
  ["one list", ["--paths", ...paths]],
  ["repeated", ["--paths", "src/a.ts", "--paths", "tests/test_b.py"]],
  ["attached", ["--paths=src/a.ts", "--paths=tests/test_b.py"]],
] as const)
  for (const [role, call] of [
    ["implementer", IMPLEMENTER],
    ["reviewer", REVIEWER],
  ] as const)
    same(`${role} --paths, ${name}`, {}, [...given, ...call, "--now", NOW, "--repo=orchard"], {
      rows: 1,
    });
same("untracked --paths", {}, [...REVIEW, "--paths", ...paths], { says: REVIEW_CODEX });
const skip: Setup = { policy: "- Review-skip: codex:src/**" };
defers(
  "untracked --paths under Review-skip",
  skip,
  [...REVIEW, "--paths", ...paths],
  "override target needs Python",
);
defers(
  "--paths under Review-skip",
  skip,
  [...REVIEWER, "--paths", ...paths],
  "override target needs Python",
);
const pathParityCases: readonly (readonly [string, readonly string[]])[] = [
  ["dot-leading workflow", [".github/workflows/native-engine.yml"]],
  ["dot-leading skill", [".agents/skills/x/SKILL.md"]],
  ["dot-leading file", [".gitignore"]],
  ["dot-test ts", [".test.ts"]],
  ["dot-test bare", [".test"]],
  ["trailing slash", ["engine/src/"]],
  ["trailing dot segment", ["foo/bar/."]],
  ["single char", ["a"]],
  ["single dot", ["."]],
  ["internal double dot py", ["a..py"]],
  ["dot-leading name py", [".a.py"]],
  ["parent segment", ["foo/../bar"]],
  ["absolute path", ["/abs/a.ts"]],
  ["double slash", ["//double/a.ts"]],
  ["triple slash", ["///triple/a.ts"]],
  ["brackets", ["src/app/[id]/page.tsx"]],
  ["parens", ["src/(group)/a.ts"]],
  ["at scope", ["packages/@scope/a.ts"]],
  ["plus sign", ["src/a+b.ts"]],
  ["space", ["src/my file.ts"]],
  ["equals sign", ["src/a=b.ts"]],
  ["comma", ["src/a,b.ts"]],
  ["colon", ["src/a:b.ts"]],
  ["backslash", ["src\\a.ts"]],
  ["glob star", ["src/*"]],
  ["glob double star", ["src/**"]],
  ["glob ext", ["*.py"]],
  ["glob question", ["a?b.ts"]],
  ["tab", ["src/a.ts\tb.ts"]],
  ["newline", ["src/a.ts\nb.ts"]],
  ["url value", ["https://example.com/a"]],
  ["utf8", ["café.ts"]],
  ["tests dir", ["foo/tests/bar.ts"]],
];
for (const [label, given] of pathParityCases)
  same(`--paths ${label}`, {}, [...REVIEWER, "--now", NOW, "--repo=orchard", "--paths", ...given], {
    rows: 1,
  });
same("--paths missing at end", {}, [...REVIEWER, "--paths"], {
  exit: 2,
  says: "argument --paths: expected at least one argument",
});
same(
  "--paths stops at --now",
  {},
  [...REVIEWER, "--repo=orchard", "--paths", "src/a.ts", "--now", NOW],
  { rows: 1 },
);
same(
  "--paths stops at --bogus",
  {},
  [...REVIEWER, "--now", NOW, "--paths", "src/a.ts", "--bogus"],
  {
    exit: 2,
    says: "unrecognized arguments: --bogus",
  },
);
for (const [label, given] of [
  ["attached empty", ["--paths="]],
  ["empty arg", ["--paths", ""]],
  ["whitespace arg", ["--paths", "   "]],
  ["second empty arg", ["--paths", "src/a.ts", ""]],
  ["second whitespace arg", ["--paths", "src/a.ts", "   "]],
  ["attached leading dash", ["--paths=-foo"]],
  ["before --catalog", ["--paths", "--catalog"]],
  ["before --plans-dir", ["--paths", "--plans-dir"]],
  ["before unknown flag", ["--paths", "--unknown-flag"]],
  ["missing with url", ["--paths", "https://example.com/a", "--paths"]],
  ["trailing dot after name", ["--paths", "a.b."]],
  ["dot-leading trailing dot", ["--paths", ".a."]],
  ["trailing dot test", ["--paths", "archivo.test."]],
  ["double dot", ["--paths", ".."]],
  ["leading double dot py", ["--paths", "..py"]],
  ["leading triple dot py", ["--paths", "...py"]],
  ["leading double dot test", ["--paths", "..test"]],
  ["dir leading double dot py", ["--paths", "src/..py"]],
  ["dir leading triple dot py", ["--paths", "src/...py"]],
  ["dir leading double dot test", ["--paths", "src/..test"]],
  ["star then -1", ["--paths", "*", "-1"]],
  ["star then -", ["--paths", "*", "-"]],
  ["star then -space here", ["--paths", "*", "-space here"]],
  ["path then -1 before --now", ["--paths", "src/a.ts", "-1", "--now", NOW]],
] as const)
  defers(`--paths ${label}`, {}, [...REVIEWER, ...given], "flag value needs argparse");
same("a value after --paths=", {}, [...REVIEWER, "--paths=src/a.ts", "src/b.ts"], {
  exit: 2,
  says: "unrecognized arguments: src/b.ts",
});

const cooled = jsonLine({
  event: "select-receipt",
  ts: "2026-06-01T11:00:00+00:00",
  repo: "orchard",
  ref: "item-1",
  run_id: "older",
  role: "reviewer",
});
for (const given of [["--ledger", "other.jsonl"], ["--ledger=./other.jsonl"]])
  same(
    "reads and writes " + given.join(" "),
    { ledger: cooled },
    [...REVIEWER, ...given, "--now", NOW],
    {
      file: "other.jsonl",
      rows: 1,
      ts: "2026-06-01T12:00:00+00:00",
    },
  );
same(
  "history from --ledger alone",
  { ledger: history },
  [...WORK, "--ledger", "other.jsonl", "--now", NOW],
  {
    says: "note: calibration coverage",
    file: "other.jsonl",
  },
);
same("untracked --ledger", {}, [...REVIEW, "--ledger", "other.jsonl"], { file: "other.jsonl" });
for (const path of ["~/other.jsonl", "../work/other.jsonl", "sub/"])
  defers("--ledger " + path, {}, [...REVIEWER, "--ledger", path], "flag value needs argparse");
defers("a blank --ledger", {}, [...REVIEWER, "--ledger="], "an empty path needs Python");

void test("without --now the receipt keeps the wall clock", () => {
  fixture((box) => {
    const from = Math.floor(Date.now() / 1000) * 1000;
    const native = runSelect(REVIEWER, box.env);
    assert.equal(native.kind, "handled", JSON.stringify(native));
    const at = Date.parse(String(appended(box.ledger, "")[0]?.["ts"]));
    assert.ok(at >= from && at <= Date.now());
  });
});

// What AO_ALLOW_PYTHON=0 passes to the router, with interpreters that would leave a mark.
void test("without Python --now is answered, and a naive one is refused unwritten", () => {
  fixture((box) => {
    const bin = join(box.root, "bin");
    const called = join(box.root, "called");
    mkdirSync(bin);
    for (const name of ["python3", "python"]) {
      writeFileSync(join(bin, name), `#!/bin/sh\ntouch "${called}"\nexit 99\n`);
      chmodSync(join(bin, name), 0o755);
    }
    const env = { ...box.env.env, AO_ALLOW_PYTHON: "0", PATH: `${bin}:${process.env.PATH}` };
    const wire = new URL("../slice-router/wire-node.ts", import.meta.url).href;
    const run = (now: string) => {
      const argv = JSON.stringify(["select", ...REVIEWER, "--now", now]);
      const code = `const { runNodePorted } = await import(${JSON.stringify(wire)});
process.exitCode = await runNodePorted(${argv}, { allowPython: false, defaultEngine: "ts" });`;
      return spawnSync(process.execPath, ["--input-type=module", "-e", code], {
        cwd: box.work,
        env,
        encoding: "utf8",
      });
    };
    const refused = run("2026-06-01T12:00:00");
    assert.deepEqual([refused.status, refused.stdout], [1, ""], refused.stderr);
    assert.ok(refused.stderr.includes("--now needs argparse"), refused.stderr);
    assert.deepEqual(appended(box.ledger, ""), []);
    const done = run(NOW);
    assert.equal(done.status, 0, done.stdout + done.stderr);
    assert.ok(done.stdout.includes(REVIEW_CODEX), done.stdout);
    assert.equal(appended(box.ledger, "")[0]?.["ts"], "2026-06-01T12:00:00+00:00");
    assert.equal(existsSync(called), false, "Python ran");
  });
});
