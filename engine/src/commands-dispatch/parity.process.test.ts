import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { guardDefer } from "../../tooling/parity/write-guard.ts";
import { type DispatchEnv, type DispatchResult, runDispatchCheck, runLaunch } from "./entry.ts";
import { printBriefSpecs } from "./launch-brief-cases.test.ts";

// Differential parity: every case runs the real orch.py in a throwaway HOME and the TS port on the
// same files. `handled` cases must match stdout, stderr and exit code byte for byte, and the oracle
// must leave the sandbox untouched (so the port needs no write path). `defer` cases must hand over
// to Python; `oracleWrites` marks the ones where Python records state, which is why they defer.
const root = new URL("../../../", import.meta.url).pathname;
const oracle = process.env.ORCH_BIN ?? "";
const orch =
  oracle !== ""
    ? { file: oracle, lead: [] as string[] }
    : { file: "python3", lead: [join(root, "skills/agent-orchestration/scripts/orch.py")] };

type Case = {
  name: string;
  command: "dispatch-check" | "launch";
  args: string[];
  /** Files below the working directory. */
  files?: Record<string, string | Uint8Array>;
  /** Files next to assets.yaml (the assets file itself is `home/assets.yaml`). */
  home?: Record<string, string>;
  links?: Record<string, string>;
  defers?: boolean;
  oracleWrites?: boolean;
};

const check = (name: string, args: string[], extra: Partial<Case> = {}): Case => ({
  name: "dispatch-check " + name,
  command: "dispatch-check",
  args,
  ...extra,
});
const launch = (name: string, args: string[], extra: Partial<Case> = {}): Case => ({
  name: "launch " + name,
  command: "launch",
  args,
  ...extra,
});
const bad = (ref: string, expected: string, extra: Partial<Case> = {}): Case =>
  check(
    `ref ${JSON.stringify(ref)} expected ${JSON.stringify(expected)}`,
    ["--ref", ref, "--expected", expected],
    extra,
  );

const authored = ["GOAL", "CONTEXT / KNOWN FACTS", "VERIFICATION"];
const mechanical = [
  "OWNER_LANGUAGE",
  "ACKS",
  "SELECTION",
  "SERVICE_TIER",
  "CONSTRAINTS",
  "WAITING",
  "REPORT",
  "IF BLOCKED",
  "PUBLISH_MODE",
  "LANDING",
];
const brief = (fields: string[], eol = "\n"): string =>
  fields.map((field) => `${field}: text`).join(eol) + eol;
const complete = brief([...authored, ...mechanical]);
const partial = brief(authored);

