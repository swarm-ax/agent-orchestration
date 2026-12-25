import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { parseLandCheck, parseReviewRound, parseScope } from "./namespace.ts";

// Differential parity against Python's build_parser(core).parse_args with no .py edits.
const root = new URL("../../../../", import.meta.url).pathname;
const scripts = `${root}skills/agent-orchestration/scripts`;
const box = mkdtempSync(join(tmpdir(), "ao-ns-"));
const home = join(box, "home");
const work = join(box, "work");
const sub = join(work, "sub");
const realDir = join(box, "real");
const targetDir = join(realDir, "nested");
const linkDir = join(work, "link");
const plainFile = join(work, "file.txt");
for (const dir of [home, join(home, "repo"), work, sub, targetDir]) {
  mkdirSync(dir, { recursive: true });
}
symlinkSync(targetDir, linkDir);
writeFileSync(plainFile, "x\n");
after(() => rmSync(box, { recursive: true, force: true }));

type PythonRow =
  | { status: "ok"; namespace: Record<string, unknown> }
  | { status: "exit"; exitCode: number; stdout: string; stderr: string }
  | { status: "error"; exc: string };

type DriverCase = { argv: readonly string[]; cwd: string; home: string | null };

const DRIVER = `
import contextlib, io, json, os, sys
sys.path.insert(0, sys.argv[1])
import orch, orch_cli

cases = json.load(sys.stdin)
orig_cwd = os.getcwd()
orig_home = os.environ.get("HOME")
out = []
for case in cases:
    os.chdir(case["cwd"])
    if case["home"] is None:
        os.environ.pop("HOME", None)
    else:
        os.environ["HOME"] = case["home"]
    stdout, stderr = io.StringIO(), io.StringIO()
    try:
        with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
            parser = orch_cli.build_parser(orch, prog="orch.py")
            ns = parser.parse_args(case["argv"])
        out.append({"status": "ok", "namespace": vars(ns)})
    except SystemExit as exc:
        out.append({
            "status": "exit",
            "exitCode": exc.code if isinstance(exc.code, int) else 1,
            "stdout": stdout.getvalue(),
            "stderr": stderr.getvalue(),
        })
    except BaseException as exc:
        out.append({"status": "error", "exc": type(exc).__name__})
os.chdir(orig_cwd)
if orig_home is None:
    os.environ.pop("HOME", None)
else:
    os.environ["HOME"] = orig_home
json.dump(out, sys.stdout)
`;

function runOracle(cases: readonly DriverCase[]): PythonRow[] {
  const res = spawnSync("python3", ["-c", DRIVER, scripts], {
    input: JSON.stringify(cases),
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1", NO_COLOR: "1" },
  });
  assert.equal(res.status, 0, res.stderr);
  return JSON.parse(res.stdout) as PythonRow[];
}

type ParserName = "scope" | "review-round" | "land-check";

function runEngine(name: ParserName, argv: readonly string[], env: { cwd: string; home?: string }) {
  const frozen = Object.freeze([...argv]);
  const snap = [...frozen];
  const fn =
    name === "scope" ? parseScope : name === "review-round" ? parseReviewRound : parseLandCheck;
  const result = fn(frozen, env);
  assert.deepEqual(frozen, snap, `mutated argv for ${name}`);
  return result;
}

function assertMatchesOracle(
  label: string,
  name: ParserName,
  argv: readonly string[],
  py: PythonRow,
  env: { cwd: string; home?: string },
): "ok" | "handled" | "defer" {
  const got = runEngine(name, argv, env);
  if (got.status === "defer") return "defer";
  if (got.status === "ok") {
    assert.equal(py.status, "ok", `${label}: engine ok but python ${JSON.stringify(py)}`);
    assert.deepEqual(got.namespace, py.namespace, `${label}: namespace mismatch`);
    return "ok";
  }
  assert.equal(py.status, "exit", `${label}: engine exit but python ${JSON.stringify(py)}`);
  assert.equal(got.exitCode, 2, `${label}: engine exitCode must be 2`);
  assert.equal(got.exitCode, py.exitCode, `${label}: exitCode mismatch`);
  assert.equal(got.stdout, "", `${label}: stdout must be empty`);
  assert.equal(got.stderr, py.stderr, `${label}: stderr mismatch`);
  return "handled";
}

