import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { dispatchSliceA } from "../slice-router/entry.ts";
import { parseSelectOptions } from "./select-options.ts";
import { compare, plain, type Case } from "./select-sandbox.process.test.ts";
import { guarded, handled } from "./types.ts";

const offer = "codex:gpt-6-2-sol";
const work = ["--role", "implementer", "--complexity", "standard", "--risk", "low"];
const orchestrator = ["--role", "orchestrator", "--coordination", "1"];
const rung = ["--override", offer + "@high"];
const reason = ["--reason", "Use the reviewed alternative"];
const row = (name: string, options: string[], python?: string): Case => ({
  name,
  args: ["--available", offer, ...options],
  assets: plain,
  git: true,
  ...(python === undefined ? {} : { python }),
});
const bad = Array.from({ length: 12 }, (_, i) => "broken" + i).join(",");

await compare(
  [
    {
      ...row("full removes the malformed offer cap", ["--full"], "broken11"),
      args: ["--available", bad, "--full"],
    },
    row("full preserves a role refusal", ["--full", "--role", "reviewer"], "required for --role"),
    row("fail-on-low preserves a role refusal", ["--fail-on-low"], "are required for --role"),
    row("fail-on-low with only good pools", [...work, "--fail-on-low"], "action: dispatch "),
    ...["proceed", "defer", "ask"].map((mode) =>
      row("fallback " + mode, [...work, "--fallback=" + mode], "action: dispatch "),
    ),
    ...["stage", "wait", "proceed"].map((mode) =>
      row("below-tier " + mode, [...work, "--below-tier", mode], "action: dispatch "),
    ),
    row(
      "orchestrator ignores fallback",
      [...orchestrator, "--fallback=ask"],
      "note: ignored for --role orchestrator: --fallback\n",
    ),
    row(
      "orchestrator ignores below-tier",
      [...orchestrator, "--below-tier=wait"],
      "note: ignored for --role orchestrator: --below-tier\n",
    ),
    row(
      "orchestrator reports ignored options in declaration order",
      [...orchestrator, "--below-tier=wait", "--fallback=ask", "--risk=high", "--complexity=hard"],
      "note: ignored for --role orchestrator: --complexity, --risk, --fallback, --below-tier\n",
    ),
    row("help alongside an override", [...rung, "--help"], "record a rung override"),
    row("override without reason", [...work, ...rung], "with both --override"),
    row("reason without override", [...work, ...reason], "with both --override"),
    row("override with a blank reason", [...work, ...rung, "--reason=  "], "with both --override"),
    row(
      "override with a phase",
      [...work, ...rung, ...reason, "--phase=plan", "--current=" + offer + "@medium"],
      "without --phase and --current",
    ),
  ],
  [
    row("full detail for a dispatch", [...work, "--full"], "implementer: "),
    { ...row("full detail without assets", ["--full"], "[note] no assets file"), assets: null },
    {
      ...row("fail-on-low with a low pool", [...work, "--fail-on-low"], "action:"),
      assets: plain.replaceAll("status: ok", "status: low"),
    },
    row("override could record a receipt", [...work, ...rung, ...reason], "override recorded"),
    row("malformed override", [...work, "--override=bad", ...reason], "valid effort"),
    row("fallback with UI preference", [...work, "--ui", "--fallback=ask"], "action:"),
    row("below-tier with high risk", [...work, "--risk=high", "--below-tier=wait"], "action:"),
    row("fallback typo", [...work, "--fallback=askk"], "did you mean 'ask'"),
    row("unknown below-tier choice", [...work, "--below-tier=invalid"], "invalid choice:"),
    row("missing fallback choice", [...work, "--fallback"], "expected one argument"),
    row("explicit value for full switch", ["--full=yes"], "ignored explicit argument"),
    row("ambiguous spelling with another option", ["--full", "--fa"], "ambiguous option:"),
    row(
      "unported option alongside a valid flag",
      [...work, "--fallback=ask", "--paths", "src"],
      "action: dispatch ",
    ),
  ],
);

