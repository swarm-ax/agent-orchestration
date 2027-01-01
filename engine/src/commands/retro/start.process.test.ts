// `log --event retro --phase start` against the real orch.py: the same exit code, stdout, stderr and
// tree (the retro lock file and the ledger bytes included). The random claim and idempotency keys are
// masked. A `d` case defers and writes nothing. The last test races both writers on one ledger.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../../tooling/process-timeout.fixture.ts";
import { pythonRegex } from "../../parity/regex.ts";
import {
  build,
  c,
  checkCli,
  checkout,
  d,
  git,
  ledgerText,
  normalize,
  orch,
  play,
  reset,
  rx,
  tree,
  type Box,
  type Case,
} from "../ledger/harness.process.test.ts";

const NOW = "2026-01-10T12:00:00+00:00";
const start = (...extra: string[]): string[] => [
  "log",
  "--event",
  "retro",
  "--repo",
  "r",
  "--phase",
  "start",
  "--now",
  NOW,
  ...extra,
];
const due = (...extra: string[]): string[] => start("--if-due", ...extra);
const line = (fields: Record<string, unknown>): string =>
  JSON.stringify({ ts: "2026-01-09T00:00:00+00:00", repo: "r", ...fields }) + "\n";
const friction = (severity = "P3", more: Record<string, unknown> = {}): string =>
  line({ event: "friction", severity, ...more });
const three = friction() + friction() + friction();
const opened = (ts: string, claim = "one"): string =>
  line({ ts, event: "retro", phase: "start", claim });
const closed = (ts: string, claim = "one", more: Record<string, unknown> = {}): string =>
  line({ ts, event: "retro", claim, ...more });
const filing = (rows: number[], more: Record<string, unknown> = {}): string =>
  line({ event: "filing", ref: "G1", rows, ...more });
const ledger = (...lines: string[]): Partial<Case> => ({
  home: { "ledger.jsonl": lines.join("") },
});
const withAssets = (assets: string, ...lines: string[]): Partial<Case> => ({
  home: { "assets.yaml": assets, "ledger.jsonl": lines.join("") },
});
const prefs = (body: string): string => `preferences:\n${body}`;
const retro = (body: string): string => prefs(`  retro:\n${body}`);
const UPSTREAM = prefs("  retro:\n    upstream_auto:\n      - Owner/skill\n");
/** A checkout whose `origin` names it. */
const policed =
  (name: string) =>
  (box: Box): void => {
    checkout(box);
    git(box, "remote", "add", "origin", `https://github.com/t/${name}`);
  };
const policy = (settings: string, name = "r", ...lines: string[]): Partial<Case> => ({
  setup: policed(name),
  work: { "AGENTS.md": `## Orchestration\n\n${settings}\n` },
  ...ledger(...lines),
});