function makeRng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(rng: () => number, items: readonly T[]): T {
  return items[Math.floor(rng() * items.length)] as T;
}

const SCOPE_REQUIRED = ["--base", "origin/main"];
const REVIEW_REQUIRED = ["--ref", "PR-42"];
const LAND_REQUIRED = ["--ref", "PR-42", "--risk", "medium"];

const SCOPE_ROWS: readonly (readonly string[])[] = [
  SCOPE_REQUIRED,
  ["--harness", "t3", "scope", "--base", "main"],
  ["--harness=codex", "scope", "--base", "main"],
  ["scope", "--base=origin/main", "--full"],
  [
    "scope",
    "--base",
    "main",
    "--assets",
    "a.yaml",
    "--now",
    "2026-01-01T00:00:00Z",
    "--catalog",
    "c.yaml",
  ],
  ["scope", "--base", "main", "--head", "abc123", "--max-files", "12", "--max-lines", "+200"],
  ["scope", "--base", "main", "--max-files", "0", "--max-lines", "0"],
  ["scope", "--base", "main", "--expect", "src/**"],
  ["scope", "--base", "main", "--expect", "src/**", "test/**", "--expect", "docs/**"],
  ["scope", "--base", "main", "--expect=src/**"],
  ["scope", "--base", "main", "--repo", "."],
  ["scope", "--base", "main", "--repo-dir", "."],
  ["scope", "--base", "main", "--repo", "./sub"],
  ["scope", "--base", "main", "--repo", "~"],
  ["scope", "--base", "main", "--repo", "~/repo"],
  ["scope", "--base", "main", "--repo", "link/.."],
  [
    "scope",
    "--base",
    "main",
    "--role",
    "implementer",
    "--task",
    "implementation",
    "--risk",
    "high",
  ],
  ["scope", "--base", "main", "--role", "reviewer", "--task", "confirmation", "--risk", "low"],
  ["scope", "--base", "main", "--role", "orchestrator", "--outcome", "ok", "--stop", "green"],
  [
    "scope",
    "--base",
    "main",
    "--ref",
    "PR-42",
    "--author",
    "p:m@high",
    "--author-role",
    "implementer",
  ],
  ["scope", "--base", "main", "--author-role", "orchestrator", "--ledger", "l.jsonl"],
  ["scope", "--base", "main", "--idempotency-key", "k-1"],
  ["scope", "--base", ""],
];