const explicit = (name: string, tail: string[], python?: string): Case => ({
  ...row(name, [...work, ...tail], python),
  env: { _AO_HANDED_OFF: "1" },
  files: { "alt.yaml": plain },
});
await compare(
  [
    {
      ...explicit(
        "explicit assets replace a broken default",
        ["--assets", "alt.yaml"],
        "action: dispatch",
      ),
      assets: "broken: [",
    },
    explicit("last assets wins", ["--assets", "missing", "--assets=alt.yaml"], "action: dispatch"),
    explicit("missing assets value", ["--assets"]),
    explicit("help after valid options", ["--help"], "show this help"),
    explicit("missing value before help", ["--assets", "--help"]),
  ],
  [
    ...[
      ["--plan", "", "--help"],
      ["--plan=", "--help"],
      ["--plan", "   ", "--help"],
      ["--plan", "", "--role", "zzz"],
      ["--plan=", "-h"],
    ].map((args) => ({
      ...explicit("blank plan " + JSON.stringify(args), [], "--plan requires a non-empty path"),
      args,
    })),
    explicit("empty assets", ["--assets="], "requires a non-empty path"),
    explicit("missing override value", ["--override"], "expected one argument"),
    explicit(
      "missing surface value",
      [...rung, ...reason, "--surface-rule"],
      "expected one argument",
    ),
    explicit("help before invalid flags", ["--help", "--assets"], "show this help"),
    explicit(
      "malformed override with surface",
      ["--surface-rule=stacked", "--override=a:b@@low", ...reason],
      "valid effort",
    ),
  ],
);

void test("invalid surface before help is refused natively", () => {
  const result = guarded(() => {
    parseSelectOptions([...work, "--surface-rule=stack", "--help"]);
    return handled(0, []);
  });
  assert.equal(result.kind, "handled");
  assert.equal(result.exitCode, 2);
  assert.ok(result.stderr.includes("argument --surface-rule: invalid choice: 'stack'"));
  assert.ok(result.stderr.includes("valid values:"));
  assert.equal(result.stdout, "");
});

const repoRoot = new URL("../../../", import.meta.url).pathname;
const orchScript = join(repoRoot, "skills/agent-orchestration/scripts/orch.py");
const skipRule = "## Orchestration\n\n- Repo-name: target\n- Review-skip: codex -> src/**\n";
const bothOffers = "codex:gpt-6-2-sol,claude:claude-sonnet-5-5";
const bothAssets =
  "version: 1\nproviders:\n  - id: codex\n    status: ok\n  - id: claude\n    status: ok\n";

