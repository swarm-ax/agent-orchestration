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
const linkDir = join(work, "link");
const plainFile = join(work, "file.txt");
for (const dir of [
  home,
  join(home, "repo"),
  work,
  join(work, "sub"),
  join(box, "homeotheruser", "repo"),
  join(box, "real", "sub"),
]) {
  mkdirSync(dir, { recursive: true });
}
symlinkSync(join(box, "real", "sub"), linkDir);
writeFileSync(plainFile, "x\n");
after(() => rmSync(box, { recursive: true, force: true }));

type PythonRow =
  | { status: "ok"; namespace: Record<string, unknown> }
  | { status: "exit"; exitCode: number; stdout: string; stderr: string }
  | { status: "error"; exc: string };
type DriverCase = { argv: readonly string[]; cwd: string; home: string | null };
type ParserName = "scope" | "review-round" | "land-check";

const DRIVER = `
import contextlib, io, json, os, sys
sys.argv[0] = sys.argv[1]
sys.path.insert(0, os.path.dirname(sys.argv[0]))
import orch, orch_cli
cases = json.load(sys.stdin)
orig_cwd, orig_home, out = os.getcwd(), os.environ.get("HOME"), []
for case in cases:
    os.chdir(case["cwd"])
    os.environ.pop("HOME", None) if case["home"] is None else os.environ.__setitem__("HOME", case["home"])
    stdout, stderr = io.StringIO(), io.StringIO()
    try:
        with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
            ns = orch_cli.build_parser(orch, lazy=True).parse_args(case["argv"])
        out.append({"status": "ok", "namespace": vars(ns)})
    except SystemExit as exc:
        out.append({"status": "exit", "exitCode": exc.code if isinstance(exc.code, int) else 1, "stdout": stdout.getvalue(), "stderr": stderr.getvalue()})
    except BaseException as exc:
        out.append({"status": "error", "exc": type(exc).__name__})
os.chdir(orig_cwd)
os.environ.pop("HOME", None) if orig_home is None else os.environ.__setitem__("HOME", orig_home)
json.dump(out, sys.stdout)
`;

function runOracle(cases: readonly DriverCase[]): PythonRow[] {
  const res = spawnSync("python3", ["-c", DRIVER, join(scripts, "orch.py")], {
    input: JSON.stringify(cases),
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1", NO_COLOR: "1" },
  });
  assert.equal(res.status, 0, res.stderr);
  return JSON.parse(res.stdout) as PythonRow[];
}

function runEngine(
  name: ParserName,
  argv: readonly string[],
  env: { cwd: string; home?: string | undefined },
) {
  const frozen = Object.freeze([...argv]);
  const snap = [...frozen];
  const fn =
    name === "scope" ? parseScope : name === "review-round" ? parseReviewRound : parseLandCheck;
  const result = fn(frozen, env);
  assert.deepEqual(frozen, snap, `mutated argv for ${name}`);
  return result;
}

function checkRow(
  label: string,
  name: ParserName,
  argv: readonly string[],
  py: PythonRow | undefined,
  env: { cwd: string; home?: string | undefined },
): "ok" | "handled" | "defer" {
  assert.ok(py !== undefined, `${label}: missing oracle row`);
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
  assert.equal(got.stdout, "");
  assert.equal(got.stderr, py.stderr, `${label}: stderr mismatch`);
  return "handled";
}

function makeRng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

const pick = <T>(rng: () => number, items: readonly T[]): T => {
  const item = items[Math.floor(rng() * items.length)];
  assert.ok(item !== undefined);
  return item;
};

const tok = (...lines: string[]): string[][] => lines.map((line) => line.split(" "));
const rowsFor = (name: ParserName, rows: string[][]) => rows.map((argv) => ({ name, argv }));

const SCOPE_ROWS = tok(
  "scope --base origin/main",
  "--harness t3 scope --base main",
  "--harness=codex scope --base=origin/main --full",
  "scope --base main --assets a.yaml --now 2026-01-01T00:00:00Z --catalog c.yaml --head abc123 --max-files 12 --max-lines +200",
  "scope --base main --max-files 0 --max-lines 0 --expect src/** test/** --expect docs/**",
  "scope --base main --expect=src/** --repo .",
  "scope --base main --repo-dir .",
  "scope --base main --repo ./sub",
  "scope --base main --repo ~",
  "scope --base main --repo ~/repo",
  "scope --base main --repo link/..",
  "scope --base main --role implementer --task implementation --risk high --outcome ok --stop green",
  "scope --base main --role reviewer --task confirmation --risk low --ref PR-42 --author p:m@high --author-role implementer",
  "scope --base main --role orchestrator --author-role orchestrator --ledger l.jsonl --idempotency-key k-1",
);