const REVIEW_ROWS: readonly (readonly string[])[] = [
  REVIEW_REQUIRED,
  ["--harness", "t3", "review-round", "--ref", "PR-42"],
  ["--harness=claude", "review-round", "--ref=PR-42", "--full"],
  ["review-round", "--ref", "PR-42", "--assets", "a.yaml", "--now", "t", "--catalog", "c.yaml"],
  ["review-round", "--ref", "PR-42", "--available", "p:m", "--selection", "sel-1"],
  ["review-round", "--ref", "PR-42", "--repo", "org/app", "--repo-dir", "."],
  ["review-round", "--ref", "PR-42", "--repo-name", "org/app"],
  ["review-round", "--ref", "PR-42", "--run-id", "run-1", "--forge-state", "fs.json"],
  ["review-round", "--ref", "PR-42", "--result", "clean"],
  [
    "review-round",
    "--ref",
    "PR-42",
    "--result",
    "findings",
    "--finding-class",
    "security=1",
    "--finding-class",
    "other",
  ],
  ["review-round", "--ref", "PR-42", "--adjudicate"],
  ["review-round", "--ref", "PR-42", "--adjudicate", "--self"],
  ["review-round", "--ref", "PR-42", "--adjudicate", "f1=follow-up", "--adjudicate"],
  ["review-round", "--ref", "PR-42", "--adjudicate=f2=other", "--adjudicate="],
  [
    "review-round",
    "--ref",
    "PR-42",
    "--from-report",
    "r.txt",
    "--text-only",
    "--brief",
    "--cap",
    "--close-and-redesign",
  ],
  ["review-round", "--ref", "PR-42", "--base", "aaa", "--head", "bbb", "--delta-from", "ccc"],
  ["review-round", "--ref", "PR-42", "--rebase-from", "aaa..bbb", "--merge-from", "ccc..ddd"],
  [
    "review-round",
    "--ref",
    "PR-42",
    "--resolves",
    "r1",
    "--resolves",
    "r2",
    "--evidence",
    "unit:ok",
    "--evidence",
    "lint:ok",
  ],
  [
    "review-round",
    "--ref",
    "PR-42",
    "--dirty",
    "--reviewer",
    "p:m@high",
    "--implementer",
    "m2",
    "--report",
    "https://example.com/r",
  ],
  [
    "review-round",
    "--ref",
    "PR-42",
    "--land",
    "--adapter",
    "github",
    "--target",
    "github.com/o/r#42",
  ],
  ["review-round", "--ref", "PR-42", "--risk", "high", "--wait-checks", "--merge-method", "rebase"],
  [
    "review-round",
    "--ref",
    "PR-42",
    "--attestation",
    "att.json",
    "--ledger",
    "l.jsonl",
    "--idempotency-key",
    "k-2",
  ],
];

const LAND_ROWS: readonly (readonly string[])[] = [
  LAND_REQUIRED,
  ["--harness", "t3", "land-check", "--ref", "PR-42", "--risk", "low"],
  ["--harness=codex", "land-check", "--ref=PR-42", "--risk=high", "--full", "--plan"],
  [
    "land-check",
    "--ref",
    "PR-42",
    "--risk",
    "low",
    "--assets",
    "a.yaml",
    "--now",
    "t",
    "--catalog",
    "c.yaml",
  ],
  ["land-check", "--ref", "PR-42", "--risk", "low", "--repo-name", "org/app", "--available", "p:m"],
  ["land-check", "--ref", "PR-42", "--risk", "low", "--repo", "."],
  ["land-check", "--ref", "PR-42", "--risk", "low", "--repo-dir", "."],
  ["land-check", "--ref", "PR-42", "--risk", "low", "--repo", "~/repo"],
  [
    "land-check",
    "--ref",
    "PR-42",
    "--risk",
    "low",
    "--base",
    "aaa",
    "--head",
    "bbb",
    "--attestation",
    "att.json",
  ],
  [
    "land-check",
    "--ref",
    "PR-42",
    "--risk",
    "low",
    "--adapter",
    "github",
    "--target",
    "github.com/o/r#42",
  ],
  ["land-check", "--ref", "PR-42", "--risk", "low", "--forge-state", "fs.json"],
  ["land-check", "--ref", "PR-42", "--risk", "low", "--write-receipt", "w.json"],
  ["land-check", "--ref", "PR-42", "--risk", "low", "--receipt", "r.json", "--operation", "queue"],
  ["land-check", "--ref", "PR-42", "--risk", "low", "--operation", "merge", "--wait-checks"],
  ["land-check", "--ref", "PR-42", "--risk", "low", "--retry-removed"],
  ["land-check", "--ref", "PR-42", "--risk", "low", "--retry-removed", "--status"],
  ["land-check", "--ref", "PR-42", "--risk", "low", "--retry-removed", "evt-1"],
  ["land-check", "--ref", "PR-42", "--risk", "low", "--retry-removed=evt-2"],
  ["land-check", "--ref", "PR-42", "--risk", "low", "--retry-removed="],
  ["land-check", "--ref", "PR-42", "--risk", "low", "--queue-confirmation", "pending"],
  [
    "land-check",
    "--ref",
    "PR-42",
    "--risk",
    "low",
    "--queue-confirmation",
    "not-admitted",
    "--merge-method",
    "squash",
  ],
  [
    "land-check",
    "--ref",
    "PR-42",
    "--risk",
    "low",
    "--ledger",
    "l.jsonl",
    "--clear-followup",
    "f-1",
    "--entry",
    "e-1",
  ],
  ["land-check", "--ref", "PR-42", "--risk", "low", "--idempotency-key", "k-3"],
];

