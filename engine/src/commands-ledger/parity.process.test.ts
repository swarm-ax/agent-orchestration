import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { guardDefer } from "../../tooling/parity/write-guard.ts";
import { LEDGER_COMMANDS, runLedgerCommand } from "./entry.ts";
import { assertNativeRefusal } from "./report-refusal-harness.test.ts";

// Differential parity: every case runs the real orch.py in a throwaway HOME and the TS port on the
// same files. `handled` cases must match stdout, stderr and exit code byte for byte and leave the
// sandbox untouched; `defer` cases must hand over to Python (the port refuses to guess).
const root = new URL("../../../", import.meta.url).pathname;
const oracle = process.env.ORCH_BIN ?? "";
const orch =
  oracle !== ""
    ? { file: oracle, lead: [] as string[] }
    : { file: "python3", lead: [join(root, "skills/agent-orchestration/scripts/orch.py")] };

type Case = {
  name: string;
  /** The command followed by its arguments. */
  args: string[];
  /** Files below the working directory. */
  files?: Record<string, string>;
  /** Files below the assets directory (`assets.yaml`, `plans/…`, `ledger.jsonl`). */
  home?: Record<string, string>;
  /** Symbolic links: path -> target, below the working or assets directory. */
  links?: { home?: Record<string, string>; work?: Record<string, string> };
  /** assets.yaml location below the assets directory (default `assets.yaml`). */
  assetsAt?: string;
  /** Run inside this repository's checkout instead of the empty working directory. */
  inRepo?: boolean;
  defers?: boolean;
  refuses?: boolean;
};