const REVIEW_ROWS = tok(
  "review-round --ref PR-42",
  "--harness t3 review-round --ref PR-42",
  "--harness=claude review-round --ref=PR-42 --full --assets a.yaml --now t --catalog c.yaml --available p:m --selection s1",
  "review-round --ref PR-42 --repo org/app --repo-dir .",
  "review-round --ref PR-42 --repo-name org/app --run-id r1 --forge-state fs.json --result clean --finding-class security=1 --finding-class other",
  "review-round --ref PR-42 --adjudicate",
  "review-round --ref PR-42 --adjudicate --self",
  "review-round --ref PR-42 --adjudicate f1=follow-up --adjudicate",
  "review-round --ref PR-42 --adjudicate=f2=other --adjudicate=",
  "review-round --ref PR-42 --from-report r.txt --text-only --brief --cap --close-and-redesign --dirty",
  "review-round --ref PR-42 --base a --head b --delta-from c --rebase-from a..b --merge-from c..d --resolves r1 --resolves r2 --evidence unit:ok --evidence lint:ok",
  "review-round --ref PR-42 --reviewer p:m@high --implementer m2 --report https://example.com/r --land --adapter github --target github.com/o/r#42",
  "review-round --ref PR-42 --risk high --wait-checks --merge-method rebase --attestation att.json --ledger l.jsonl --idempotency-key k-2",
);

const LAND_ROWS = tok(
  "land-check --ref PR-42 --risk medium",
  "--harness t3 land-check --ref PR-42 --risk low --assets a.yaml --now t --catalog c.yaml --repo-name org/app --available p:m",
  "--harness=codex land-check --ref=PR-42 --risk=high --full --plan --base a --head b --attestation att.json",
  "land-check --ref PR-42 --risk low --repo .",
  "land-check --ref PR-42 --risk low --repo-dir .",
  "land-check --ref PR-42 --risk low --repo org/app --repo-dir .",
  "land-check --ref PR-42 --risk low --repo-dir org/app --repo .",
  "land-check --ref PR-42 --risk low --repo=org/app --repo ./sub",
  "land-check --ref PR-42 --risk low --repo ~/repo",
  "land-check --ref PR-42 --risk low --adapter github --target github.com/o/r#42 --write-receipt w.json",
  "land-check --ref PR-42 --risk low --forge-state fs.json --receipt r.json --operation queue",
  "land-check --ref PR-42 --risk low --operation merge --wait-checks --queue-confirmation pending",
  "land-check --ref PR-42 --risk low --retry-removed",
  "land-check --ref PR-42 --risk low --retry-removed --status",
  "land-check --ref PR-42 --risk low --retry-removed evt-1",
  "land-check --ref PR-42 --risk low --retry-removed=evt-2",
  "land-check --ref PR-42 --risk low --retry-removed=",
  "land-check --ref PR-42 --risk low --queue-confirmation not-admitted --merge-method squash --ledger l.jsonl --clear-followup f-1 --entry e-1 --idempotency-key k-3",
);

void test("per-flag rows match Python vars(namespace) exactly", () => {
  const entries = [
    ...rowsFor("scope", [...SCOPE_ROWS, ["scope", "--base", ""]]),
    ...rowsFor("review-round", REVIEW_ROWS),
    ...rowsFor("land-check", LAND_ROWS),
  ];
  const oracle = runOracle(entries.map((e) => ({ argv: e.argv, cwd: work, home })));
  for (const [i, entry] of entries.entries()) {
    assert.equal(
      checkRow(entry.argv.join(" "), entry.name, entry.argv, oracle[i], { cwd: work, home }),
      "ok",
    );
  }
  const scopeRepo = parseScope(["scope", "--base", "main", "--repo", "."], { cwd: work, home });
  assert.equal(scopeRepo.status, "ok");
  assert.equal(scopeRepo.namespace._checkout_option, true);
  assert.equal(scopeRepo.namespace._repo_spelling, ".");
  assert.equal("_identity_checkout" in scopeRepo.namespace, false);
  assert.equal("idempotency_key" in scopeRepo.namespace, false);
  const landRepo = parseLandCheck(["land-check", "--ref", "PR-1", "--risk", "low", "--repo", "."], {
    cwd: work,
    home,
  });
  assert.equal(landRepo.status, "ok");
  assert.equal(landRepo.namespace._identity_checkout, ".");
  assert.equal(landRepo.namespace._repo_spelling, ".");
  const review = parseReviewRound(["review-round", "--ref", "PR-1"], { cwd: work, home });
  assert.equal(review.status, "ok");
  assert.equal("_checkout_option" in review.namespace, false);
});