const recent = opened("2026-01-10T07:00:00+00:00");
for (const value of [null, 123, true, [], {}]) {
  const label = JSON.stringify(value);
  await checkCli(
    d(
      `invalid cap exemption ${label}`,
      [start()],
      policy(`- Retro: {"cap_exempt_severity":${label}}`),
    ),
    { pythonExit: 0 },
  );
}
for (const severity of [undefined, null, 123, true, [], {}]) {
  const label = severity === undefined ? "missing" : JSON.stringify(severity);
  await checkCli(c(`non-urgent severity ${label}`, [due()], ledger(friction("P0", { severity }))), {
    pythonExit: 0,
  });
}
const cases: Case[] = [
  c("an empty ledger opens a retro", [start()], { has: rx`"phase":"start","claim":"` }),
  c("only the retro message shortens a long name", [
    start().map((part) => (part === "r" ? "r".repeat(81) : part)),
  ]),
  c("a second start finds it running", [start(), start()]),
  c("a ledger of friction opens a retro", [start()], ledger(three)),
  c("a live start is running", [start()], ledger(recent)),
  c("a naive start time", [start()], ledger(opened("2026-01-10T07:00:00"))),
  c("a Z start time", [start()], ledger(opened("2026-01-10T07:00:00Z"))),
  c("a start with an offset", [start()], ledger(opened("2026-01-10T02:00:00-05:00"))),
  c("a start in the future is running", [start()], ledger(opened("2026-02-01T00:00:00+00:00"))),
  c("a stale start is replaced", [start()], ledger(opened("2026-01-10T06:00:00+00:00"))),
  c("a start of another repo", [start()], ledger(recent.replace('"repo":"r"', '"repo":"s"'))),
  c("not due with two rows", [due()], ledger(friction(), friction())),
  c("due with three rows", [due()], ledger(three)),
  c("due with one P1", [due()], ledger(friction("P1"))),
  c("a P2 is not urgent", [due()], ledger(friction("P2"))),
  c("signature rows do not count", [due()], ledger(three.replaceAll("}\n", ',"signature":"x"}\n'))),
  c("an empty signature counts", [due()], ledger(three.replaceAll("}\n", ',"signature":""}\n'))),
  c(
    "a closed retro clears the rows",
    [due()],
    ledger(three, opened("2026-01-09T01:00:00+00:00"), closed("2026-01-09T02:00:00+00:00")),
  ),
  c(
    "a close keeps deferred rows",
    [due()],
    ledger(
      three,
      opened("2026-01-09T01:00:00+00:00"),
      closed("2026-01-09T02:00:00+00:00", "one", { deferred: [1, 2, 3] }),
    ),
  ),
  c(
    "rows after the start survive its close",
    [due()],
    ledger(opened("2026-01-09T01:00:00+00:00"), three, closed("2026-01-09T02:00:00+00:00")),
  ),
  c("a close without a claim or start clears", [due()], ledger(three, line({ event: "retro" }))),
  c(
    "a close of another claim is ignored",
    [due()],
    ledger(three, opened("2026-01-09T01:00:00+00:00"), closed("2026-01-09T02:00:00+00:00", "two")),
  ),
  c(
    "a self-alias preserves the policy minimum gap",
    [due().map((part) => (part === "r" ? "WT-self" : part))],
    {
      ...policy('- Retro: {"min_gap_hours": 100}', "WT-self"),
      ...withAssets(
        prefs("  ledger:\n    repo_aliases:\n      WT-self: WT-self\n"),
        (
          opened("2026-01-09T23:00:00+00:00") +
          closed("2026-01-10T00:00:00+00:00") +
          three
        ).replaceAll('"repo":"r"', '"repo":"WT-self"'),
      ),
    },
  ),
  c(
    "the minimum gap holds",
    [due()],
    ledger(
      closed("2026-01-10T08:00:00+00:00"),
      opened("2026-01-10T08:00:00+00:00"),
      closed("2026-01-10T09:00:00+00:00"),
      three,
    ),
  ),
  c(
    "the gap holds on a stale start's offset",
    [due()],
    withAssets(retro("    min_gap_hours: 48\n"), opened("2026-01-09T08:30:00+05:30"), three),
  ),
  c(
    "an urgent row passes the gap",
    [due()],
    ledger(
      opened("2026-01-10T01:00:00+00:00"),
      closed("2026-01-10T02:00:00+00:00"),
      friction("P0"),
    ),
  ),
  c(
    "a zero gap",
    [due()],
    withAssets(
      retro("    min_gap_hours: 0\n"),
      opened("2026-01-10T07:00:00+00:00"),
      closed("2026-01-10T08:00:00+00:00"),
      three,
    ),
  ),
  c("bypass off", [due()], withAssets(retro("    bypass_severity: off\n"), friction("P0"))),
  c("bypass low", [due()], withAssets(retro("    bypass_severity: low\n"), friction("P3"))),
  c("a filed group holds its rows", [due()], ledger(three, filing([1], { issue: "#4" }))),
  c(
    "a closed issue frees them",
    [due("--closed-issue", "#4", "--closed-issue=#5")],
    ledger(three, filing([1], { issue: "#4" })),
  ),
  c("a released filing", [due()], ledger(three, filing([1], { issue: "#4", released: true }))),
  c(
    "a fresh reservation holds",
    [due()],
    ledger(three, filing([1], { ts: "2026-01-10T11:00:00+00:00" })),
  ),
  c("an old reservation does not", [due()], ledger(three, filing([1]))),
  c(
    "a later filing replaces",
    [due()],
    ledger(three, filing([1], { issue: "#4" }), filing([], { issue: "#4" })),
  ),
  c(
    "routed friction counts for the upstream",
    [["log", "--event", "retro", "--repo", "skill", "--phase", "start", "--if-due", "--now", NOW]],
    withAssets(UPSTREAM, three.replaceAll("}\n", ',"component":"skill:skill"}\n')),
  ),
  c(
    "routed friction leaves the consumer",
    [due()],
    withAssets(UPSTREAM, three.replaceAll("}\n", ',"component":"skill:skill"}\n')),
  ),
  c(
    "an aliased repository",
    [due()],
    withAssets(
      prefs("  ledger:\n    repo_aliases:\n      r: s\n"),
      three.replaceAll('"repo":"r"', '"repo":"s"'),
    ),
  ),
  c("an archived segment is read", [due()], {
    home: { "ledger.jsonl.archive-0000000000000001": three, "ledger.jsonl": "" },
  }),
  c(
    "a rotation at the retro row",
    [start()],
    withAssets(prefs("  ledger:\n    rotate_bytes: 10\n"), three),
  ),
  c("lines that are not rows count", [due(), start()], ledger("junk\n\n", three)),
  c(
    "the policy sets the gap",
    [due()],
    policy(
      '- Retro: {"min_gap_hours": 0}',
      "r",
      opened("2026-01-10T07:00:00+00:00"),
      closed("2026-01-10T08:00:00+00:00"),
      three,
    ),
  ),
  c(
    "the policy of another repository is not read",
    [due()],
    policy(
      '- Retro: {"min_gap_hours": 0}',
      "other",
      opened("2026-01-10T07:00:00+00:00"),
      closed("2026-01-10T08:00:00+00:00"),
      three,
    ),
  ),
  c("a policy with no Retro", [start()], policy("- Land: queue")),
  c("an existing lock file", [start()], { home: { "ledger.jsonl.retro.lock.sqlite": "" } }),
  d("a close with no claim", [["log", "--event", "retro", "--repo", "r", "--now", NOW]]),
  d("deferred rows at start", [start("--defer-rows", "1")]),
  d("a closed issue without --if-due", [start("--closed-issue", "#1")]),
  d("--if-due without a phase", [["log", "--event", "retro", "--repo", "r", "--if-due"]]),
  d("a repo dir", [start("--repo-dir", ".")]),
  d(
    "a routed alias with outer spaces",
    [due()],
    withAssets(`${UPSTREAM}  ledger:\n    repo_aliases:\n      " skill ": r\n`),
  ),
  d(
    "a routed alias with a trailing backslash",
    [due()],
    withAssets(`${UPSTREAM}  ledger:\n    repo_aliases:\n      'skill\\': r\n`),
  ),
  d("a closed issue between a flag and its value", [
    [
      "log",
      "--event",
      "retro",
      "--phase",
      "start",
      "--if-due",
      "--repo",
      "--closed-issue",
      "x",
      "r",
    ],
  ]),
  d("an unknown flag", [start("--full")]),
  d("a rollup", [start()], { home: { "ledger.jsonl.rollup": "{}" } }),
  d("a start time only Python parses", [start()], ledger(opened("2026-01-10"))),
  d(
    "a numeric claim",
    [due()],
    ledger(opened("2026-01-09T01:00:00+00:00"), line({ event: "retro", claim: 1 })),
  ),
  d("an invalid gap preference", [start()], withAssets(retro('    min_gap_hours: "6"\n'))),
  d("a float gap preference", [start()], withAssets(retro("    min_gap_hours: 6.0\n"))),
  d(
    "a harness overlay of retro",
    [start()],
    withAssets(
      "harnesses:\n  claude-code:\n    preferences:\n      retro:\n        min_gap_hours: 1\n",
    ),
  ),
  d("an invalid Retro policy value", [start()], policy('- Retro: {"min_gap_hours": -1}')),
  d("an unknown Retro policy key", [start()], policy('- Retro: {"nope": 1}')),
  d("a policy with errors", [start()], policy("- Nonsense: 1")),
];