const cases: Case[] = [
  // dispatch-check: refusals Python makes before it reads any state.
  bad(" ", "p:m@high"),
  bad("", "p:m@high"),
  bad("\t", "p:m@high"),
  bad("a\u0001b", "p:m@high"),
  bad("two\nlines", "p:m@high"),
  bad(" ", "not an expectation"),
  bad("x", "nothing"),
  bad("x", ""),
  bad("x", "a:b"),
  bad("x", "a:b@"),
  bad("x", "a:b@bogus"),
  bad("x", "a b:c@high"),
  bad("x", ":m@high"),
  bad("x", "p:@high"),
  bad("x", "p:m@high,turbo"),
  bad("x", "p:m@high,fast,extra"),
  bad("x", "p:m@high;x"),
  bad("x", "p:m@High,Fast"),
  bad("x", "p m@high"),
  bad("x", "@missing.json"),
  bad("x", "@"),
  bad("x", "@missing/deeper/receipt.json"),
  bad("#12", "nothing"),
  bad("PR-42", "nothing"),
  bad("github.com/o/r#5", "nothing"),
  check("glued flags", ["--ref=x", "--expected=nothing"]),
  check("empty glued values", ["--ref=", "--expected="]),
  check("empty glued expectation", ["--ref=x", "--expected="]),
  check("value containing an equals sign", ["--ref", "x", "--expected=a=b"]),
  check("flags in either order", ["--expected", "nothing", "--ref", "x"]),
  check("full invalid expectation", ["--full", "--ref", "x", "--expected", "nothing"]),
  check("full invalid ref", ["--ref", " ", "--expected", "p:m@high", "--full"]),
  check("full unknown selection", ["--ref", "x", "--selection", "run-1", "--full"]),
  check("full repeated", ["--ref", "x", "--expected", "nothing", "--full", "--full"]),
  check("full with value", ["--ref", "x", "--expected", "nothing", "--full=true"]),
  check("full valid expectation", ["--ref", "x", "--expected", "p:m@high", "--full"], {
    defers: true,
    oracleWrites: true,
  }),
  // dispatch-check: everything else defers.
  bad("x", "p:m@high", { defers: true, oracleWrites: true }),
  bad("x", "p/m@high,fast", { defers: true, oracleWrites: true }),
  bad("x", " p:m @ HIGH ", { defers: true, oracleWrites: true }),
  bad("x", "p:m@high,", { defers: true, oracleWrites: true }),
  bad("x", "p:m@xhigh,ultrafast", { defers: true, oracleWrites: true }),
  bad("x", "@receipt.json", { defers: true, files: { "receipt.json": "{}" } }),
  bad("x", "@~/receipt.json", { defers: true }),
  bad("x", "n\u00e4me:m@high", { defers: true }),
  bad("r\u00e9f", "nothing", { defers: true }),
  bad("x", "nothing", { defers: true, home: { "assets.yaml": "preferences: {}\n" } }),
  bad("x", "nothing", { defers: true, home: { "ledger.jsonl": "" } }),
  bad("x", "nothing", { defers: true, home: { "plans/p.md": "# plan\n" } }),
  bad("x", "nothing", { defers: true, files: { "AGENTS.md": "# agents\n" } }),
  bad("x", "nothing", { defers: true, files: { ".agents/orchestration.md": "- Land: x\n" } }),
  check("unknown selection receipt", ["--ref", "x", "--selection", "run-1"]),
  check("observation file", ["--ref", "x", "--expected", "nothing", "--observed", "o.json"], {
    defers: true,
  }),
  check("observed setting flag", ["--ref", "x", "--expected", "nothing", "--model", "m"], {
    defers: true,
  }),
  check("harness", ["--harness", "t3", "--ref", "x", "--expected", "nothing"], { defers: true }),
  check("final review", ["--ref", "x", "--expected", "nothing", "--final-review"], {
    defers: true,
  }),
  check("resumed", ["--ref", "x", "--expected", "nothing", "--resumed"], { defers: true }),
  check("abbreviated flag", ["--re", "x", "--expected", "nothing"]),
  check("missing ref", ["--expected", "nothing"]),
  check("missing expectation", ["--ref", "x"]),
  check("no arguments", []),
  check("positional", ["stray", "--ref", "x", "--expected", "nothing"]),
  check("repeated flag", ["--ref", "x", "--ref", "y", "--expected", "nothing"]),
  check("value with a leading dash", ["--ref", "-x", "--expected", "nothing"]),
  check("expected with a leading dash", ["--ref", "x", "--expected", "-1"]),
  check("help", ["--help"]),
  // launch: usage refusals.
  launch("no arguments", []),
  launch("print-brief without a spec", ["--print-brief"]),
  launch("empty spec", [""]),
  launch("empty spec under print-brief", ["", "--print-brief"]),
  launch("execution flag without a spec", ["--out", "o.json"]),
  launch("print-brief with execution flag and no spec", ["--print-brief", "--run-id", "r1"]),
  launch("role without a spec", ["--brief-role", "reviewer"]),
  launch("print-brief with --out", ["task.launch.yaml", "--print-brief", "--out", "o.json"]),
  launch("print-brief with --run-id", ["task.launch.yaml", "--print-brief", "--run-id", "r1"]),
  launch("print-brief with --resume", ["--print-brief", "--resume", "u", "task.launch.yaml"]),
  launch("print-brief with a Codex profile", [
    "task.launch.yaml",
    "--print-brief",
    "--codex-profile=p",
  ]),
  launch("print-brief with --run-resume", [
    "task.launch.yaml",
    "--print-brief",
    "--run-resume",
    "go",
  ]),
  launch("print-brief with odd option values", [
    "task.launch.yaml",
    "--print-brief",
    "--out",
    "/abs/o.json",
    "--run-id",
    "has space",
    "--resume",
    "not-a-uuid",
    "--codex-profile",
    "x y",
  ]),
  launch("print-brief with unicode option value", [
    "t.launch.yaml",
    "--print-brief",
    "--out",
    "\u00e9",
  ]),
  // launch --check-brief.
  launch("check-brief missing fields", ["--check-brief", "b.txt"], { files: { "b.txt": partial } }),
  launch("check-brief glued", ["--check-brief=b.txt"], { files: { "b.txt": partial } }),
  launch("check-brief complete", ["--check-brief", "b.txt"], { files: { "b.txt": complete } }),
  launch("check-brief reviewer", ["--check-brief", "b.txt", "--brief-role", "reviewer"], {
    files: { "b.txt": complete },
  }),
  launch("check-brief orchestrator", ["--brief-role", "orchestrator", "--check-brief", "b.txt"], {
    files: { "b.txt": partial },
  }),
  launch("check-brief empty file", ["--check-brief", "b.txt"], { files: { "b.txt": "" } }),
  launch("check-brief CRLF", ["--check-brief", "b.txt"], {
    files: { "b.txt": brief(authored, "\r\n") },
  }),
  launch("check-brief CR only", ["--check-brief", "b.txt"], {
    files: { "b.txt": brief(authored, "\r") },
  }),
  launch("check-brief BOM", ["--check-brief", "b.txt"], {
    files: { "b.txt": "\ufeff" + complete },
  }),
  launch("check-brief fenced fields", ["--check-brief", "b.txt"], {
    files: { "b.txt": "```\n" + complete + "```\n" },
  }),
  launch("check-brief text before the first field", ["--check-brief", "b.txt"], {
    files: { "b.txt": "intro\n" + complete },
  }),
  launch("check-brief path with spaces", ["--check-brief", "my brief.txt"], {
    files: { "my brief.txt": partial },
  }),
  launch("check-brief path with a quote", ["--check-brief", "it's.txt"], {
    files: { "it's.txt": partial },
  }),
  launch("check-brief nested path", ["--check-brief", "docs/b.txt"], {
    files: { "docs/b.txt": partial },
  }),
  launch("check-brief absent file", ["--check-brief", "nowhere.txt"]),
  launch("check-brief directory", ["--check-brief", "docs"], { files: { "docs/x": "" } }),
  launch("check-brief with a spec", ["--check-brief", "b.txt", "task.launch.yaml"], {
    files: { "b.txt": complete },
  }),
  launch("check-brief absent file with a spec", ["task.launch.yaml", "--check-brief", "nope"]),
  launch("check-brief invalid UTF-8", ["--check-brief", "b.txt"], {
    files: { "b.txt": Uint8Array.from([71, 79, 65, 76, 58, 32, 255, 10]) },
  }),
  launch("check-brief truncated UTF-8", ["--check-brief", "b.txt"], {
    files: { "b.txt": Uint8Array.from([71, 79, 65, 76, 58, 32, 0xf0, 0x9f]) },
  }),
  launch("check-brief invalid UTF-8 continuation", ["--check-brief", "b.txt"], {
    files: { "b.txt": Uint8Array.from([71, 79, 65, 76, 58, 32, 0xf0, 0x9f, 65]) },
  }),
  launch("check-brief path Python normalizes", ["--check-brief", "./b.txt"], {
    files: { "b.txt": partial },
  }),
  launch("check-brief double slash", ["--check-brief", "docs//b.txt"], {
    files: { "docs/b.txt": partial },
  }),
  launch("check-brief home path", ["--check-brief", "~/b.txt"], { home: { "b.txt": partial } }),
  launch("check-brief empty path", ["--check-brief", ""], { defers: true }),
  launch("check-brief with print-brief", ["--check-brief", "b.txt", "--print-brief"], {
    defers: true,
    files: { "b.txt": complete },
  }),
  launch("check-brief with an execution flag", ["--check-brief", "b.txt", "--out", "o"], {
    files: { "b.txt": complete },
  }),
  launch(
    "check-brief ignores launch options",
    [
      "--check-brief",
      "b.txt",
      "--paths",
      "/outside",
      "--ref",
      "task-a",
      "--resume=",
      "--run-id=",
      "--available",
      " codex:gpt-6-2-sol, ",
      "--harness",
      "gemini",
    ],
    { files: { "b.txt": partial } },
  ),
  launch("check-brief bad role", ["--check-brief", "b.txt", "--brief-role", "boss"], {
    defers: true,
    files: { "b.txt": complete },
  }),
  launch(
    "print-brief with one empty and one real option",
    ["task.launch.yaml", "--print-brief", "--out", "", "--run-id", "r1"],
    { defers: true },
  ),
  launch("empty execution flag without a spec", ["--out", ""], { defers: true }),
  launch("spec alone", ["task.launch.yaml"]),
  launch(
    "print-brief with empty execution flags",
    ["task.launch.yaml", "--print-brief", "--out", ""],
    {
      defers: true,
    },
  ),
  launch("print-brief with an absent spec", ["nowhere.yaml", "--print-brief"]),
  launch(
    "print-brief with harness, phase and role",
    [
      "a.yaml",
      "--print-brief",
      "--harness",
      "codex",
      "--phase",
      "prepare",
      "--brief-role",
      "reviewer",
    ],
    { files: { "a.yaml": "role: implementer" } },
  ),
  launch("print-brief with --available", ["a.yaml", "--print-brief", "--available", "a:b"], {
    files: { "a.yaml": "role: implementer" },
  }),
  launch("print-brief with an unknown flag", ["a.yaml", "--print-brief", "--full"], {
    defers: true,
  }),
  launch("two specs", ["a.launch.yaml", "b.launch.yaml"], { defers: true }),
  launch("missing spec available", [
    "task.launch.yaml",
    "--available",
    "claude:claude-opus-5-5,codex:gpt-6-2-sol",
  ]),
  launch("missing spec harness", ["task.launch.yaml", "--harness", "codex"]),
  launch("missing spec brief to stderr", ["task.launch.yaml", "--print-brief", "--harness", "t3"]),
  launch("missing spec phase", ["task.launch.yaml", "--phase", "prepare"]),
  launch("invalid phase", ["task.launch.yaml", "--phase", "bad"], { defers: true }),
  launch("missing spec with a text harness", ["task.launch.yaml", "--harness", "gemini"]),
  launch("missing value", ["task.launch.yaml", "--harness"], { defers: true }),
  launch("missing phase value", ["task.launch.yaml", "--phase"], { defers: true }),
  launch("missing available value", ["task.launch.yaml", "--available"], { defers: true }),
  launch("missing spec with a malformed offer", ["task.launch.yaml", "--available", "bad"]),
  launch("directory spec", ["task.launch.yaml", "--phase", "prepare"], {
    files: { "task.launch.yaml/child": "" },
  }),
  launch("symlink spec", ["task.launch.yaml", "--phase", "prepare"], {
    links: { "task.launch.yaml": "missing" },
  }),
  launch("unicode spec", ["tâsk.launch.yaml", "--phase", "prepare"]),
  launch("nested spec", ["folder/task.launch.yaml", "--phase", "prepare"]),
  launch("existing spec", ["task.launch.yaml", "--phase", "prepare"], {
    files: { "task.launch.yaml": "role: implementer" },
  }),
  launch("stale payload", ["task.launch.yaml", "--phase", "prepare"], {
    files: { "task.payload.json": "{}" },
  }),
  launch("local catalog", ["task.launch.yaml", "--phase", "prepare"], {
    defers: true,
    home: { "catalog.local.yaml": "models: [bad]" },
  }),
  launch("abbreviated flag", ["--check", "b.txt"], { defers: true }),
  launch("repeated flag", ["--check-brief", "a", "--check-brief", "b"], { defers: true }),
  launch("dash value", ["--check-brief", "-b.txt"], { defers: true }),
  launch("double dash", ["--", "task.launch.yaml"]),
  launch("help", ["--help"], { defers: true }),
];