void test("missing-required usage errors match Python exit 2 and stderr", () => {
  const entries = [
    ...rowsFor("scope", tok("scope", "scope --full", "--harness t3 scope --repo /no/such/dir")),
    ...rowsFor("review-round", tok("review-round", "review-round --self")),
    ...rowsFor("land-check", tok("land-check", "land-check --ref PR-42", "land-check --risk high")),
  ];
  const oracle = runOracle(entries.map((e) => ({ argv: e.argv, cwd: work, home })));
  for (const [i, entry] of entries.entries()) {
    assert.equal(
      checkRow(entry.argv.join(" "), entry.name, entry.argv, oracle[i], { cwd: work, home }),
      "handled",
    );
  }
});

void test("edge and invalid forms match Python or defer without stdout or stderr", () => {
  const parserOf = (line: string): ParserName =>
    line.includes("review-round")
      ? "review-round"
      : line.includes("land-check")
        ? "land-check"
        : "scope";
  const parityCases: {
    name: ParserName;
    argv: string[];
    expectStatus: "ok" | "handled";
  }[] = [
    ...[
      "scope --ba main",
      "scope --base -",
      "scope --base a --base b",
      "scope --base a --full --full",
      "scope --base a --repo . --repo-dir .",
      "scope --base a --max-files 1_0",
      "scope --base a --max-files -1",
      "scope --base a --max-files 007",
      "scope --base a --max-files -0",
      "scope --base=-main",
      "scope --base=-",
      "scope --expect=-a --base a",
      "scope --base a --expect -1",
      "--harness a --harness b scope --base a",
      "--ha t3 scope --base a",
      "review-round --ref PR-1 --repo a --repo-name b",
      "review-round --ref PR-1 --adjudicate -",
      "land-check --ref PR-1 --risk low --risk high",
      "land-check --ref PR-1 --risk low --retry-removed -",
      "land-check --ref PR-1 --risk low --retry-removed --retry-removed=x",
    ].map((line) => ({ name: parserOf(line), argv: line.split(" "), expectStatus: "ok" as const })),
    ...[
      ["scope", "--base", "a", "--max-files", " 5 "],
      ["scope", "--base", "a", "--max-files", "\u00855\u0085"],
      ["scope", "--base", "a", "--max-files", "١٢٣"],
      ["scope", "--base", "a", "--max-files", "𝟘"],
      ["scope", "--base", "a", "--max-files", "𝟡_𝟎"],
      ["scope", "--base", "a", "--outcome", "- did x", "--stop", "-- tests green"],
      ["scope", "--base", "a", "--expect", "-a b", "--expect", "-- x y"],
      ["--harness", "-x y", "scope", "--base", "a"],
    ].map((argv) => ({ name: "scope" as const, argv, expectStatus: "ok" as const })),
    ...rowsFor("review-round", [["review-round", "--ref", "PR-1", "--evidence", "- unit ok"]]).map(
      (row) => ({ ...row, expectStatus: "ok" as const }),
    ),
    ...rowsFor("land-check", [
      ["land-check", "--ref", "PR-1", "--risk", "low", "--entry", "- x y"],
    ]).map((row) => ({ ...row, expectStatus: "ok" as const })),
    ...[
      "scope --base main --unknown",
      "scope --base main --unknown=1",
      "scope --base main --",
      "scope --base main positional",
      "scope --base -main",
      "scope --base a --full=1",
      "scope --base a --risk huge",
      "scope --base a --risk hig",
      "scope --base a --max-files abc",
      "scope --base a --expect",
      "scope --base a --expect --full",
      "scope --base a --harness t3",
      "scope --re PR-1",
      "scope --base a --riskk low",
      "--harness",
      "--harness -h scope --base a",
      "--h t3 scope --base a",
      "review-round --ref PR-1 --result invalid",
      "land-check --ref PR-1 --risk low --adapter a --forge-state b",
      "land-check --ref PR-1 --risk low --write-receipt a --receipt b",
      "land-check --adapter a --forge-state b",
      "land-check --ref PR-1 --risk low --operation bad",
      "land-check --ref PR-1 --risk low --queue-confirmation bad",
      "land-check --ref PR-1 --risk low --merge-method bad",
      "scope --base a --expect=x y",
      "scope --base a --repo",
      "scope --base a --repo-dir",
      "review-round --ref PR-1 --repo",
      "review-round --ref PR-1 --repo-name",
      "land-check --ref PR-1 --risk low --repo",
      "scope --base a --h abc",
      "review-round --ref PR-1 --he=abc",
      "land-check --ref PR-1 --risk low --h abc",
      "review-round --ref --forge-state missing.json",
      "review-round --ref --text-only PR-1",
      "land-check land-check --ref item-7 --risk low",
      "land-check --ref PR-1 --risk low --write-receipt a --receipt -x",
    ].map((line) => ({
      name: parserOf(line),
      argv: line.split(" "),
      expectStatus: "handled" as const,
    })),
    { name: "scope", argv: ["scope", "--base", "a", "--max-files", ""], expectStatus: "handled" },
    { name: "scope", argv: ["scope", "--base", "a", "--outcome", "-h x"], expectStatus: "handled" },
    {
      name: "scope",
      argv: ["scope", "--base", "a", "--outcome", "--he=x y"],
      expectStatus: "handled",
    },
    { name: "scope", argv: ["scope", "--base", "a", "--outcome", "-\tx"], expectStatus: "handled" },
    { name: "scope", argv: ["--harness", "-h x", "scope", "--base", "a"], expectStatus: "handled" },
    {
      name: "scope",
      argv: ["scope", "--base", "a", "--max-files", "\ufeff5"],
      expectStatus: "handled",
    },
  ];
  const oracle = runOracle(parityCases.map((c) => ({ argv: c.argv, cwd: work, home })));
  for (const [i, c] of parityCases.entries()) {
    assert.equal(
      checkRow(c.argv.join(" "), c.name, c.argv, oracle[i], { cwd: work, home }),
      c.expectStatus,
    );
  }

  const defers: {
    name: ParserName;
    argv: string[];
    env?: { cwd: string; home?: string | undefined };
  }[] = [
    ...[
      "scope -h",
      "scope --help",
      "scope --base a --max-files 99999999999999999999",
      "scope --base a --repo /no/such/checkout",
      "scope --base a --repo ~otheruser/repo",
      "scope --base a --repo //",
      "scope --base a --ref https://u:p@github.com/o/r/pull/1",
      "scope --base a --ref https://[::1/x",
      "review-round --ref PR-1",
      "--base a",
      "--harness t3",
    ].map((line) => ({ name: "scope" as const, argv: line.split(" ") })),
    ...[
      ["scope", "--base", "a", "--assets", ""],
      ["scope", "--base", "a", "--assets", "   "],
      ["scope", "--base", "a", "--assets", "\u00a0"],
      ["scope", "--base", "a", "--expect", "x", "   "],
      ["scope", "--base", "a", "--repo", plainFile],
    ].map((argv) => ({ name: "scope" as const, argv })),
    {
      name: "scope",
      argv: ["scope", "--base", "a", "--repo", "~"],
      env: { cwd: work, home: undefined },
    },
    ...rowsFor("review-round", [
      ["review-round", "--ref", "PR-1", "--from-report", "  "],
      ["review-round", "--ref", "PR-1", "--repo-dir", ""],
    ]),
    ...rowsFor(
      "land-check",
      tok(
        "land-check --ref PR-1 --risk low --repo link/..",
        "land-check --ref PR-1 --risk low --repo /no/such/checkout",
      ),
    ),
  ];
  const out: string[] = [];
  const err: string[] = [];
  const origOut = process.stdout.write.bind(process.stdout);
  const origErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = (chunk: string | Uint8Array) => (out.push(String(chunk)), true);
  process.stderr.write = (chunk: string | Uint8Array) => (err.push(String(chunk)), true);
  try {
    for (const row of defers) {
      const got = runEngine(row.name, row.argv, row.env ?? { cwd: work, home });
      assert.equal(got.status, "defer", `expected defer for ${row.name} ${row.argv.join(" ")}`);
      assert.equal(got.reason.startsWith("handler failed:"), false, `handler threw: ${got.reason}`);
    }
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
  }
  assert.deepEqual(out, []);
  assert.deepEqual(err, []);
});