function runSelectPathsCase(opts: {
  cwdPolicy?: [string, string];
  repoDirPolicy?: [string, string];
  createRepoDir?: boolean;
  args: (repoDir: string) => string[];
}) {
  const sandbox = mkdtempSync(join(tmpdir(), "select-paths-repo-dir-"));
  try {
    const home = join(sandbox, "home");
    const cwd = join(sandbox, "cwd");
    const target = join(sandbox, "target");
    const assetsPath = join(home, "assets.yaml");
    mkdirSync(home, { recursive: true });
    mkdirSync(cwd, { recursive: true });
    writeFileSync(assetsPath, bothAssets);
    spawnSync("git", ["init", "-q"], { cwd });
    if (opts.cwdPolicy !== undefined) {
      const [file, content] = opts.cwdPolicy;
      mkdirSync(join(cwd, file, ".."), { recursive: true });
      writeFileSync(join(cwd, file), content);
    }
    if (opts.createRepoDir !== false) {
      mkdirSync(target, { recursive: true });
      spawnSync("git", ["init", "-q"], { cwd: target });
      if (opts.repoDirPolicy !== undefined) {
        const [file, content] = opts.repoDirPolicy;
        mkdirSync(join(target, file, ".."), { recursive: true });
        writeFileSync(join(target, file), content);
      }
    }
    const baseEnv = {
      PATH: process.env.PATH,
      HOME: home,
      XDG_STATE_HOME: join(home, "state"),
      AGENT_ORCHESTRATION_ASSETS: assetsPath,
      LANG: "C.UTF-8",
      PYTHONDONTWRITEBYTECODE: "1",
      AO_OFFLINE: "1",
    };
    const args = ["--available", bothOffers, ...opts.args(target)];
    const tsLedger = join(sandbox, "ts.jsonl");
    const pyLedger = join(sandbox, "py.jsonl");
    const native = dispatchSliceA("select", [...args, "--ledger", tsLedger], {
      cwd,
      route: {
        assets: { preferences: { runtime: { engine: "ts" } } },
        env: baseEnv,
        nativeAvailable: true,
        nodeAvailable: true,
      },
    });
    const python = spawnSync(
      "python3",
      ["-I", orchScript, "select", ...args, "--ledger", pyLedger],
      { cwd, env: { ...baseEnv, _AO_HANDED_OFF: "1" }, encoding: "utf8" },
    );
    const tsRows =
      native.status === "handled"
        ? readFileSync(tsLedger, "utf8").replaceAll(tsLedger, "<LEDGER>")
        : "";
    const pyRows = readFileSync(pyLedger, "utf8").replaceAll(pyLedger, "<LEDGER>");
    return { native, python, tsRows, pyRows, tsLedger, pyLedger };
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
}

for (const [name, opts] of [
  [
    "implementer live shape with --paths and --repo-dir",
    {
      args: (r: string) => [
        ...work,
        "--ref",
        "item-1",
        "--repo",
        "target",
        "--repo-dir",
        r,
        "--run-id",
        "r1",
        "--paths",
        "src/a.ts",
      ],
    },
  ],
  [
    "reviewer live shape with --paths and --repo-dir",
    {
      args: (r: string) => [
        "--role",
        "reviewer",
        "--complexity",
        "standard",
        "--risk",
        "low",
        "--implementer",
        "claude:claude-sonnet-5-5",
        "--ref",
        "item-1",
        "--repo",
        "target",
        "--repo-dir",
        r,
        "--run-id",
        "r1",
        "--paths",
        "src/a.ts",
      ],
    },
  ],
  [
    "reviewer ignores Review-skip in target --repo-dir AGENTS.md (Python parity)",
    {
      repoDirPolicy: ["AGENTS.md", skipRule] as [string, string],
      args: (r: string) => [
        "--role",
        "reviewer",
        "--complexity",
        "standard",
        "--risk",
        "low",
        "--implementer",
        "claude:claude-sonnet-5-5",
        "--ref",
        "item-1",
        "--repo",
        "target",
        "--repo-dir",
        r,
        "--run-id",
        "r2",
        "--paths",
        "src/a.ts",
      ],
    },
  ],
  [
    "reviewer ignores Review-skip in target --repo-dir CLAUDE.md (Python parity)",
    {
      repoDirPolicy: ["CLAUDE.md", skipRule] as [string, string],
      args: (r: string) => [
        "--role",
        "reviewer",
        "--complexity",
        "standard",
        "--risk",
        "low",
        "--implementer",
        "claude:claude-sonnet-5-5",
        "--ref",
        "item-1",
        "--repo",
        "target",
        "--repo-dir",
        r,
        "--run-id",
        "r3",
        "--paths",
        "src/a.ts",
      ],
    },
  ],
] as const) {
  void test(name, () => {
    const { native, python, tsRows, pyRows, tsLedger, pyLedger } = runSelectPathsCase(opts);
    assert.equal(native.status, "handled", JSON.stringify(native));
    assert.equal(python.status, 0, python.stdout + python.stderr);
    assert.equal(native.exitCode, python.status);
    assert.equal(
      native.stdout.replaceAll(tsLedger, "<LEDGER>"),
      python.stdout.replaceAll(pyLedger, "<LEDGER>"),
    );
    assert.equal(native.stderr, python.stderr);
    const normRows = (s: string) =>
      s
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          const entry = JSON.parse(line) as Record<string, unknown>;
          delete entry.ts;
          const key = entry.idempotency_key;
          assert.equal(typeof key, "string");
          assert.equal(String(key).length, 32);
          delete entry.idempotency_key;
          return entry;
        });
    assert.deepEqual(normRows(tsRows), normRows(pyRows));
  });
}