const CLAIM = pythonRegex(String.raw`("claim":"|--claim )[0-9a-f]{32}`, "g");
const masked = (text: string): string => text.replaceAll(CLAIM, "$1<claim>");
const mask = (run: ReturnType<typeof play>) => ({
  results: run.results.map((r) => ({ ...r, stdout: masked(r.stdout) })),
  files: Object.fromEntries(
    Object.entries(normalize(run.files)).map(([name, text]) => [name, masked(text)]),
  ),
});

for (const spec of cases) {
  await test(spec.name, () => {
    const base = mkdtempSync(join(tmpdir(), "retro-start-"));
    const box = join(base, "box");
    try {
      const port = play(spec, box, true);
      if (spec.defers === true) {
        assert.ok(
          port.results.every((outcome) => outcome.stdout === "defer"),
          JSON.stringify(port.results),
        );
        build(spec, box);
        assert.deepEqual(tree(box), port.files, "a defer must not write");
        return;
      }
      const python = play(spec, box, false);
      assert.deepEqual(mask(port), mask(python));
      if (spec.name.includes("self-alias"))
        assert.equal(python.results[0]?.stdout.includes("hold retro until"), true);
      if (spec.has !== undefined) assert.match(ledgerText(python.files), spec.has);
    } finally {
      reset(box);
      rmSync(base, { recursive: true, force: true });
    }
  });
}