void test("expanduser HOME edge cases match Python", () => {
  const cases = [
    { name: "scope" as const, argv: ["scope", "--base", "main", "--repo", "~"], home: "" },
    {
      name: "scope" as const,
      argv: ["scope", "--base", "main", "--repo", "~"],
      home: `${home}///`,
    },
    {
      name: "scope" as const,
      argv: ["scope", "--base", "main", "--repo", "~/repo"],
      home: `${home}///`,
    },
    {
      name: "land-check" as const,
      argv: ["land-check", "--ref", "PR-1", "--risk", "low", "--repo", "~/repo"],
      home: `${home}///`,
    },
  ];
  const oracle = runOracle(cases.map((c) => ({ argv: c.argv, cwd: work, home: c.home })));
  for (const [i, row] of cases.entries()) {
    assert.equal(
      checkRow(`HOME=${row.home} ${row.argv.join(" ")}`, row.name, row.argv, oracle[i], {
        cwd: work,
        home: row.home,
      }),
      "ok",
    );
  }
});

const REPEATABLE = new Set([
  "--finding-class",
  "--resolves",
  "--evidence",
  "--adjudicate",
  "--expect",
]);
const CONFLICTS: readonly (readonly [ParserName, string, string])[] = [
  ["scope", "--repo", "--repo-dir"],
  ["review-round", "--repo", "--repo-name"],
  ["land-check", "--repo", "--repo-dir"],
  ["land-check", "--adapter", "--forge-state"],
  ["land-check", "--write-receipt", "--receipt"],
];

