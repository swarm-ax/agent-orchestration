import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import test, { after } from "node:test";

import {
  loadArchiveSummary,
  persistArchiveSummaries,
  type LedgerSummarySpec,
} from "../../src/host/ledger-cache.ts";
import type { Run } from "../../src/slice-router/host-shape/tree.ts";
import { differs, hideSource, prepareHost, setUp, type Engine } from "./must-native-host.ts";
import {
  check,
  normalizeHistoryModelsDrift,
  readGaps,
  readRows,
  type Gap,
  type Row,
} from "./must-native.ts";

const dir = mkdtempSync(join(tmpdir(), "must-native-test-"));
after(() => rmSync(dir, { recursive: true, force: true }));

/** A stand-in for the native binary: `cases` is the body of a `case "$1" in` block. */
function binary(name: string, cases: string): string {
  const path = join(dir, name);
  writeFileSync(path, `#!/bin/sh\ncase "$1" in\n${cases}\nesac\n`);
  chmodSync(path, 0o755);
  return path;
}

/** The stand-in as the Node side too: it prints the same, so the comparison passes. */
const same = (path: string): Engine => ({ file: path, lead: [] });

const fallsBack = 'exec python3 -I "$AO_PYTHON_CLI" "$@"';
const native = binary(
  "native",
  `policy) echo answered ;;\nreport) echo "error: refused" >&2; exit 2 ;;\n*) ${fallsBack} ;;`,
);
const rows: Row[] = [
  { args: ["policy"], expect: "handled", stage: 1 },
  { args: ["report"], expect: "handled: refusal", stage: 3 },
  { args: ["usage"], expect: "deferred: needs Python", stage: 3 },
  { args: ["rebalance"], expect: "retired" },
];
const gap = (args: string[]): Gap => ({ args, reason: "test", owner: "test" });

void test("a binary that answers every handled row passes, and deferred rows are not run", () => {
  assert.deepEqual(check(native, rows, [], same(native)), []);
});

void test("explicit handled exit codes require an exact match and never accept fallback", () => {
  const row: Row = { args: ["land-check"], expect: "handled", exitCode: 3 };
  const hold = binary("hold", "land-check) exit 3 ;;");
  const success = binary("success", "land-check) exit 0 ;;");
  assert.deepEqual(check(hold, [row], [], same(hold)), []);
  assert.match(check(success, [row], [], same(success))[0] ?? "", /binary error: exit 0, not 3/u);
  const fallback = check(native, [{ ...row, exitCode: 97 }], [], same(native));
  assert.match(fallback[0] ?? "", /fell to Python \(exit 97\)/u);
});

void test("musl smoke selects one row per command and checks only selected gaps", () => {
  const smokeRows: Row[] = [
    { args: ["policy", "deferred"], expect: "deferred: needs Python", launcher: true },
    { args: ["policy", "refused"], expect: "handled: refusal" },
    { args: ["policy", "chosen"], expect: "handled" },
    { args: ["policy", "skipped"], expect: "handled" },
    ...rows.slice(1),
  ];
  const smoke = binary(
    "smoke",
    `policy) [ "$2" = chosen ] || exit 3 ;;
report) echo 'error: refused' >&2; exit 2 ;;
rebalance) exit 0 ;;
*) exit 3 ;;`,
  );
  const gaps = [gap(["policy", "chosen"]), gap(["policy", "skipped"]), gap(["report"])];
  assert.deepEqual(check(smoke, smokeRows, gaps, same(smoke), { muslSmoke: true }), [
    "rebalance: a retired row did not reach the Python stub (exit 97)",
    "policy chosen: answers natively now; remove it from src/slice-router/host-shape/native-gaps.json",
    "report: answers natively now; remove it from src/slice-router/host-shape/native-gaps.json",
  ]);
});

void test("musl smoke accepts unwrapped execution and keeps release and ledger probes", () => {
  const fallback = binary("smoke-fallback", `*) ${fallsBack} ;;`);
  const cli = join(import.meta.dirname, "must-native.ts");
  const args = [cli, fallback, "--no-hide-source", "--musl-smoke"];
  const smoke = spawnSync(process.execPath, args, { encoding: "utf8" });
  assert.equal(smoke.status, 1, smoke.stderr);
  assert.match(smoke.stdout, /^snapshot: shell launcher: fell to Python \(exit 97\)$/mu);
  assert.match(smoke.stdout, /^snapshot: direct Python entry: fell to Python \(exit 97\)$/mu);
  assert.match(
    smoke.stdout,
    /^AO_LEDGER_CACHE=0 history --compare .*unexpected output or exit 97$/mu,
  );
  assert.doesNotMatch(smoke.stdout, /not a handled row of must-answer\.json/u);
  const conflict = spawnSync(process.execPath, [...args, "--row", '["policy"]'], {
    encoding: "utf8",
  });
  assert.equal(conflict.status, 2);
  assert.match(conflict.stderr, /usage: .*--musl-smoke/u);
});

