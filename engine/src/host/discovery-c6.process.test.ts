import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import { parseYaml, type YamlMap } from "../core/yaml.ts";
import { buildDiscoveryCache, discoveryCachePath, writeDiscoveryCache } from "./discovery.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const CLI = join(REPO_ROOT, "engine/src/cli.ts");
const NATIVE = join(REPO_ROOT, "engine/src/native.ts");
const PY_ORCH = join(REPO_ROOT, "skills/agent-orchestration/scripts/orch.py");
const ENTRIES = [
  ["cli.ts", CLI],
  ["native.ts", NATIVE],
] as const;

const TWO_PROVIDER_ASSETS = `version: 1
updated: 2026-12-25T00:00:00+00:00
providers:
  - { id: claude, status: ok, policy: normal, probe: { kind: claude } }
  - { id: codex, status: ok, policy: normal, probe: { kind: codex } }
  - { id: antigravity, status: ok, policy: normal, probe: { kind: antigravity } }
harnesses:
  t3:
    providers: { claude: {}, codex: {}, antigravity: {} }
`;

const EXHAUSTED_CLAUDE_ASSETS = `version: 1
updated: 2026-12-25T00:00:00+00:00
providers:
  - { id: claude, status: exhausted, exhausted_until: "2099-01-01T00:00:00+00:00", policy: normal, probe: { kind: claude } }
  - { id: codex, status: ok, policy: normal, probe: { kind: codex } }
`;