void test("reviewer with missing --repo-dir and --paths defers on the repo-dir guard", () => {
  const { native } = runSelectPathsCase({
    createRepoDir: false,
    args: (r: string) => [
      "--role",
      "reviewer",
      "--complexity",
      "standard",
      "--risk",
      "low",
      "--implementer",
      "claude:claude-sonnet-5-5",
      "--ref",
      "item-1",
      "--repo",
      "target",
      "--repo-dir",
      r,
      "--run-id",
      "r4",
      "--paths",
      "src/a.ts",
    ],
  });
  assert.equal(native.status, "defer");
  assert.equal(native.reason, "a --repo-dir below the checkout root needs Python");
});

void test("cwd Review-skip with --paths and --repo-dir still defers cleanly", () => {
  const sandbox = mkdtempSync(join(tmpdir(), "select-paths-cwd-skip-"));
  try {
    const home = join(sandbox, "home");
    const cwd = join(sandbox, "cwd");
    const target = join(sandbox, "target");
    const assetsPath = join(home, "assets.yaml");
    mkdirSync(home, { recursive: true });
    mkdirSync(cwd, { recursive: true });
    mkdirSync(target, { recursive: true });
    writeFileSync(assetsPath, bothAssets);
    spawnSync("git", ["init", "-q"], { cwd });
    spawnSync("git", ["init", "-q"], { cwd: target });
    writeFileSync(join(cwd, "AGENTS.md"), skipRule);
    const result = dispatchSliceA(
      "select",
      [
        "--available",
        bothOffers,
        "--role",
        "reviewer",
        "--complexity",
        "standard",
        "--risk",
        "low",
        "--implementer",
        "claude:claude-sonnet-5-5",
        "--ref",
        "item-1",
        "--repo",
        "target",
        "--repo-dir",
        target,
        "--run-id",
        "r5",
        "--paths",
        "src/a.ts",
      ],
      {
        cwd,
        route: {
          assets: { preferences: { runtime: { engine: "ts" } } },
          env: {
            PATH: process.env.PATH,
            HOME: home,
            XDG_STATE_HOME: join(home, "state"),
            AGENT_ORCHESTRATION_ASSETS: assetsPath,
            LANG: "C.UTF-8",
            PYTHONDONTWRITEBYTECODE: "1",
            AO_OFFLINE: "1",
          },
          nativeAvailable: true,
          nodeAvailable: true,
        },
      },
    );
    assert.equal(result.status, "defer");
    assert.equal(result.reason, "override target needs Python");
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

for (const [label, extra] of [
  ["--repo-dir + --base", ["--repo-dir", "/tmp/repo", "--base", "HEAD"]],
  ["--repo-dir + --head", ["--repo-dir", "/tmp/repo", "--head", "HEAD"]],
  ["--repo-dir + --final-review", ["--repo-dir", "/tmp/repo", "--final-review"]],
  ["orchestrator", [...orchestrator, "--repo-dir", "/tmp/repo"]],
] as const) {
  void test(`--paths with ${label} still defers with --paths needs Python`, () => {
    const result = guarded(() => {
      parseSelectOptions([...work, ...extra, "--paths", "src/a.ts"]);
      return handled(0, []);
    });
    assert.equal(result.kind, "defer");
    assert.equal(result.reason, "--paths needs Python");
  });
}

for (const [label, extra] of [
  ["--base and --head", ["--base", "HEAD~1", "--head", "HEAD"]],
  ["--final-review", ["--final-review"]],
  ["--base=", ["--base="]],
] as const) {
  void test(`--paths with ${label} and no --repo-dir stays native`, () => {
    const result = guarded(() => {
      parseSelectOptions([...work, ...extra, "--paths", "src/a.ts"]);
      return handled(0, []);
    });
    assert.equal(result.kind, "handled");
  });
}
