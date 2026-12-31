import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { same, snapshot } from "../../tooling/parity/twin/tree.ts";
import { guardDefer } from "../../tooling/parity/write-guard.ts";
import { runDefer, runEscalate, runSelect, type RoutingEnv, type RoutingResult } from "./entry.ts";

// Differential parity: every case runs the real orch.py in a throwaway HOME and the TS port on the
// same files. `handled` cases must match stdout, stderr and exit code byte for byte and leave the
// sandbox untouched; `defer` cases must hand over to Python (the port refuses to guess).
const root = new URL("../../../", import.meta.url).pathname;
const oracle = process.env.ORCH_BIN ?? "";
const orch =
  oracle !== ""
    ? { file: oracle, lead: [] as string[] }
    : { file: "python3", lead: [join(root, "skills/agent-orchestration/scripts/orch.py")] };

type Kind = "select" | "defer" | "escalate";
type Case = {
  name: string;
  kind: Kind;
  args: string[];
  /** Files below the working directory. */
  files?: Record<string, string>;
  /** Files below the assets directory (`assets.yaml`, `plans/…`, `ledger.jsonl`). */
  home?: Record<string, string>;
  /** Symbolic links below the assets directory: path -> target. */
  links?: Record<string, string>;
  /** assets.yaml location below the assets directory (default `assets.yaml`). */
  assetsAt?: string;
  /** Set for both engines. */
  env?: Record<string, string>;
  defers?: boolean;
  invalidChoice?: string;
  refusal?: string;
};

const known = "claude:claude-opus-5-5,codex:gpt-6-2-sol";
const sel = (name: string, args: string[], extra: Partial<Case> = {}): Case => ({
  name: "select " + name,
  kind: "select",
  args,
  ...extra,
});
const dfr = (name: string, args: string[], extra: Partial<Case> = {}): Case => ({
  name: "defer " + name,
  kind: "defer",
  args,
  ...extra,
});
const esc = (name: string, args: string[], extra: Partial<Case> = {}): Case => ({
  name: "escalate " + name,
  kind: "escalate",
  args,
  ...extra,
});
const worker = ["--complexity", "standard", "--risk", "low"];
const escalation = (...over: string[]): string[] => [
  "--role",
  "implementer",
  "--ref",
  "PR-42",
  "--cause",
  "rework",
  "--available",
  known,
  ...over,
];
const withCurrent = (current: string, ...over: string[]): string[] =>
  escalation("--current", current, ...over);
const many = Array.from({ length: 12 }, (_, at) => `bad${at}`).join(",");