function withTemp(run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "ao-618-c6-"));
  try {
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function isoEnv(
  dir: string,
  assets: string,
  extra: Record<string, string | undefined> = {},
): NodeJS.ProcessEnv {
  const out: Record<string, string | undefined> = {
    ...process.env,
    HOME: dir,
    XDG_STATE_HOME: join(dir, "state"),
    XDG_CONFIG_HOME: join(dir, "config"),
    XDG_CACHE_HOME: join(dir, "cache"),
    AGENT_ORCHESTRATION_ASSETS: assets,
    AO_ENGINE: undefined,
    AO_OFFLINE: undefined,
    AO_NATIVE: undefined,
    AO_BIN_PATH: undefined,
    _AO_RELEASED: undefined,
    _AO_HANDED_OFF: undefined,
    T3CODE_THREAD_ID: "t-618",
    T3_ENVIRONMENT_ID: undefined,
    AGENT_ORCHESTRATION_HARNESS: undefined,
    ...extra,
  };
  for (const [k, v] of Object.entries(out)) if (v === undefined) delete out[k];
  return out;
}

const runEntry = (entry: string, args: readonly string[], cwd: string, env: NodeJS.ProcessEnv) =>
  spawnSync(process.execPath, [entry, ...args], { cwd, env, encoding: "utf8" });

const runPy = (args: readonly string[], cwd: string, env: NodeJS.ProcessEnv) =>
  spawnSync("python3", [PY_ORCH, ...args], {
    cwd,
    env: { ...env, AO_ENGINE: "python", _AO_HANDED_OFF: "1" },
    encoding: "utf8",
  });

function writeCache(
  env: NodeJS.ProcessEnv,
  assetsYaml: string,
  providers: { id: string; can_run_child: boolean; models: string[] }[],
  now = new Date(),
): void {
  const path = discoveryCachePath({ harness: "t3", env });
  writeDiscoveryCache(
    path,
    buildDiscoveryCache({
      harness: "t3",
      source: "file",
      assets: parseYaml(assetsYaml) as YamlMap,
      providers,
      now,
    }),
  );
}

const BASE_REV = [
  "select",
  "--role",
  "reviewer",
  "--implementer",
  "claude-opus-5-5",
  "--complexity",
  "standard",
  "--risk",
  "low",
  "--available",
  "claude:claude-sonnet-5-5",
];

void test("§5.6: C6 holds engine-answered same-family review with fresh cache (0 ledger rows), after cap/arg checks", () => {
  withTemp((dir) => {
    spawnSync("git", ["init", "-q"], { cwd: dir });
    spawnSync("git", ["remote", "add", "origin", "https://github.com/org/demo.git"], { cwd: dir });
    const plainYaml = `version: 1
updated: 2026-12-25T00:00:00+00:00
providers:
  - { id: claude, status: ok, policy: normal }
  - { id: codex, status: ok, policy: normal }
  - { id: antigravity, status: ok, policy: normal }
`;
    const plainAssets = join(dir, "plain-assets.yaml");
    writeFileSync(plainAssets, plainYaml, "utf8");
    const env = isoEnv(dir, plainAssets, { AO_ENGINE: "ts" });
    writeCache(env, plainYaml, [
      { id: "claude", can_run_child: true, models: ["claude-opus-5-5", "claude-sonnet-5-5"] },
      { id: "codex", can_run_child: true, models: ["gpt-6-2-sol"] },
      { id: "antigravity", can_run_child: true, models: ["gemini-4-neon"] },
    ]);
    const ledger = join(dir, "ledger.jsonl");
    const capRows = [1, 2, 3].map((n) =>
      JSON.stringify({
        ts: `2026-12-25T0${n}:00:00+00:00`,
        event: "review-round",
        repo: "demo",
        ref: "item-cap",
        run_id: `run-${n}`,
        ref_identity: { version: 1, kind: "local", namespace: "demo", local_id: "item-cap" },
        round: n,
        verdict: "findings",
        reviewer: "codex/gpt-6-2-sol@high",
        implementer: "claude-opus-5-5",
      }),
    );
    writeFileSync(ledger, capRows.join("\n") + "\n", "utf8");

    // 1. Engine-answered same-family (stage 2) -> exit 1, 0 ledger rows added
    const itemArgs = [...BASE_REV, "--ref", "item-c6", "--repo", "demo"];
    for (const [label, entry] of ENTRIES) {
      const held = runEntry(entry, itemArgs, dir, env);
      assert.equal(held.status, 1, `C6 ${label}: out=${held.stdout} err=${held.stderr}`);
      assert.ok(held.stdout.includes("same-family") && held.stdout.includes("codex"), held.stdout);
      assert.ok(held.stdout.includes("action:"), held.stdout);
    }
    assert.equal(readFileSync(ledger, "utf8").trim().split("\n").length, 3);

    // 2. Engine-answered hard/high same-family (stage 3) -> exit 1, 0 ledger rows added
    const hhHeld = runEntry(
      CLI,
      [
        "select",
        "--role",
        "reviewer",
        "--implementer",
        "claude-opus-5-5",
        "--complexity",
        "hard",
        "--risk",
        "high",
        "--available",
        "claude:claude-opus-5-5",
        "--ref",
        "item-hh",
        "--repo",
        "demo",
      ],
      dir,
      env,
    );
    assert.equal(hhHeld.status, 1, `${hhHeld.stdout}\n${hhHeld.stderr}`);
    assert.ok(hhHeld.stdout.includes("antigravity") && !hhHeld.stdout.includes("codex"));
    assert.equal(readFileSync(ledger, "utf8").trim().split("\n").length, 3);

    // 3. Engine-answered manual_reset:true (status: ok) -> exit 1, 0 ledger rows added
    const mrDir = join(dir, "mr-ok");
    mkdirSync(mrDir, { recursive: true });
    const mrAssets = join(mrDir, "assets.yaml");
    const mrYaml = `version: 1
updated: 2026-12-25T00:00:00+00:00
providers:
  - { id: claude, status: ok, policy: normal, manual_reset: true }
  - { id: codex, status: ok, policy: normal }
`;
    writeFileSync(mrAssets, mrYaml, "utf8");
    const mrEnv = isoEnv(dir, mrAssets, { AO_ENGINE: "ts", XDG_STATE_HOME: join(mrDir, "state") });
    writeCache(mrEnv, mrYaml, [
      { id: "claude", can_run_child: true, models: ["claude-sonnet-5-5"] },
      { id: "codex", can_run_child: true, models: ["gpt-6-2-sol"] },
    ]);
    const rMr = runEntry(CLI, [...BASE_REV, "--ref", "item-mr-ok", "--repo", "demo"], dir, mrEnv);
    assert.equal(rMr.status, 1, `${rMr.stdout}\n${rMr.stderr}`);
    assert.ok(rMr.stdout.includes("same-family") && rMr.stdout.includes("codex"));
    assert.equal(existsSync(join(mrDir, "ledger.jsonl")), false);

    // 4. Cap exit 3 and argument errors win over C6
    const capArgs = [...BASE_REV, "--ref", "item-cap", "--repo", "demo"];
    const rCap = runEntry(CLI, capArgs, dir, env);
    const pyCap = runPy(capArgs, dir, env);
    assert.deepEqual([rCap.status, rCap.stdout, rCap.stderr], [3, pyCap.stdout, ""]);
    assert.equal(readFileSync(ledger, "utf8").trim().split("\n").length, 3);

    const badRole = [
      "select",
      "--role",
      "reviewer",
      "--complexity",
      "standard",
      "--risk",
      "low",
      "--available",
      "claude:claude-sonnet-5-5",
    ];
    const rBad = runEntry(CLI, badRole, dir, env);
    const pyBad = runPy(badRole, dir, env);
    assert.deepEqual([rBad.status, rBad.stdout, rBad.stderr], [1, pyBad.stdout, pyBad.stderr]);

    // 5. No hold: --exclude-provider, missing cache, stale cache, or omitted model below floor
    const exclArgs = [
      ...itemArgs,
      "--exclude-provider",
      "codex",
      "--exclude-provider",
      "antigravity",
    ];
    const rExcl = runEntry(CLI, exclArgs, dir, env);
    const pyExcl = runPy(exclArgs, dir, env);
    assert.equal(rExcl.status, 0, `${rExcl.stdout}\n${rExcl.stderr}`);
    assert.equal(rExcl.stdout, pyExcl.stdout);
    assert.equal(rExcl.stderr, "");

    const coldEnv = isoEnv(dir, plainAssets, {
      AO_ENGINE: "ts",
      XDG_STATE_HOME: join(dir, "state-cold"),
    });
    const rCold = runEntry(
      CLI,
      [...BASE_REV, "--ref", "item-cold", "--repo", "demo"],
      dir,
      coldEnv,
    );
    const pyCold = runPy([...BASE_REV, "--ref", "item-cold-py", "--repo", "demo"], dir, coldEnv);
    assert.equal(rCold.status, 0, `${rCold.stdout}\n${rCold.stderr}`);
    assert.equal(rCold.stdout, pyCold.stdout);

    const staleEnv = isoEnv(dir, plainAssets, {
      AO_ENGINE: "ts",
      XDG_STATE_HOME: join(dir, "state-stale"),
    });
    writeCache(
      staleEnv,
      plainYaml,
      [
        { id: "claude", can_run_child: true, models: ["claude-sonnet-5-5"] },
        { id: "codex", can_run_child: true, models: ["gpt-6-2-sol"] },
      ],
      new Date("2020-01-01T00:00:00.000Z"),
    );
    const rStale = runEntry(
      CLI,
      [...BASE_REV, "--ref", "item-stale", "--repo", "demo"],
      dir,
      staleEnv,
    );
    assert.equal(rStale.status, 0, `${rStale.stdout}\n${rStale.stderr}`);
    assert.equal(rStale.stdout, pyCold.stdout);

    const lowEnv = isoEnv(dir, plainAssets, {
      AO_ENGINE: "ts",
      XDG_STATE_HOME: join(dir, "state-low"),
    });
    writeCache(lowEnv, plainYaml, [
      { id: "claude", can_run_child: true, models: ["claude-sonnet-5-5"] },
      { id: "codex", can_run_child: true, models: ["gpt-6-luna"] },
    ]);
    const rLow = runEntry(CLI, [...BASE_REV, "--ref", "item-low", "--repo", "demo"], dir, lowEnv);
    assert.equal(rLow.status, 0, `${rLow.stdout}\n${rLow.stderr}`);
    assert.equal(rLow.stdout, pyCold.stdout);
  });
});

void test("§5.6: C6 never intercepts delegated calls or pre-PROVEN hybrid", () => {
  withTemp((dir) => {
    spawnSync("git", ["init", "-q"], { cwd: dir });
    spawnSync("git", ["remote", "add", "origin", "https://github.com/org/demo.git"], { cwd: dir });
    const plainYaml = `version: 1
updated: 2026-12-25T00:00:00+00:00
providers:
  - { id: claude, status: ok, policy: normal }
  - { id: codex, status: ok, policy: normal }
`;
    const plainAssets = join(dir, "plain-assets.yaml");
    writeFileSync(plainAssets, plainYaml, "utf8");
    const tsEnv = isoEnv(dir, plainAssets, { AO_ENGINE: "ts" });
    writeCache(tsEnv, plainYaml, [
      { id: "claude", can_run_child: true, models: ["claude-opus-5-5", "claude-sonnet-5-5"] },
      { id: "codex", can_run_child: true, models: ["gpt-6-2-sol"] },
    ]);

    // 1. Pre-PROVEN hybrid passes engine-answered same-family call to Python untouched
    const hybArgs = [...BASE_REV, "--ref", "item-hyb", "--repo", "demo"];
    const rHyb = runEntry(CLI, hybArgs, dir, { ...tsEnv, AO_ENGINE: "hybrid" });
    const pyHyb = runPy([...BASE_REV, "--ref", "item-hyb-py", "--repo", "demo"], dir, tsEnv);
    assert.equal(rHyb.status, pyHyb.status, `${rHyb.stdout}\n${rHyb.stderr}`);
    assert.equal(rHyb.stdout, pyHyb.stdout);

    // 2. Delegated calls in ts (below-floor hard/high, --full, --phase, no --ref) match Python
    const delegated: readonly (readonly [string, readonly string[]])[] = [
      [
        "below-floor hard/high",
        [
          "select",
          "--role",
          "reviewer",
          "--implementer",
          "claude-opus-5-5",
          "--complexity",
          "hard",
          "--risk",
          "high",
          "--available",
          "claude:claude-sonnet-5-5",
          "--ref",
          "item-bf",
          "--repo",
          "demo",
        ],
      ],
      ["--full", [...BASE_REV, "--full", "--ref", "item-full", "--repo", "demo"]],
      ["--phase", [...BASE_REV, "--phase", "review", "--ref", "item-phase", "--repo", "demo"]],
      ["no --ref", BASE_REV],
    ];
    for (const [name, args] of delegated) {
      const r = runEntry(CLI, args, dir, tsEnv);
      const p = runPy(args, dir, tsEnv);
      assert.equal(r.status, p.status, `${name}: ${r.stdout}\n${r.stderr}`);
      assert.equal(r.stdout, p.stdout, `${name}: stdout`);
    }

    // 3. preserve, manual_reset exhausted (3), harnesses, invalid policy, and exhausted (4)
    const cases: readonly (readonly [string, string, number])[] = [
      [
        "preserve",
        `version: 1\nupdated: 2026-12-25T00:00:00+00:00\nproviders:\n  - { id: claude, status: ok, policy: preserve }\n  - { id: codex, status: ok, policy: normal }\n`,
        0,
      ],
      [
        "manual_reset exhausted",
        `version: 1\nupdated: 2026-12-25T00:00:00+00:00\nproviders:\n  - { id: claude, status: exhausted, exhausted_until: "2099-01-01T00:00:00+00:00", policy: normal, manual_reset: true }\n  - { id: codex, status: ok, policy: normal }\n`,
        3,
      ],
      ["harnesses", TWO_PROVIDER_ASSETS, 0],
      [
        "invalid policy",
        `version: 1\nupdated: 2026-12-25T00:00:00+00:00\nproviders:\n  - { id: claude, status: ok, policy: 123 }\n  - { id: codex, status: ok, policy: normal }\n`,
        3,
      ],
      ["exhausted", EXHAUSTED_CLAUDE_ASSETS, 4],
    ];
    for (const [name, yaml, wantRc] of cases) {
      const slug = name.replaceAll(" ", "-");
      const sub = join(dir, `case-${slug}`);
      mkdirSync(sub, { recursive: true });
      const aPath = join(sub, "assets.yaml");
      writeFileSync(aPath, yaml, "utf8");
      const cEnv = isoEnv(dir, aPath, { AO_ENGINE: "ts", XDG_STATE_HOME: join(sub, "state") });
      writeCache(cEnv, yaml, [
        { id: "claude", can_run_child: true, models: ["claude-opus-5-5", "claude-sonnet-5-5"] },
        { id: "codex", can_run_child: true, models: ["gpt-6-2-sol"] },
      ]);
      const args = [...BASE_REV, "--ref", `item-${slug}`, "--repo", "demo"];
      const r = runEntry(CLI, args, dir, cEnv);
      writeFileSync(aPath, yaml, "utf8");
      const p = runPy(args, dir, cEnv);
      assert.equal(r.status, wantRc, `${name}: ${r.stdout}\n${r.stderr}`);
      assert.equal(r.status, p.status, `${name}: rc vs py`);
      assert.equal(r.stdout, p.stdout, `${name}: stdout vs py`);
    }

    // 4. Unreadable policy (.agents/orchestration.md is a directory) defers to Python untouched
    const badRepo = join(dir, "bad-repo");
    mkdirSync(join(badRepo, ".agents", "orchestration.md"), { recursive: true });
    spawnSync("git", ["init", "-q"], { cwd: badRepo });
    const badArgs = [...BASE_REV, "--ref", "item-pol", "--repo", "demo"];
    const rPol = runEntry(CLI, badArgs, badRepo, tsEnv);
    const pPol = runPy(badArgs, badRepo, tsEnv);
    assert.equal(rPol.status, pPol.status, `${rPol.stdout}\n${rPol.stderr}`);
    assert.equal(rPol.stdout, pPol.stdout);
  });
});