void test("defer exit 5 is a handled gate verdict", () => {
  const verdict = binary("defer-verdict", "defer) echo 'action: dispatch now'; exit 5 ;;");
  assert.deepEqual(check(verdict, [{ args: ["defer"], expect: "handled" }], [], same(verdict)), []);
});

void test("retro-check --landing-lane exit 3 is a handled hold verdict", () => {
  const verdict = binary(
    "retro-landing-verdict",
    "retro-check) echo 'action: hold landing'; exit 3 ;;",
  );
  assert.deepEqual(
    check(
      verdict,
      [
        {
          args: [
            "retro-check",
            "--repo",
            "orchard",
            "--landing-lane",
            "reviewed-pr",
            "--base",
            "{base}",
            "--head",
            "{head}",
          ],
          expect: "handled",
        },
      ],
      [],
      same(verdict),
    ),
    [],
  );
});

void test("an unlisted row that falls to Python is named with its repeat command", () => {
  const partial = binary("partial", `policy) echo answered ;;\n*) ${fallsBack} ;;`);
  const [problem = "", ...rest] = check(partial, rows, [], same(partial));
  assert.deepEqual(rest, []);
  assert.match(problem, /^report \[handled: refusal, stage 3\]: fell to Python \(exit 97\)/u);
  assert.match(
    problem,
    /repeat: cd engine && node tooling\/parity\/must-native\.ts .* --row '\["report"\]'/u,
  );
  assert.deepEqual(check(partial, rows, [gap(["report"])], same(partial)), []);
});

void test("a crash or an exit code the row's kind does not allow is a binary error", () => {
  const broken = binary(
    "broken",
    `policy) echo "TypeError: x" >&2; exit 1 ;;\nreport) exit 0 ;;\n*) ${fallsBack} ;;`,
  );
  const [policy = "", report = "", ...rest] = check(broken, rows, [], same(broken));
  assert.deepEqual(rest, []);
  assert.match(policy, /^policy .*: binary error: exit 1, not 0\n  stderr: TypeError: x/u);
  assert.match(report, /^report .*: binary error: exit 0, not 1 or 2/u);
  const crash = binary("crash", `policy) kill -SEGV $$ ;;\nreport) exit 2 ;;\n*) ${fallsBack} ;;`);
  const [killed = "", ...others] = check(crash, rows, [], same(crash));
  assert.deepEqual(others, []);
  assert.match(killed, /^policy .*: binary error: killed by SIGSEGV/u);
});

void test("a refusal row that prints more than refusal lines is a binary error", () => {
  const noisy = binary(
    "noisy",
    `policy) echo answered ;;\nreport) printf 'TypeError: x\\n    at run\\n' >&2; exit 2 ;;\n*) ${fallsBack} ;;`,
  );
  const [report = "", ...rest] = check(noisy, rows, [], same(noisy));
  assert.deepEqual(rest, []);
  assert.match(report, /^report .*: binary error: exit 2 with lines a refusal does not print\n/u);
  assert.match(report, /\n {2}stderr: TypeError: x ~ {5}at run\n/u);
});

void test("a refusal or handled row that trips the write guard fails", () => {
  const guarded = binary(
    "guarded",
    [
      `policy) printf 'error: engine failed after writing /tmp/p.md; skipped Python fallback\\naction: run cat /tmp/p.md\\n' >&2; exit 1 ;;`,
      `report) printf 'error: engine failed after writing /tmp/l.jsonl; skipped Python fallback\\naction: run tail -n 5 /tmp/l.jsonl\\n' >&2; exit 1 ;;`,
      `*) ${fallsBack} ;;`,
    ].join("\n"),
  );
  const [policy = "", report = "", ...rest] = check(guarded, rows, [], same(guarded));
  assert.deepEqual(rest, []);
  assert.match(policy, /^policy .*: write guard tripped \(deferred after write\)\n/u);
  assert.match(report, /^report .*: write guard tripped \(deferred after write\)\n/u);
});