const cases: Case[] = [
  sel("no arguments", []),
  sel("no available with other flags", ["--role", "reviewer"]),
  sel("empty available", ["--available", ""]),
  sel("blank available entries", ["--available", " , ,"]),
  sel("glued available", ["--available=" + known]),
  sel("complexity and risk required", ["--available", known]),
  sel("only complexity", ["--available", known, "--complexity", "standard"]),
  sel("reviewer needs implementer", ["--available", known, "--role", "reviewer", ...worker]),
  sel("implementer role refuses implementer", [
    "--available",
    known,
    "--role",
    "implementer",
    "--implementer",
    "opus",
    ...worker,
  ]),
  sel("implementer implies reviewer", ["--available", known, "--implementer", "opus"]),
  sel("explicit reviewer missing tier", [
    "--available",
    known,
    "--role",
    "reviewer",
    "--implementer",
    "opus",
  ]),
  sel("empty implementer is absent", ["--available", known, "--implementer", ""]),
  sel("orchestrator needs coordination", ["--available", known, "--role", "orchestrator"]),
  sel("orchestrator refuses implementer", [
    "--available",
    known,
    "--role",
    "orchestrator",
    "--implementer",
    "opus",
    "--coordination",
    "1",
  ]),
  sel("coordination out of range", ["--available", known, "--coordination", "3"]),
  sel("coordination glued and padded", ["--available", known, "--coordination=007"]),
  sel("missing pair separator", ["--available", "nocolon"]),
  sel("empty provider", ["--available", ":model"]),
  sel("empty model", ["--available", "provider:"]),
  sel("provider with a space", ["--available", "two words:model"]),
  sel("semicolon", ["--available", "a:b;c"]),
  sel("bad entry beside good ones", ["--available", `${known},broken`]),
  sel("bad entries are capped", ["--available", many]),
  sel("repeated flag keeps the last", ["--available", "x", "--available", known]),
  sel("a policy file does not change the refusal", ["--available", known], {
    files: { ".agents/orchestration.md": "# Orchestration policy\n\n- Review: nonsense\n" },
  }),
  sel("a first run ranks a worker", ["--available", known, ...worker]),
  sel(
    "reviewer selection needs the ranking",
    ["--available", known, ...worker, "--implementer", "opus"],
    { defers: true },
  ),
  sel("a first run ranks an orchestrator", [
    "--available",
    known,
    "--role",
    "orchestrator",
    "--coordination",
    "1",
  ]),
  sel("model display name needs the catalog", ["--available", "claude:Opus 5.5", ...worker], {
    defers: true,
  }),
  sel("invalid role has a did-you-mean", ["--available", known, "--role", "implementor"], {
    invalidChoice: "--role",
  }),
  sel("abbreviated flag", ["--avail", known]),
  sel("help", ["--help"], {}),
  sel("positional", [known]),
  sel("item query without assets", ["--available", known, ...worker, "--ref", "PR-1"]),
  sel("full output", ["--available", known, "--full"], { defers: true }),
  sel("value that starts with a dash", ["--available", "-x"]),
  sel("repository implementer empty checkout", [
    "--available",
    known,
    ...worker,
    "--role",
    "implementer",
    "--repo",
    "orchard",
    "--ref",
    "cut-a",
    "--repo-dir",
    "",
  ]),
  sel("discovery file", ["--available", "@found.txt"]),
  sel("non-ASCII entry", ["--available", "a:b\u00e9"], { defers: true }),

  sel("plans directory present", ["--available", known], {
    home: { "plans/x.md": "# x\n" },
    defers: true,
  }),
  sel("ledger present", ["--available", known], { home: { "ledger.jsonl": "" }, defers: true }),

  dfr("no arguments", []),
  dfr("empty ref", ["--ref", ""]),
  dfr("needs without user-hold", ["--ref", "X", "--needs", "provider:a/b"]),
  dfr("after without user-hold", ["--ref", "X", "--after", "2026-01-01T00:00:00+00:00"]),
  dfr("on-recovery without user-hold", ["--ref", "X", "--on-recovery"]),
  dfr("worker tier required", ["--ref", "X"]),
  dfr("worker needs available", ["--ref", "X", ...worker]),
  dfr("blank available", ["--ref", "X", ...worker, "--available", ","]),
  dfr("worker needs risk", ["--ref", "X", "--complexity", "hard", "--available", known]),
  dfr("reviewer needs implementer", [
    "--ref",
    "X",
    "--role",
    "reviewer",
    ...worker,
    "--available",
    known,
  ]),
  dfr("implementer refuses implementer", [
    "--ref",
    "X",
    "--role",
    "implementer",
    "--implementer",
    "opus",
    ...worker,
    "--available",
    known,
  ]),
  dfr("coordination only for orchestrators", [
    "--ref",
    "X",
    "--coordination",
    "1",
    ...worker,
    "--available",
    known,
  ]),
  dfr("reviewer role coordination", ["--ref", "X", "--implementer", "opus", "--coordination", "0"]),
  dfr("orchestrator refuses worker flags", [
    "--ref",
    "X",
    "--role",
    "orchestrator",
    "--complexity",
    "hard",
    "--coordination",
    "1",
    "--available",
    known,
  ]),
  dfr("orchestrator refuses a risk", ["--ref", "X", "--role", "orchestrator", "--risk", "low"]),
  dfr("orchestrator refuses implementer", [
    "--ref",
    "X",
    "--role",
    "orchestrator",
    "--implementer",
    "opus",
  ]),
  dfr("orchestrator needs coordination", [
    "--ref",
    "X",
    "--role",
    "orchestrator",
    "--available",
    known,
  ]),
  dfr("orchestrator needs available", [
    "--ref",
    "X",
    "--role",
    "orchestrator",
    "--coordination",
    "2",
  ]),
  dfr("coordination out of range", ["--ref", "X", "--coordination", "9"]),
  dfr("glued flags", ["--ref=X", "--available=" + known]),
  dfr("empty ref beside a discovery file", ["--ref", "", "--available", "@found.txt"]),
  dfr(
    "user hold refuses an unknown need without an assets file",
    ["--ref", "X", "--user-hold", "--needs", "provider:a/b"],
    { refusal: "error: unknown target 'b' in --needs" },
  ),
  dfr("plan flag defers", ["--ref", "X", ...worker, "--available", known, "--plan", "p.md"], {
    defers: true,
  }),
  dfr("abbreviated flag", ["--re", "X"]),
  dfr("invalid role has a did-you-mean", ["--ref", "X", "--role", "implementor"], {
    invalidChoice: "--role",
  }),

  esc("no arguments", []),
  esc("only the role", ["--role", "implementer"]),
  esc("ref missing", [
    "--role",
    "implementer",
    "--current",
    "a:b@low",
    "--cause",
    "rework",
    "--available",
    known,
  ]),
  esc("coordination out of range", withCurrent("a:b@low", "--coordination", "5")),
  esc("blank available", [
    ...withCurrent("a:b@low").slice(0, 6),
    "--available",
    ",",
    "--current",
    "a:b@low",
  ]),
  esc("bad available entry", [
    "--role",
    "implementer",
    "--ref",
    "PR-42",
    "--cause",
    "rework",
    "--available",
    "x,y:z",
    "--current",
    "a:b@low",
  ]),
  esc("no effort", withCurrent("a:b")),
  esc("unknown effort", withCurrent("a:b@bogus")),
  esc("no separator", withCurrent("model@high")),
  esc("empty current", withCurrent("")),
  esc("provider with a space", withCurrent("a c:b@high")),
  esc("semicolon", withCurrent("a:b;c@high")),
  esc("only an effort", withCurrent("@high")),
  esc("empty model", withCurrent("a:@high")),
  esc("dry run keeps the refusal", withCurrent("nonsense", "--dry-run")),
  esc("a rung needs a decision", withCurrent("codex:gpt-6-2-sol@medium", ...worker), {
    defers: true,
  }),
  esc("slash form needs a decision", withCurrent("codex/gpt-6-2-sol@high", ...worker), {
    defers: true,
  }),
  esc("upper-case effort reaches the catalog", withCurrent("a:b@HIGH")),
  esc(
    "invalid cause has a did-you-mean",
    [
      "--role",
      "implementer",
      "--ref",
      "x",
      "--current",
      "a:b@low",
      "--cause",
      "reworks",
      "--available",
      known,
    ],
    { invalidChoice: "--cause" },
  ),
  esc("ledger present", withCurrent("nonsense"), {
    home: { "ledger.jsonl": "" },
    env: { AO_LEDGER_CACHE: "0" },
  }),
  esc("assets file present", withCurrent("nonsense"), {
    home: { "assets.yaml": "providers: []\n" },
    defers: true,
  }),
];