void test("engine and Python starts race beside Python friction writers: one retro opens", async () => {
  const base = mkdtempSync(join(tmpdir(), "retro-race-"));
  try {
    const box = build(c("race", [], ledger(three)), join(base, "box"));
    const env = {
      PATH: process.env.PATH ?? "",
      HOME: box.home,
      AGENT_ORCHESTRATION_ASSETS: box.assets,
      _AO_HANDED_OFF: "1",
    };
    const entry = new URL("../ledger/entry.ts", import.meta.url).href;
    const script = `const { runLedgerMutation } = await import(${JSON.stringify(entry)});
      const env = process.env;
      const r = runLedgerMutation("log", process.argv.slice(1), { cwd: process.cwd(),
        assetsPath: env.AGENT_ORCHESTRATION_ASSETS, env, skillVersion: "1.0.0" });
      if (r.status !== "handled") { process.stdout.write("defer " + r.reason); process.exit(3); }
      process.stdout.write(r.stdout);`;
    const run = (file: string, args: string[]) =>
      new Promise<string>((resolve, reject) => {
        const child = spawn(file, args, { cwd: box.work, env, timeout: PROCESS_HANG_TIMEOUT_MS });
        let out = "";
        child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()));
        child.stderr.on("data", (chunk: Buffer) => (out += chunk.toString()));
        child.on("error", reject);
        child.on("close", (code) => resolve(code === 0 ? out : `exit ${code}: ${out}`));
      });
    const python = (args: string[]) => run(orch.file, [...orch.lead, ...args]);
    const note = ["log", "--event", "friction", "--repo", "r", "--ref", "x", "--note", "slow"];
    const argv = start().slice(0, -2);
    const starts = [0, 1, 2, 3].flatMap(() => [
      run(process.execPath, ["--input-type=module", "-e", script, "--", ...argv.slice(1)]),
      python(argv),
    ]);
    const writers = Array.from({ length: 8 }, () => python(note));
    const outputs = await Promise.all(starts);
    for (const out of await Promise.all(writers))
      assert.ok(out.includes("ok: logged friction"), out);
    const openings = outputs.filter((out) => out.includes("action: run retro for r;"));
    assert.equal(openings.length, 1, outputs.join(""));
    assert.equal(
      outputs.filter((out) => out.includes("action: retro already running")).length,
      7,
      outputs.join(""),
    );
    const rows = readFileSync(join(box.home, "ledger.jsonl"), "utf8")
      .split("\n")
      .filter((row) => row !== "")
      .map((row) => JSON.parse(row) as { event: string });
    assert.equal(rows.length, 3 + 8 + 1);
    assert.equal(rows.filter((row) => row.event === "retro").length, 1);
  } finally {
    reset(join(base, "box"));
    rmSync(base, { recursive: true, force: true });
  }
});