void test("argparse's refusal of words no subcommand takes is a refusal", () => {
  const usage = "usage: orch.py [-h] <command> ...";
  const words = binary(
    "words",
    `policy) echo answered ;;\nreport) printf '${usage}\\norch.py: error: unrecognized arguments: x\\n' >&2; exit 2 ;;\n*) ${fallsBack} ;;`,
  );
  assert.deepEqual(check(words, rows, [], same(words)), []);
});

void test("a listed row stays listed only while it falls to Python", () => {
  const changed = binary(
    "changed",
    `policy) kill -SEGV $$ ;;\nreport) exit 3 ;;\n*) ${fallsBack} ;;`,
  );
  const listed = [gap(["policy"]), gap(["report"])];
  const [policy = "", report = "", ...rest] = check(changed, rows, listed, same(changed));
  assert.deepEqual(rest, []);
  const only =
    "src/slice-router/host-shape/native-gaps.json lists it, but only for a fall to Python \\(exit 97\\)";
  assert.match(
    policy,
    new RegExp(`^policy .*: binary error: killed by SIGSEGV\n.*\n.*\n  ${only}`, "u"),
  );
  assert.match(
    report,
    new RegExp(`^report .*: binary error: exit 3, not 1 or 2\n.*\n.*\n  ${only}`, "u"),
  );
  const falls = binary("falls", `report) exit 2 ;;\n*) ${fallsBack} ;;`);
  assert.deepEqual(check(falls, rows, [gap(["policy"])], same(falls)), []);
});

void test("a listed row that answers, and a listed row that is not handled, must leave the list", () => {
  const problems = check(native, rows, [gap(["policy"]), gap(["usage"])], same(native));
  assert.deepEqual(problems, [
    "policy: answers natively now; remove it from src/slice-router/host-shape/native-gaps.json",
    "usage: not a handled row of must-answer.json; remove it from src/slice-router/host-shape/native-gaps.json",
  ]);
});

void test("a binary that never reaches the Python stub fails on the retired row", () => {
  const blind = binary("blind", "report) exit 2 ;;\n*) echo answered ;;");
  assert.deepEqual(check(blind, rows, [], same(blind)), [
    "rebalance: a retired row did not reach the Python stub (exit 97)",
  ]);
});

void test("every listed gap names a handled row once, with a reason and an owner", () => {
  const handled = new Set(
    readRows()
      .filter((row) => row.expect.startsWith("handled"))
      .map((row) => JSON.stringify(row.args)),
  );
  const listed = readGaps().map((entry) => JSON.stringify(entry.args));
  assert.equal(new Set(listed).size, listed.length, "a row is listed twice");
  for (const entry of readGaps()) {
    assert.ok(handled.has(JSON.stringify(entry.args)), `${entry.args.join(" ")} is not handled`);
    assert.ok(entry.reason.trim() !== "" && entry.owner.trim() !== "", entry.args.join(" "));
  }
});