// A path that exists in no usable way is not an empty sandbox: a dangling link or a regular file
// where a directory should be must defer, whatever the oracle prints for it.
const dangling = (name: string): Record<string, string> => ({ [name]: "no-such-target" });
const blocked = { home: { blocker: "not a directory\n" }, assetsAt: "blocker/assets.yaml" };
const unusable: Array<[string, Partial<Case>]> = [
  ["dangling assets.yaml", { links: dangling("assets.yaml") }],
  ["dangling ledger.jsonl", { links: dangling("ledger.jsonl") }],
  ["dangling plans", { links: dangling("plans") }],
  ["assets directory is a file", blocked],
];
for (const [what, extra] of unusable) {
  cases.push(
    sel(what, ["--available", known], { ...extra, defers: true }),
    dfr(what, ["--ref", "X"], { ...extra, defers: true }),
    esc(what, withCurrent("nonsense"), { ...extra, defers: true }),
  );
}

function lay(dir: string, files: Record<string, string>): void {
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), content);
  }
}

const runners: Record<Kind, (argv: string[], env: RoutingEnv) => RoutingResult> = {
  select: runSelect,
  defer: runDefer,
  escalate: runEscalate,
};

for (const spec of cases) {
  await test(spec.name, () => {
    const sandbox = mkdtempSync(join(tmpdir(), "routing-parity-"));
    try {
      const home = join(sandbox, "home");
      const work = join(sandbox, "work");
      mkdirSync(home);
      mkdirSync(work);
      lay(home, spec.home ?? {});
      lay(work, spec.files ?? {});
      for (const [path, target] of Object.entries(spec.links ?? {}))
        symlinkSync(target, join(home, path));
      const assetsPath = join(home, spec.assetsAt ?? "assets.yaml");
      const env = { cwd: work, assetsPath, repoRoot: work, env: spec.env ?? {} };
      const before = spec.defers === true ? undefined : snapshot(sandbox);
      // The port is pure, so it runs first: the oracle may write files in a deferred case.
      const actual = guardDefer([spec.kind, ...spec.args], () =>
        runners[spec.kind](spec.args, env),
      );
      if (before !== undefined)
        assert.ok(same(before, snapshot(sandbox, before)), "the port must not write");
      const expected = spawnSync(orch.file, [...orch.lead, spec.kind, ...spec.args], {
        cwd: work,
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          HOME: home,
          AGENT_ORCHESTRATION_ASSETS: env.assetsPath,
          // The oracle is Python even though the launcher releases `select`.
          AO_ENGINE: "python",
          LANG: "C.UTF-8",
          PYTHONDONTWRITEBYTECODE: "1",
          ...spec.env,
        },
      });
      if (before === undefined) {
        assert.equal(actual.kind, "defer", spec.name);
        return;
      }
      assert.equal(actual.kind, "handled", JSON.stringify(actual));
      assert.ok(same(before, snapshot(sandbox, before)), "the oracle must not write");
      if (spec.invalidChoice !== undefined) {
        assert.equal(actual.exitCode, 2);
        assert.equal(expected.status, 2);
        assert.equal(actual.stdout, "");
        assert.ok(actual.stderr.includes(`argument ${spec.invalidChoice}: invalid choice:`));
        assert.ok(actual.stderr.includes("valid values:"));
        assert.ok(expected.stderr.includes(`argument ${spec.invalidChoice}: invalid choice:`));
        return;
      }
      assert.equal(actual.stdout, expected.stdout);
      assert.equal(actual.stderr, expected.stderr);
      assert.equal(actual.exitCode, expected.status);
      if (spec.refusal !== undefined) {
        assert.equal(actual.exitCode, 1);
        assert.ok(actual.stdout.startsWith(spec.refusal), actual.stdout);
      }
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });
}