const withCmd = (cmd: ParserName, rows: readonly (readonly string[])[]): (readonly string[])[] =>
  rows.map((r) =>
    r[0] === cmd || r[0] === "--harness" || r[0]?.startsWith("--harness=") ? r : [cmd, ...r],
  );

void test("per-flag rows match Python vars(namespace) exactly", () => {
  const entries: { name: ParserName; argv: readonly string[] }[] = [
    ...withCmd("scope", SCOPE_ROWS).map((argv) => ({ name: "scope" as const, argv })),
    ...withCmd("review-round", REVIEW_ROWS).map((argv) => ({
      name: "review-round" as const,
      argv,
    })),
    ...withCmd("land-check", LAND_ROWS).map((argv) => ({ name: "land-check" as const, argv })),
  ];
  const oracle = runOracle(entries.map((e) => ({ argv: e.argv, cwd: work, home })));
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    const status = assertMatchesOracle(
      `${entry.name} ${entry.argv.join(" ")}`,
      entry.name,
      entry.argv,
      oracle[i]!,
      { cwd: work, home },
    );
    assert.equal(status, "ok", `expected ok for ${entry.argv.join(" ")}`);
  }
});

void test("missing-required usage errors match Python exit 2 and stderr", () => {
  const entries: { name: ParserName; argv: readonly string[] }[] = [
    { name: "scope", argv: ["scope"] },
    { name: "scope", argv: ["scope", "--full"] },
    { name: "scope", argv: ["--harness", "t3", "scope", "--repo", "/no/such/dir"] },
    { name: "review-round", argv: ["review-round"] },
    { name: "review-round", argv: ["review-round", "--self"] },
    { name: "land-check", argv: ["land-check"] },
    { name: "land-check", argv: ["land-check", "--ref", "PR-42"] },
    { name: "land-check", argv: ["land-check", "--risk", "high"] },
  ];
  const oracle = runOracle(entries.map((e) => ({ argv: e.argv, cwd: work, home })));
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    const status = assertMatchesOracle(entry.argv.join(" "), entry.name, entry.argv, oracle[i]!, {
      cwd: work,
      home,
    });
    assert.equal(status, "handled", `expected handled exit 2 for ${entry.argv.join(" ")}`);
  }
});