void test("a binary that prints another value than Node fails with exit 0 on both sides", () => {
  // The scriptc#5798 shape: the same exit code, a wrong number in stdout (Node 5.16, binary 4).
  const wrong = binary("wrong", `policy) echo "total 4" ;;\nreport) exit 2 ;;\n*) ${fallsBack} ;;`);
  const right = binary(
    "right",
    `policy) echo "total 5.16" ;;\nreport) exit 2 ;;\n*) ${fallsBack} ;;`,
  );
  const [problem = "", ...rest] = check(wrong, rows, [], same(right));
  assert.deepEqual(rest, []);
  assert.match(
    problem,
    /^policy .*: differs from Node: stdout line 1: binary "total 4" vs node "total 5\.16"\n/u,
  );
  assert.match(problem, /see vercel-labs\/scriptc#5798/u);
  assert.deepEqual(check(right, rows, [], same(right)), []);
});

void test("the comparison names the first difference in exit code, streams or written files", () => {
  const run = (code: number, stdout: string, stderr = "", files = {}): Run => ({
    outcome: { code, stdout, stderr },
    files,
    ran: { start: 0, end: 0, input: "" },
  });
  const base = run(0, "a\n5.16\n");
  assert.equal(differs(base, run(0, "a\n5.16\n")), undefined);
  assert.equal(differs(base, run(0, "a\n4\n")), 'stdout line 2: binary "5.16" vs node "4"');
  assert.equal(differs(base, run(0, "a\n5.16\nb\n")), 'stdout line 3: binary "" vs node "b"');
  assert.equal(differs(base, run(1, "a\n5.16\n")), "exit 0 (binary) vs 1 (node)");
  assert.equal(
    differs(base, run(0, "a\n5.16\n", "warn")),
    'stderr line 1: binary "" vs node "warn"',
  );
  assert.equal(
    differs(
      run(0, "", "", { "box/out": "file 600 4" }),
      run(0, "", "", { "box/out": "file 600 5.16" }),
    ),
    "written file box/out differs",
  );
});

void test("board JSON keeps the plan mtime across runs on adjacent seconds", (t) => {
  const { root, env } = setUp();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const host = prepareHost(root, env.PATH);
  const cli = {
    file: process.execPath,
    lead: [join(import.meta.dirname, "../../src/cli.ts")],
  };
  const args = [
    "board",
    "--json",
    "--assets",
    "{box}/home/board-json/assets.yaml",
    "--now",
    "2026-12-01T03:30:00Z",
  ];
  let now = Date.parse("2026-12-27T17:14:32.999Z");
  t.mock.method(Date, "now", () => now);
  const first = host(cli, args, env).run;
  now++;
  const reference = host(cli, args, env).run;
  assert.equal(reference.ran.start - first.ran.start, 1000);
  assert.equal(first.outcome.code, 0, first.outcome.stderr);
  const timestamp = '"last_updated_at":"2026-12-01T00:00:00+00:00"';
  assert.ok(first.outcome.stdout.includes(timestamp), first.outcome.stdout);
  assert.equal(differs(first, reference), undefined);
  const mismatches = [
    ['"needs_owner":1', '"needs_owner":2'],
    [timestamp, '"last_updated_at":"invalid"'],
  ] as const;
  for (const [before, replacement] of mismatches) {
    const stdout = reference.outcome.stdout.replace(before, replacement);
    assert.notEqual(stdout, reference.outcome.stdout);
    const wrong = { ...reference, outcome: { ...reference.outcome, stdout } };
    assert.match(differs(first, wrong) ?? "", /^stdout line 1:/u);
  }
});

void test("restored fixture archives stay too fresh for the ledger summary cache", (t) => {
  const { root, env } = setUp();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const host = prepareHost(root, env.PATH);
  const archive = join(
    env.HOME,
    ".config/agent-orchestration/ledger.jsonl.archive-0000000000000001",
  );
  const engine = same(binary("archive-noop", "select) exit 0 ;;"));
  const spec: LedgerSummarySpec = { strict: true, keptEvents: [], unrankedEvents: [] };

  for (const delay of [0n, 3_000_000_000n]) {
    host(engine, ["select"], env);
    const { ctimeNs } = statSync(archive, { bigint: true });
    const clock = { nowNs: () => ctimeNs + delay };
    const { pending } = loadArchiveSummary(archive, spec, env, clock);
    assert.ok(pending);
    assert.equal(persistArchiveSummaries([pending], env, clock), 0);
    assert.equal(existsSync(join(env.HOME, ".cache")), false);
  }
});

void test("a row Node itself defers is a problem even when the binary and Python agree", () => {
  // Node leaves usage help to argparse.
  const real = spawnSync("python3", ["-c", "import sys; print(sys.executable)"], {
    encoding: "utf8",
  }).stdout.trim();
  const orch = new URL("../../../skills/agent-orchestration/scripts/orch.py", import.meta.url);
  const python = binary("python", `*) _AO_HANDED_OFF=1 exec ${real} -I ${orch.pathname} "$@" ;;`);
  const help: Row = { args: ["usage", "--help"], expect: "handled", stage: 2 };
  const [problem = "", ...rest] = check(python, [help], []);
  assert.deepEqual(rest, []);
  assert.match(problem, /^usage --help .*: differs from Node: exit 0 \(binary\) vs 97 \(node\): /u);
  assert.match(problem, /Node fell to Python, so there is no reference answer/u);
});

void test("a file only one engine wrote fails, whatever its name", () => {
  const cache = '"$HOME/.config/agent-orchestration/ledger.jsonl.calibration.selection-cache.json"';
  const wrote = binary(
    "wrote",
    `policy) echo answered; echo '{"weight":4}' > ${cache} ;;\n*) ${fallsBack} ;;`,
  );
  const [problem = "", ...rest] = check(wrote, rows.slice(0, 1), [], same(native));
  assert.deepEqual(rest, []);
  assert.match(
    problem,
    /^policy .*: differs from Node: written file .*selection-cache\.json differs\n/u,
  );
});

void test("released rows use the installed launcher and verify deliberate Python fallbacks", () => {
  const installed = binary(
    "released",
    `snapshot) [ "$_AO_RELEASED" = 1 ] && [ -z "$AO_ENGINE$AO_BIN_PATH" ] && echo released ;;
log) ${fallsBack} ;;`,
  );
  const releaseRows: Row[] = [
    { args: ["snapshot"], expect: "handled", launcher: true },
    { args: ["log"], expect: "deferred: flag needs argparse", launcher: true },
  ];
  assert.deepEqual(check(installed, releaseRows, [], same(installed)), []);
  const unexpectedFallback = binary("unexpected-fallback", `snapshot) ${fallsBack} ;;`);
  const [routingProblem] = check(unexpectedFallback, releaseRows.slice(0, 1), [], same(installed));
  assert.match(routingProblem ?? "", /fell to Python \(exit 97\)/u);
  assert.match(
    routingProblem ?? "",
    /RELEASED in orch-launcher\.sh.*update the row in must-answer\.json/u,
  );
  const writesThenDefers = binary("writes-before-defer", `log) touch unwanted; ${fallsBack} ;;`);
  const [problem] = check(writesThenDefers, releaseRows.slice(1), [], same(installed));
  assert.match(problem ?? "", /Python fallback changed the host/u);
});

void test("the sandbox hides the checkout and runs the requested entry point", () => {
  const boxed = hideSource({ file: "candidate", lead: ["--example"] }, dir);
  const mask = boxed.lead.lastIndexOf("--tmpfs");
  assert.equal(boxed.file, "bwrap");
  assert.ok(mask >= 0);
  assert.deepEqual(boxed.lead.slice(mask + 1), [
    join(import.meta.dirname, "../../.."),
    "--",
    "candidate",
    "--example",
  ]);
});

void test("the sandbox gives a cache under /tmp a trusted parent before binding it", () => {
  const root = "/tmp/fixture";
  const boxed = hideSource({ file: "candidate", lead: [] }, root);
  const bind = boxed.lead.indexOf("--bind");
  assert.ok(bind >= 2);
  assert.deepEqual(boxed.lead.slice(bind - 2, bind + 3), ["--tmpfs", "/tmp", "--bind", root, root]);
});

void test("history --models --json masks n_eff drift within 1e-4 only without --now", () => {
  const run = (stdout: string): Run => ({
    outcome: { code: 0, stdout, stderr: "" },
    files: {},
    ran: { start: 0, end: 0, input: "" },
  });
  const line = (nEff: string, recorded = 0): string =>
    `{"strata": [{"n": 0, "n_eff": ${nEff}, "recorded": ${recorded}}]}\n`;
  const args = ["history", "--models", "--json"];

  const small = normalizeHistoryModelsDrift(
    run(line("0.2660672373010589")),
    run(line("0.26606722008248357")),
    args,
  );
  assert.equal(differs(small.native, small.reference), undefined);

  const large = normalizeHistoryModelsDrift(
    run(line("0.2662672373010589")),
    run(line("0.26606722008248357")),
    args,
  );
  assert.match(differs(large.native, large.reference) ?? "", /^stdout line 1:/u);

  const otherField = normalizeHistoryModelsDrift(
    run(line("0.2660672373010589", 1)),
    run(line("0.26606722008248357", 0)),
    args,
  );
  assert.match(differs(otherField.native, otherField.reference) ?? "", /^stdout line 1:/u);

  const pinned = normalizeHistoryModelsDrift(
    run(line("0.2660672373010589")),
    run(line("0.26606722008248357")),
    [...args, "--now", "2026-12-01T03:30:00Z"],
  );
  assert.match(differs(pinned.native, pinned.reference) ?? "", /^stdout line 1:/u);

  const pinnedEquals = normalizeHistoryModelsDrift(
    run(line("0.2660672373010589")),
    run(line("0.26606722008248357")),
    [...args, "--now=2026-12-01T03:30:00Z"],
  );
  assert.match(differs(pinnedEquals.native, pinnedEquals.reference) ?? "", /^stdout line 1:/u);

  const spaced = normalizeHistoryModelsDrift(
    run('{"strata": [{"n": 0, "n_eff":  0.2660672373010589, "recorded": 0}]}\n'),
    run(line("0.26606722008248357")),
    args,
  );
  assert.match(differs(spaced.native, spaced.reference) ?? "", /^stdout line 1:/u);
});

void test("sandbox setup gives launcher fixtures a trusted parent regardless of TMPDIR", (t) => {
  if (process.platform !== "linux") return t.skip("the launcher sandbox uses Linux namespaces");
  const outside = "/var/tmp";
  const previous = process.env.TMPDIR;
  process.env.TMPDIR = outside;
  t.after(() => {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
  });
  const { root } = setUp(hideSource);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.match(root, /^\/tmp\/must-native-/u);
});