function conflicts(name: ParserName, key: string, seen: Set<string>): boolean {
  if (!REPEATABLE.has(key) && seen.has(key)) return true;
  return CONFLICTS.some(
    ([cmd, a, b]) => cmd === name && ((key === a && seen.has(b)) || (key === b && seen.has(a))),
  );
}

function flagPools(rng: () => number): Record<ParserName, string[][]> {
  return {
    scope: [
      ...tok(
        "--full",
        "--assets=a.yaml",
        "--now 2026-01-01",
        "--catalog c.yaml",
        "--head deadbeef",
        "--outcome done",
        "--stop tests",
        "--author p:m@high",
        "--ledger l.jsonl",
        "--idempotency-key k1",
      ),
      ["--max-files", pick(rng, ["0", "5", "+12"])],
      ["--max-lines", pick(rng, ["0", "100", "+50"])],
      rng() < 0.3
        ? ["--expect=src/**"]
        : [
            "--expect",
            ...Array.from({ length: 1 + Math.floor(rng() * 3) }, () =>
              pick(rng, ["a/**", "b.ts", "c/d"]),
            ),
          ],
      [pick(rng, ["--repo", "--repo-dir"]), pick(rng, [".", "./sub", "~/repo", "~", "link/.."])],
      ["--role", pick(rng, ["implementer", "reviewer", "orchestrator"])],
      ["--task", pick(rng, ["implementation", "confirmation"])],
      ["--risk", pick(rng, ["low", "medium", "high"])],
      ["--ref", pick(rng, ["PR-1", "item-2", ""])],
      ["--author-role", pick(rng, ["implementer", "orchestrator"])],
    ],
    "review-round": [
      ...tok(
        "--full",
        "--assets a.yaml",
        "--now t",
        "--catalog c.yaml",
        "--available p:m",
        "--selection s1",
        "--repo-dir .",
        "--run-id r1",
        "--forge-state fs.json",
        "--from-report rep.txt",
        "--self",
        "--text-only",
        "--brief",
        "--cap",
        "--close-and-redesign",
        "--base a",
        "--head b",
        "--delta-from c",
        "--rebase-from a..b",
        "--merge-from c..d",
        "--resolves r0",
        "--evidence unit:ok",
        "--dirty",
        "--reviewer p:m@high",
        "--implementer m1",
        "--report https://example.com/r",
        "--land",
        "--adapter github",
        "--target github.com/o/r#1",
        "--wait-checks",
        "--attestation att.json",
        "--ledger l.jsonl",
        "--idempotency-key k1",
      ),
      [pick(rng, ["--repo", "--repo-name"]), "org/repo"],
      ["--result", pick(rng, ["clean", "findings", "regression", "design-gap"])],
      ["--finding-class", pick(rng, ["security=1", "other", "follow-up=2"])],
      pick(rng, [
        ["--adjudicate"],
        ["--adjudicate", "f1=other"],
        ["--adjudicate=f2=other"],
        ["--adjudicate="],
      ]),
      ["--risk", pick(rng, ["low", "medium", "high"])],
      ["--merge-method", pick(rng, ["squash", "merge", "rebase"])],
    ],
    "land-check": [
      ...tok(
        "--full",
        "--assets a.yaml",
        "--now t",
        "--catalog c.yaml",
        "--plan",
        "--repo-name org/repo",
        "--available p:m",
        "--base a",
        "--head b",
        "--attestation att.json",
        "--adapter github",
        "--forge-state fs.json",
        "--target github.com/o/r#1",
        "--write-receipt w.json",
        "--receipt r.json",
        "--wait-checks",
        "--status",
        "--ledger l.jsonl",
        "--clear-followup f1",
        "--entry e1",
        "--idempotency-key k1",
      ),
      [pick(rng, ["--repo", "--repo-dir"]), pick(rng, [".", "./sub", "~/repo"])],
      ["--operation", pick(rng, ["queue", "merge"])],
      pick(rng, [
        ["--retry-removed"],
        ["--retry-removed", "evt"],
        ["--retry-removed=e"],
        ["--retry-removed="],
      ]),
      ["--queue-confirmation", pick(rng, ["pending", "not-admitted"])],
      ["--merge-method", pick(rng, ["squash", "merge", "rebase"])],
    ],
  };
}