void test("edge and invalid forms defer without side effects", () => {
  const defers: { name: ParserName; argv: readonly string[]; home?: string }[] = [
    { name: "scope", argv: ["scope", "--ba", "main"] },
    { name: "scope", argv: ["scope", "--base", "main", "--unknown"] },
    { name: "scope", argv: ["scope", "--base", "main", "--unknown=1"] },
    { name: "scope", argv: ["scope", "-h"] },
    { name: "scope", argv: ["scope", "--help"] },
    { name: "scope", argv: ["scope", "--base", "main", "--"] },
    { name: "scope", argv: ["scope", "--base", "main", "positional"] },
    { name: "scope", argv: ["scope", "--base", "-main"] },
    { name: "scope", argv: ["scope", "--base", "-"] },
    { name: "scope", argv: ["scope", "--base", "a", "--base", "b"] },
    { name: "scope", argv: ["scope", "--base", "a", "--full", "--full"] },
    { name: "scope", argv: ["scope", "--base", "a", "--full=1"] },
    { name: "scope", argv: ["scope", "--base", "a", "--repo", ".", "--repo-dir", "."] },
    { name: "scope", argv: ["scope", "--base", "a", "--risk", "huge"] },
    { name: "scope", argv: ["scope", "--base", "a", "--max-files", "abc"] },
    { name: "scope", argv: ["scope", "--base", "a", "--max-files", "1_0"] },
    { name: "scope", argv: ["scope", "--base", "a", "--max-files", " 5 "] },
    { name: "scope", argv: ["scope", "--base", "a", "--max-files", "-1"] },
    { name: "scope", argv: ["scope", "--base", "a", "--max-files", "99999999999999999999"] },
    { name: "scope", argv: ["scope", "--base", "a", "--max-files", ""] },
    { name: "scope", argv: ["scope", "--base", "a", "--assets", ""] },
    { name: "scope", argv: ["scope", "--base", "a", "--assets", "   "] },
    { name: "scope", argv: ["scope", "--base", "a", "--assets", "\u00a0"] },
    { name: "scope", argv: ["scope", "--base", "a", "--expect"] },
    { name: "scope", argv: ["scope", "--base", "a", "--expect", "--full"] },
    { name: "scope", argv: ["scope", "--base", "a", "--expect", "-"] },
    { name: "scope", argv: ["scope", "--base", "a", "--expect=x", "y"] },
    { name: "scope", argv: ["scope", "--base", "a", "--expect", "x", "   "] },
    { name: "scope", argv: ["scope", "--base", "a", "--repo", "/no/such/checkout"] },
    { name: "scope", argv: ["scope", "--base", "a", "--repo", plainFile] },
    { name: "scope", argv: ["scope", "--base", "a", "--repo", "~otheruser/repo"] },
    { name: "scope", argv: ["scope", "--base", "a", "--repo", "~"] }, // home omitted below
    { name: "scope", argv: ["scope", "--base", "a", "--repo", "//not-single-slash"] },
    { name: "scope", argv: ["scope", "--base", "a", "--ref", "https://u:p@github.com/o/r/pull/1"] },
    { name: "scope", argv: ["scope", "--base", "a", "--ref", "https://[::1/x"] },
    { name: "scope", argv: ["review-round", "--ref", "PR-1"] },
    { name: "scope", argv: ["--base", "a"] },
    { name: "scope", argv: ["--harness"] },
    { name: "scope", argv: ["--harness", "t3"] },
    { name: "scope", argv: ["--harness", "-h", "scope", "--base", "a"] },
    { name: "scope", argv: ["--harness", "a", "--harness", "b", "scope", "--base", "a"] },
    { name: "scope", argv: ["scope", "--base", "a", "--harness", "t3"] },
    {
      name: "review-round",
      argv: ["review-round", "--ref", "PR-1", "--repo", "a", "--repo-name", "b"],
    },
    { name: "review-round", argv: ["review-round", "--ref", "PR-1", "--adjudicate", "-"] },
    { name: "review-round", argv: ["review-round", "--ref", "PR-1", "--result", "invalid"] },
    { name: "review-round", argv: ["review-round", "--ref", "PR-1", "--from-report", "  "] },
    { name: "review-round", argv: ["review-round", "--ref", "PR-1", "--repo-dir", ""] },
    {
      name: "land-check",
      argv: [
        "land-check",
        "--ref",
        "PR-1",
        "--risk",
        "low",
        "--adapter",
        "a",
        "--forge-state",
        "b",
      ],
    },
    {
      name: "land-check",
      argv: [
        "land-check",
        "--ref",
        "PR-1",
        "--risk",
        "low",
        "--write-receipt",
        "a",
        "--receipt",
        "b",
      ],
    },
    { name: "land-check", argv: ["land-check", "--adapter", "a", "--forge-state", "b"] },
    {
      name: "land-check",
      argv: ["land-check", "--ref", "PR-1", "--risk", "low", "--retry-removed", "-"],
    },
    {
      name: "land-check",
      argv: [
        "land-check",
        "--ref",
        "PR-1",
        "--risk",
        "low",
        "--retry-removed",
        "--retry-removed=x",
      ],
    },
    {
      name: "land-check",
      argv: ["land-check", "--ref", "PR-1", "--risk", "low", "--repo", "link/.."],
    },
    {
      name: "land-check",
      argv: ["land-check", "--ref", "PR-1", "--risk", "low", "--repo", "/no/such/checkout"],
    },
    {
      name: "land-check",
      argv: ["land-check", "--ref", "PR-1", "--risk", "low", "--operation", "bad"],
    },
    {
      name: "land-check",
      argv: ["land-check", "--ref", "PR-1", "--risk", "low", "--queue-confirmation", "bad"],
    },
    {
      name: "land-check",
      argv: ["land-check", "--ref", "PR-1", "--risk", "low", "--merge-method", "bad"],
    },
    {
      name: "land-check",
      argv: ["land-check", "--ref", "PR-1", "--risk", "low", "--repo", ".", "--repo-dir", "."],
    },
  ];
  for (const row of defers) {
    const env = row.argv.includes("~") ? { cwd: work } : { cwd: work, home };
    const got = runEngine(row.name, row.argv, env);
    assert.equal(got.status, "defer", `expected defer for ${row.name} ${row.argv.join(" ")}`);
  }
});