for (const [name, files, extra] of printBriefSpecs)
  cases.push(
    launch(`print-brief ${name}`, ["task.launch.yaml", "--print-brief"], { files, ...extra }),
  );

function listing(dir: string): string[] {
  return readdirSync(dir, { recursive: true }).map(String).sort();
}

function lay(dir: string, files: Record<string, string | Uint8Array>): void {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
}

function runPort(spec: Case, env: DispatchEnv): DispatchResult {
  return spec.command === "launch" ? runLaunch(spec.args, env) : runDispatchCheck(spec.args, env);
}

for (const spec of cases) {
  await test(spec.name, () => {
    const sandbox = mkdtempSync(join(tmpdir(), "dispatch-parity-"));
    try {
      const home = join(sandbox, "home");
      const work = join(sandbox, "work");
      mkdirSync(home);
      mkdirSync(work);
      const assets = join(home, "assets.yaml");
      lay(home, spec.home ?? {});
      lay(work, spec.files ?? {});
      for (const [name, target] of Object.entries(spec.links ?? {}))
        symlinkSync(target, join(work, name));
      const before = [listing(home), listing(work)];
      // The port is pure, so it runs first: the oracle may record state.
      const actual = guardDefer([spec.command, ...spec.args], () =>
        runPort(spec, { cwd: work, assetsPath: assets, repoRoot: work, env: { HOME: home } }),
      );
      const expected = spawnSync(orch.file, [...orch.lead, spec.command, ...spec.args], {
        cwd: work,
        encoding: "utf8",
        input: "",
        timeout: 60_000,
        env: {
          PATH: process.env.PATH,
          HOME: home,
          AGENT_ORCHESTRATION_ASSETS: assets,
          LANG: "C.UTF-8",
          PYTHONDONTWRITEBYTECODE: "1",
          _AO_HANDED_OFF: "1",
        },
      });
      const after = [listing(home), listing(work)];
      if (spec.defers === true) {
        assert.equal(actual.status, "defer", spec.name);
        if (spec.oracleWrites === true) {
          assert.notDeepEqual(after, before, "the oracle records state for this case");
        }
        return;
      }
      assert.equal(actual.status, "handled", JSON.stringify(actual));
      assert.deepEqual(after, before, "the oracle must not write for a handled case");
      assert.equal(actual.stdout, expected.stdout);
      assert.equal(actual.stderr, expected.stderr);
      assert.equal(actual.exitCode, expected.status);
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });
}