const c = (name: string, args: string[], extra: Partial<Case> = {}): Case => ({
  name: `${args[0]} ${name}`,
  args,
  ...extra,
});
const later = { defers: true };
const nativeRefusal = { refuses: true };
const known = ["handback", "--ref", "X"];
const cases: Case[] = [
  // history
  c("empty", ["history"]),
  c("last", ["history", "--last", "5"]),
  c("last zero glued", ["history", "--last=0", "--role", "unknown"]),
  c("role", ["history", "--role", "reviewer", "--last", "2"]),
  c("unknown ref", ["history", "--ref", "PR-42"]),
  c("ref with colon and hash", ["history", "--ref", "gh:12#a.b"]),
  c("all", ["history", "--all"]),
  c("json prints an envelope", ["history", "--json", "--ref", "X"], later),
  c("check", ["history", "--check"]),
  c("check wins over later refusals", ["history", "--check", "--hide-amounts", "--risk", "low"]),
  c("quality events", ["history", "--quality-events"]),
  c("no quality events", ["history", "--no-quality-events"]),
  c("complexity", ["history", "--complexity", "hard"]),
  c("risk", ["history", "--risk", "medium"]),
  c("since", ["history", "--since", "2026-01-01T00:00:00+00:00"]),
  c("repo", ["history", "--repo", "owner/name"]),
  c("hide amounts", ["history", "--hide-amounts"]),
  c("inside a checkout", ["history", "--ref", "X"], { inRepo: true }),
  c("usage without evidence", ["history", "--usage"]),
  c("models without evidence", ["history", "--models"]),
  c("by", ["history", "--by", "model"], later),
  c("ledger flag", ["history", "--ledger", "x.jsonl"], later),
  c("path-like ref is cleaned", ["history", "--ref", "../x"], later),
  c("ref with a space", ["history", "--ref", "two words"], later),
  c("long ref", ["history", "--ref", "a".repeat(65)], later),
  c("ref with a trailing dash", ["history", "--ref", "x-"], later),
  c("signed last", ["history", "--last", "+3"], later),
  c("negative last", ["history", "--last", "-1"], later),
  c("last without a value", ["history", "--last"], later),
  c("bad role has a hint", ["history", "--role", "reviewr"], later),
  c("bad complexity", ["history", "--complexity", "low"], later),
  c("abbreviated flag", ["history", "--las", "3"], later),
  c("repeated flag", ["history", "--last", "1", "--last", "2"], later),
  c("positional", ["history", "extra"], later),
  c("help", ["history", "--help"], later),
  c("non-ASCII", ["history", "--ref", "ñ"], later),
  c("empty value", ["history", "--ref", ""], later),
  c("ledger present", ["history"], { home: { "ledger.jsonl": "" }, ...later }),
  c("ledger segment present", ["history"], { home: { "ledger.jsonl.1": "" }, ...later }),
  c("plans present", ["history"], { home: { "plans/p.md": "x" }, ...later }),
  c("assets present", ["history"], { home: { "assets.yaml": "providers: []\n" }, ...later }),
  // ledger-check
  c("empty", ["ledger-check"]),
  c("inside a checkout", ["ledger-check"], { inRepo: true }),
  c("repair", ["ledger-check", "--repair"], later),
  c("migrate", ["ledger-check", "--migrate"], later),
  c("repo", ["ledger-check", "--repo", "x"], later),
  c("ledger present", ["ledger-check"], { home: { "ledger.jsonl": "" }, ...later }),
  // log
  c("friction needs ref and note", ["log", "--event", "friction"]),
  c("friction needs note", ["log", "--event", "friction", "--ref", "X"]),
  c("friction needs ref", ["log", "--event=friction", "--note", "n"]),
  c("friction blank note", ["log", "--event", "friction", "--ref", "X", "--note", "  "]),
  c("friction with a missing checkout", ["log", "--event", "friction", "--repo-dir", "no/such"]),
  c("retro needs repo", ["log", "--event", "retro"]),
  c("revert needs ref", ["log", "--event", "revert"]),
  c("missing checkout", ["log", "--repo-dir", "no/such"]),
  c("missing checkout for retro", ["log", "--event", "retro", "--repo-dir", "/no/such"]),
  c("handback flag", ["log", "--handback"]),
  c("handback flag on complete", [
    "log",
    "--event",
    "complete",
    "--handback",
    "--role",
    "reviewer",
  ]),
  c("friction complete", ["log", "--event", "friction", "--ref", "X", "--note", "n"], later),
  c("select", ["log"], later),
  c("retro with a repo", ["log", "--event", "retro", "--repo", "x"], later),
  c("existing checkout", ["log", "--repo-dir", "work"], { files: { "work/f": "" }, ...later }),
  c("tilde checkout", ["log", "--repo-dir", "~/x"], later),
  c("bad event has a hint", ["log", "--event", "frictio"], later),
  c("full", ["log", "--full"], later),
  // report
  c("needs event and kind", ["report"]),
  c("needs kind", ["report", "--event", "e"]),
  c("needs event", ["report", "--kind", "update"]),
  c("records", ["report", "--event", "e", "--kind", "update", "--repo-dir", "."], later),
  c("bad kind has a hint", ["report", "--event", "e", "--kind", "updat"], nativeRefusal),
  c("needs event with an unknown flag", ["report", "--kind", "ack", "--oops"], later),
  // handback
  c("needs ref", ["handback"]),
  c("needs ref beside query", ["handback", "--query", "errors"]),
  c("needs a source", [...known]),
  c("query with a report", [...known, "--query", "errors", "--report", "r.md"]),
  c("query with a receipt", [...known, "--query", "summary", "--receipt", "r.json"]),
  c("query with expect-pr", [...known, "--query", "errors", "--expect-pr"]),
  c("query with design-block", [...known, "--query", "errors", "--design-block"]),
  c("query errors", [...known, "--query", "errors"]),
  c("query summary with run id", [...known, "--query", "summary", "--run-id", "R1"]),
  c("query inside a checkout", [...known, "--query", "errors"], { inRepo: true }),
  c("missing report", [...known, "--report", "/no/such/report.md"]),
  c("missing relative report", [...known, "--report", "no-such.md", "--expect-pr"]),
  c("missing report with every flag", [
    ...known,
    "--report",
    "r.md",
    "--expect-pr",
    "--design-block",
    "--run-id",
    "R1",
    "--receipt",
    "r.json",
  ]),
  c("existing report", [...known, "--report", "r.md"], {
    files: { "r.md": "STATUS: DONE\n" },
  }),
  c("stdin report", [...known, "--report", "-"], later),
  c("report path needs quoting", [...known, "--report", "a b.md"]),
  c("ref needs quoting", ["handback", "--ref", "a#1", "--report", "r.md"]),
  c("blank ref", ["handback", "--ref", " "]),
  c("path-like ref", ["handback", "--ref", "../x", "--query", "errors"], later),
  c("checkout flag", [...known, "--query", "errors", "--repo-dir", "."], later),
  c("query with a ledger", [...known, "--query", "errors"], {
    home: { "ledger.jsonl": "" },
    ...later,
  }),
  // digest
  c("needs a source", ["digest"]),
  c("needs a source with input", ["digest", "--input", "x"]),
  c("codex needs input", ["digest", "--from", "codex"]),
  c("codex refuses run id", ["digest", "--from", "codex", "--input", "x", "--run-id", "R"]),
  c("codex refuses state db", ["digest", "--from", "codex", "--input", "x", "--state-db", "d"]),
  c("t3 needs run id", ["digest", "--from", "t3"]),
  c("t3 refuses input", ["digest", "--from", "t3", "--run-id", "R", "--input", "x"]),
  c("missing rollout", ["digest", "--from", "codex", "--input", "/no/such/rollout.jsonl"]),
  c("missing state db", ["digest", "--from", "t3", "--run-id", "R", "--state-db", "no/such.db"]),
  c("existing rollout", ["digest", "--from", "codex", "--input", "r.jsonl"], {
    files: { "r.jsonl": "{}\n" },
  }),
  c("default state db", ["digest", "--from", "t3", "--run-id", "R"], nativeRefusal),
  c("tilde rollout", ["digest", "--from", "codex", "--input", "~/r.jsonl"], nativeRefusal),
  c("bad source has a hint", ["digest", "--from", "codx", "--input", "x"], nativeRefusal),
  // unknown
  c("unknown command", ["plan"], later),
];