void test("defer prints nothing to stdout or stderr", () => {
  const out: string[] = [];
  const err: string[] = [];
  const origOut = process.stdout.write.bind(process.stdout);
  const origErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((chunk: string | Uint8Array) => (
    out.push(String(chunk)),
    true
  )) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array) => (
    err.push(String(chunk)),
    true
  )) as typeof process.stderr.write;
  try {
    assert.equal(parseScope(["scope", "--unknown"], { cwd: work, home }).status, "defer");
    assert.equal(parseReviewRound(["review-round", "--bad"], { cwd: work, home }).status, "defer");
    assert.equal(
      parseLandCheck(["land-check", "--repo", "/no/such", "--ref", "PR-1", "--risk", "low"], {
        cwd: work,
        home,
      }).status,
      "defer",
    );
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
  }
  assert.deepEqual(out, []);
  assert.deepEqual(err, []);
});

void test("expanduser HOME edge cases match Python", () => {
  const cases: { argv: readonly string[]; home: string }[] = [
    { argv: ["scope", "--base", "main", "--repo", "~"], home: "" },
    { argv: ["scope", "--base", "main", "--repo", "~"], home: `${home}///` },
    { argv: ["scope", "--base", "main", "--repo", "~/repo"], home: `${home}///` },
    {
      argv: ["land-check", "--ref", "PR-1", "--risk", "low", "--repo", "~/repo"],
      home: `${home}///`,
    },
  ];
  const oracle = runOracle(cases.map((c) => ({ argv: c.argv, cwd: work, home: c.home })));
  for (let i = 0; i < cases.length; i++) {
    const c = cases[i]!;
    const name: ParserName = c.argv[0] === "scope" ? "scope" : "land-check";
    const status = assertMatchesOracle(
      `HOME=${c.home} ${c.argv.join(" ")}`,
      name,
      c.argv,
      oracle[i]!,
      {
        cwd: work,
        home: c.home,
      },
    );
    assert.equal(status, "ok");
  }
});