function buildCase(rng: () => number, name: ParserName, injectBad: boolean) {
  const lead = rng() < 0.25 ? (rng() < 0.5 ? ["--harness", "t3"] : ["--harness=codex"]) : [];
  const argv = [...lead, name];
  const omitReq = injectBad && rng() < 0.25;
  if (!omitReq) {
    if (name === "scope") argv.push(...(rng() < 0.5 ? ["--base", "main"] : ["--base=main"]));
    else if (name === "review-round") argv.push("--ref", "PR-42");
    else argv.push("--ref", "PR-42", "--risk", pick(rng, ["low", "medium", "high"]));
  }
  const pool = flagPools(rng)[name];
  const seen = new Set<string>();
  const count = Math.floor(rng() * 6);
  for (let j = 0; j < count; j++) {
    const tokens = pick(rng, pool);
    const key = (tokens[0] ?? "").split("=")[0] ?? "";
    if (conflicts(name, key, seen)) continue;
    seen.add(key);
    argv.push(...tokens);
  }
  if (injectBad && !omitReq) {
    argv.push(
      ...pick(rng, [
        ...tok(
          "--bogus",
          "--",
          "-h",
          "extra",
          "--risk bogus",
          "--max-files nope",
          "--repo /no/such",
        ),
        ["--assets", "   "],
      ]),
    );
  }
  return { name, argv, expectValid: !injectBad };
}

void test("generated differential parity >= 3600 argvs with <5% defer on valid forms", () => {
  const rng = makeRng(0x617b7a02);
  const generated = (["scope", "review-round", "land-check"] as const).flatMap((name) =>
    Array.from({ length: 1200 }, (_, i) => buildCase(rng, name, i >= 1000)),
  );
  assert.ok(generated.length >= 3600);
  const oracle = runOracle(generated.map((g) => ({ argv: g.argv, cwd: work, home })));
  let validTotal = 0;
  let validDeferred = 0;
  for (const [i, g] of generated.entries()) {
    const outcome = checkRow(`gen[${i}] ${g.argv.join(" ")}`, g.name, g.argv, oracle[i], {
      cwd: work,
      home,
    });
    if (g.expectValid) {
      validTotal++;
      if (outcome === "defer") validDeferred++;
    }
  }
  assert.ok(validDeferred / validTotal < 0.05, `defer rate ${(validDeferred / validTotal) * 100}%`);
});