// A path that exists in no usable way is not an empty sandbox or an absent file: a dangling link,
// a regular file where a directory should be (ENOTDIR) or an unreadable path must defer.
const dangling = (name: string): Record<string, string> => ({ [name]: "no-such-target" });
const blocked = { home: { blocker: "not a directory\n" }, assetsAt: "blocker/assets.yaml" };
const unusable: Array<[string, string[], Partial<Case>]> = [
  ["dangling assets.yaml", ["history"], { links: { home: dangling("assets.yaml") } }],
  ["dangling ledger.jsonl", ["history"], { links: { home: dangling("ledger.jsonl") } }],
  ["dangling plans", ["ledger-check"], { links: { home: dangling("plans") } }],
  ["assets directory is a file", ["history"], blocked],
  ["assets directory is a file", ["ledger-check"], blocked],
  ["assets directory is a file", [...known, "--query", "errors"], blocked],
  ["dangling report", [...known, "--report", "dead"], { links: { work: dangling("dead") } }],
  ["report below a file", [...known, "--report", "f/r.md"], { files: { f: "x" } }],
  ["dangling checkout", ["log", "--repo-dir", "dead"], { links: { work: dangling("dead") } }],
  ["checkout below a file", ["log", "--repo-dir", "f/c"], { files: { f: "x" } }],
  [
    "dangling rollout",
    ["digest", "--from", "codex", "--input", "dead"],
    { links: { work: dangling("dead") } },
  ],
  ["rollout below a file", ["digest", "--from", "codex", "--input", "f/r"], { files: { f: "x" } }],
  [
    "dangling state db",
    ["digest", "--from", "t3", "--run-id", "R", "--state-db", "dead"],
    { links: { work: dangling("dead") } },
  ],
];
for (const [what, args, extra] of unusable) {
  const expected =
    args[0] === "history" ||
    args[0] === "log" ||
    what === "dangling plans" ||
    what === "assets directory is a file"
      ? later
      : nativeRefusal;
  cases.push(c(what, args, { ...extra, ...expected }));
}

function listing(dir: string): string[] {
  return readdirSync(dir, { recursive: true }).map(String).sort();
}

function lay(dir: string, files: Record<string, string>): void {
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), content);
  }
}

await test("the dispatcher knows exactly the six ledger commands", () => {
  assert.deepEqual([...LEDGER_COMMANDS].sort(), [
    "digest",
    "handback",
    "history",
    "ledger-check",
    "log",
    "report",
  ]);
});

for (const spec of cases) {
  await test(spec.name, () => {
    const sandbox = mkdtempSync(join(tmpdir(), "ledger-parity-"));
    try {
      const home = join(sandbox, "home");
      const work = spec.inRepo === true ? root : join(sandbox, "work");
      mkdirSync(home);
      mkdirSync(join(sandbox, "work"));
      lay(home, spec.home ?? {});
      lay(join(sandbox, "work"), spec.files ?? {});
      for (const [path, target] of Object.entries(spec.links?.home ?? {}))
        symlinkSync(target, join(home, path));
      for (const [path, target] of Object.entries(spec.links?.work ?? {}))
        symlinkSync(target, join(sandbox, "work", path));
      const env = { cwd: work, assetsPath: join(home, spec.assetsAt ?? "assets.yaml") };
      const watched = (): string[][] => [listing(home), listing(join(sandbox, "work"))];
      const before = watched();
      // The port runs first: the oracle may write files in a deferred case.
      const [command = "", ...argv] = spec.args;
      const actual = guardDefer(spec.args, () => runLedgerCommand(command, argv, env));
      assert.deepEqual(watched(), before, "the port must never write");
      if (spec.refuses === true) {
        assertNativeRefusal(actual);
        return;
      }
      if (spec.defers === true) {
        assert.equal(actual.status, "defer", JSON.stringify(actual));
        return;
      }
      const expected = spawnSync(orch.file, [...orch.lead, ...spec.args], {
        cwd: work,
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          HOME: home,
          AGENT_ORCHESTRATION_ASSETS: env.assetsPath,
          LANG: "C.UTF-8",
          PYTHONDONTWRITEBYTECODE: "1",
          _AO_HANDED_OFF: "1",
        },
      });
      assert.equal(actual.status, "handled", JSON.stringify(actual));
      assert.deepEqual(watched(), before, "the oracle must not write for a handled case");
      assert.equal(actual.stdout, expected.stdout);
      assert.equal(actual.stderr, expected.stderr);
      assert.equal(actual.exitCode, expected.status);
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });
}