void test("generated differential parity >= 3600 argvs with <5% defer on valid forms", () => {
  const rng = makeRng(0x617b7a02);
  const dirs = [".", "./sub", "~/repo", "~", "link/.."];
  const scopeValidFlags: (() => string[])[] = [
    () => ["--full"],
    () => (rng() < 0.5 ? ["--assets", "a.yaml"] : ["--assets=a.yaml"]),
    () => ["--now", "2026-01-01T00:00:00Z"],
    () => ["--catalog", "cat.yaml"],
    () => ["--head", "deadbeef"],
    () => ["--max-files", pick(rng, ["0", "5", "+12"])],
    () => ["--max-lines", pick(rng, ["0", "100", "+50"])],
    () =>
      rng() < 0.3
        ? ["--expect=src/**"]
        : [
            "--expect",
            ...Array.from({ length: 1 + Math.floor(rng() * 3) }, () =>
              pick(rng, ["a/**", "b.ts", "c/d"]),
            ),
          ],
    () => [pick(rng, ["--repo", "--repo-dir"]), pick(rng, dirs)],
    () => ["--role", pick(rng, ["implementer", "reviewer", "orchestrator"])],
    () => ["--task", pick(rng, ["implementation", "confirmation"])],
    () => ["--risk", pick(rng, ["low", "medium", "high"])],
    () => ["--outcome", "done"],
    () => ["--stop", "tests"],
    () => ["--ref", pick(rng, ["PR-1", "item-2", ""])],
    () => ["--author", "p:m@high"],
    () => ["--author-role", pick(rng, ["implementer", "orchestrator"])],
    () => ["--ledger", "ledger.jsonl"],
    () => ["--idempotency-key", "idem-1"],
  ];
  const reviewValidFlags: (() => string[])[] = [
    () => ["--full"],
    () => ["--assets", "a.yaml"],
    () => ["--now", "2026-01-01T00:00:00Z"],
    () => ["--catalog", "c.yaml"],
    () => ["--available", "p:m"],
    () => ["--selection", "sel-1"],
    () => [pick(rng, ["--repo", "--repo-name"]), "org/repo"],
    () => ["--repo-dir", "."],
    () => ["--run-id", "r-1"],
    () => ["--forge-state", "fs.json"],
    () => ["--result", pick(rng, ["clean", "findings", "regression", "design-gap"])],
    () => ["--finding-class", pick(rng, ["security=1", "other", "follow-up=2"])],
    () =>
      pick(rng, [
        ["--adjudicate"],
        ["--adjudicate", "f1=other"],
        ["--adjudicate=f2=follow-up"],
        ["--adjudicate="],
      ]),
    () => ["--from-report", "rep.txt"],
    () => ["--self"],
    () => ["--text-only"],
    () => ["--brief"],
    () => ["--cap"],
    () => ["--close-and-redesign"],
    () => ["--base", "aaa"],
    () => ["--head", "bbb"],
    () => ["--delta-from", "ccc"],
    () => ["--rebase-from", "a..b"],
    () => ["--merge-from", "c..d"],
    () => ["--resolves", "r-0"],
    () => ["--evidence", "unit:passed"],
    () => ["--dirty"],
    () => ["--reviewer", "p:m@high"],
    () => ["--implementer", "m1"],
    () => ["--report", "https://example.com/r"],
    () => ["--land"],
    () => ["--adapter", "github"],
    () => ["--target", "github.com/o/r#1"],
    () => ["--risk", pick(rng, ["low", "medium", "high"])],
    () => ["--wait-checks"],
    () => ["--merge-method", pick(rng, ["squash", "merge", "rebase"])],
    () => ["--attestation", "att.json"],
    () => ["--ledger", "l.jsonl"],
    () => ["--idempotency-key", "k-1"],
  ];
  const landValidFlags: (() => string[])[] = [
    () => ["--full"],
    () => ["--assets", "a.yaml"],
    () => ["--now", "2026-01-01T00:00:00Z"],
    () => ["--catalog", "c.yaml"],
    () => ["--plan"],
    () => ["--repo-name", "org/repo"],
    () => ["--available", "p:m"],
    () => [pick(rng, ["--repo", "--repo-dir"]), pick(rng, [".", "./sub", "~/repo"])],
    () => ["--base", "aaa"],
    () => ["--head", "bbb"],
    () => ["--attestation", "att.json"],
    () => ["--adapter", "github"],
    () => ["--forge-state", "fs.json"],
    () => ["--target", "github.com/o/r#1"],
    () => ["--write-receipt", "w.json"],
    () => ["--receipt", "r.json"],
    () => ["--operation", pick(rng, ["queue", "merge"])],
    () => ["--wait-checks"],
    () =>
      pick(rng, [
        ["--retry-removed"],
        ["--retry-removed", "evt"],
        ["--retry-removed=e"],
        ["--retry-removed="],
      ]),
    () => ["--queue-confirmation", pick(rng, ["pending", "not-admitted"])],
    () => ["--status"],
    () => ["--merge-method", pick(rng, ["squash", "merge", "rebase"])],
    () => ["--ledger", "l.jsonl"],
    () => ["--clear-followup", "f-1"],
    () => ["--entry", "e-1"],
    () => ["--idempotency-key", "k-1"],
  ];

  const badTokens = [
    ["--bogus"],
    ["--"],
    ["-h"],
    ["extra"],
    ["--risk", "bogus"],
    ["--max-files", "nope"],
    ["--assets", "   "],
    ["--repo", "/no/such"],
  ];

  const generated: { name: ParserName; argv: string[]; expectValid: boolean }[] = [];
  const specs: { name: ParserName; req: () => string[]; pool: (() => string[])[] }[] = [
    { name: "scope", req: () => ["--base", "main"], pool: scopeValidFlags },
    { name: "review-round", req: () => ["--ref", "PR-42"], pool: reviewValidFlags },
    {
      name: "land-check",
      req: () => ["--ref", "PR-42", "--risk", pick(rng, ["low", "medium", "high"])],
      pool: landValidFlags,
    },
  ];

  for (const spec of specs) {
    for (let i = 0; i < 1200; i++) {
      const lead = rng() < 0.25 ? (rng() < 0.5 ? ["--harness", "t3"] : ["--harness=codex"]) : [];
      const argv: string[] = [...lead, spec.name];
      const injectBad = i >= 1000;
      const omitRequired = injectBad && rng() < 0.25;
      const pickedKeys = new Set<string>();
      const count = Math.floor(rng() * 6);
      if (!omitRequired) {
        argv.push(
          ...(spec.name === "scope"
            ? rng() < 0.5
              ? ["--base", "main"]
              : ["--base=main"]
            : spec.req()),
        );
      }
      for (let j = 0; j < count; j++) {
        const idx = Math.floor(rng() * spec.pool.length);
        const tokens = spec.pool[idx]!();
        const key = (tokens[0] ?? "").split("=")[0] ?? "";
        const repeatable =
          key === "--finding-class" ||
          key === "--resolves" ||
          key === "--evidence" ||
          key === "--adjudicate" ||
          key === "--expect";
        if (!repeatable && pickedKeys.has(key)) continue;
        if (spec.name === "land-check") {
          if (key === "--repo-dir" && pickedKeys.has("--repo")) continue;
          if (key === "--repo" && pickedKeys.has("--repo-dir")) continue;
          if (
            (key === "--adapter" && pickedKeys.has("--forge-state")) ||
            (key === "--forge-state" && pickedKeys.has("--adapter"))
          )
            continue;
          if (
            (key === "--write-receipt" && pickedKeys.has("--receipt")) ||
            (key === "--receipt" && pickedKeys.has("--write-receipt"))
          )
            continue;
        }
        if (
          spec.name === "scope" &&
          ((key === "--repo-dir" && pickedKeys.has("--repo")) ||
            (key === "--repo" && pickedKeys.has("--repo-dir")))
        )
          continue;
        if (
          spec.name === "review-round" &&
          ((key === "--repo-name" && pickedKeys.has("--repo")) ||
            (key === "--repo" && pickedKeys.has("--repo-name")))
        )
          continue;
        pickedKeys.add(key);
        argv.push(...tokens);
      }
      if (injectBad && !omitRequired) argv.push(...pick(rng, badTokens));
      generated.push({ name: spec.name, argv, expectValid: !injectBad });
    }
  }

  assert.ok(generated.length >= 3600);
  const oracle = runOracle(generated.map((g) => ({ argv: g.argv, cwd: work, home })));
  let validTotal = 0;
  let validDeferred = 0;
  for (let i = 0; i < generated.length; i++) {
    const g = generated[i]!;
    const outcome = assertMatchesOracle(
      `gen[${i}] ${g.argv.join(" ")}`,
      g.name,
      g.argv,
      oracle[i]!,
      {
        cwd: work,
        home,
      },
    );
    if (g.expectValid) {
      validTotal++;
      if (outcome === "defer") validDeferred++;
    }
  }
  const deferRate = validDeferred / validTotal;
  assert.ok(
    deferRate < 0.05,
    `defer rate on valid forms too high: ${(deferRate * 100).toFixed(2)}%`,
  );
});
