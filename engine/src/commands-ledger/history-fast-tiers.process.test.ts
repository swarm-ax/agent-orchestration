import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { PROCESS_HANG_TIMEOUT_MS, spawnSync } from "../../tooling/process-timeout.fixture.ts";

const skillDir = new URL("../../../skills/agent-orchestration", import.meta.url);
const orch = new URL("../../../skills/agent-orchestration/scripts/orch.py", import.meta.url);
const cli = new URL("../cli.ts", import.meta.url);
const engineDir = new URL("../../", import.meta.url);

const tk = (thread: string): string => createHash("sha256").update(thread).digest("hex");
const line = (row: Record<string, unknown>): string => JSON.stringify(row) + "\n";

const selectRow = (ref: string): string =>
  line({
    event: "select",
    ts: "2026-12-01T00:00:00Z",
    ref,
    provider: "codex",
    model: "m",
    effort: "low",
    role: "implementer",
  });

const usageRow = (extra: Record<string, unknown> = {}): string =>
  line({
    event: "usage",
    ts: "2026-12-01T00:00:01Z",
    ref: "PR-1",
    role: "implementer",
    tier_thread: "t-1",
    service_tier: "ultrafast",
    usage: { input_tokens: { value: 10, provenance: "observed" } },
    ...extra,
  });

const frictionRow = (thread = "t-1"): string =>
  line({
    event: "friction",
    ts: "2026-12-01T00:00:02Z",
    failure_class: "unapproved-fast-tier",
    thread_key: tk(thread),
  });

const BASE_ASSETS = "providers: []\npreferences:\n  usage: {flag_unapproved_fast: true}\n";
const LOCK_NAME = "ledger.jsonl.write.lock.sqlite";

function createHealthyLock(path: string, version = 1): void {
  const db = new DatabaseSync(path);
  db.exec(
    `CREATE TABLE guard(id INTEGER PRIMARY KEY CHECK(id=1)); INSERT INTO guard VALUES(1); PRAGMA user_version=${version};`,
  );
  db.close();
  chmodSync(path, 0o600);
}

type TreeEntry = { kind: string; mode: number; content: string };

function snapshotDir(dir: string): Record<string, TreeEntry> {
  const out: Record<string, TreeEntry> = {};
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    const st = lstatSync(full);
    if (st.isSymbolicLink())
      out[name] = { kind: "symlink", mode: st.mode & 0o777, content: readlinkSync(full) };
    else if (st.isDirectory()) out[name] = { kind: "dir", mode: st.mode & 0o777, content: "" };
    else
      out[name] = {
        kind: "file",
        mode: st.mode & 0o777,
        content: readFileSync(full).toString("hex"),
      };
  }
  return out;
}

type Box = {
  root: string;
  cfg: string;
  cwd: string;
  state: string;
  assets: string;
  ledger: string;
};

type BoxOpts = {
  repoPolicy?: string;
  withLock?: boolean;
  skillOverride?: string;
};

function makeBox(records: Record<string, string>, opts: BoxOpts = {}): Box {
  const root = mkdtempSync(join(tmpdir(), "history-fast-tiers-"));
  chmodSync(root, 0o700);
  const cfg = join(root, "cfg");
  const cwd = join(root, "repo");
  const state = join(root, "state");
  mkdirSync(cfg, { mode: 0o700 });
  mkdirSync(cwd, { mode: 0o700 });
  mkdirSync(state, { mode: 0o700 });
  const ao = join(state, "agent-orchestration");
  mkdirSync(ao, { mode: 0o700 });
  writeFileSync(join(ao, "host-id"), "host-test-0001\n");
  chmodSync(join(ao, "host-id"), 0o600);
  if (opts.repoPolicy !== undefined) {
    mkdirSync(join(cwd, ".agents"), { recursive: true });
    writeFileSync(join(cwd, ".agents", "orchestration.md"), opts.repoPolicy);
  }
  const assets = join(cfg, "assets.yaml");
  const ledger = join(cfg, "ledger.jsonl");
  writeFileSync(assets, BASE_ASSETS);
  for (const [name, data] of Object.entries(records)) writeFileSync(join(cfg, name), data);
  if (opts.withLock === true) createHealthyLock(ledger + ".write.lock.sqlite");
  return { root, cfg, cwd, state, assets, ledger };
}

function makeSkillCopy(modifyCatalog: (text: string) => string): string {
  const dir = mkdtempSync(join(tmpdir(), "ao-skill-copy-"));
  chmodSync(dir, 0o700);
  writeFileSync(join(dir, "SKILL.md"), readFileSync(join(skillDir.pathname, "SKILL.md"), "utf8"));
  const catalog = readFileSync(join(skillDir.pathname, "catalog.yaml"), "utf8");
  writeFileSync(join(dir, "catalog.yaml"), modifyCatalog(catalog));
  cpSync(join(skillDir.pathname, "scripts"), join(dir, "scripts"), { recursive: true });
  return dir;
}

function invoke(box: Box, args: string[], mode: "py" | "native", skillOverride?: string) {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    HOME: box.root,
    XDG_STATE_HOME: box.state,
    AGENT_ORCHESTRATION_ASSETS: box.assets,
    LANG: "C.UTF-8",
    PYTHONDONTWRITEBYTECODE: "1",
    AO_NO_DAEMON: "1",
  };
  if (skillOverride !== undefined) env.AO_SKILL_DIR = skillOverride;
  if (mode === "py") env._AO_HANDED_OFF = "1";
  else {
    env.AO_ENGINE = "ts";
    env.AO_ENGINE_DIR = engineDir.pathname;
  }
  if (mode === "native") env.AO_ALLOW_PYTHON = "0";
  const binary = mode === "py" ? "python3" : process.execPath;
  const script =
    mode === "py"
      ? skillOverride !== undefined
        ? join(skillOverride, "scripts", "orch.py")
        : orch.pathname
      : cli.pathname;
  const res = spawnSync(binary, [script, "history", ...args], {
    cwd: box.cwd,
    env,
    encoding: "utf8",
    timeout: PROCESS_HANG_TIMEOUT_MS,
  });
  assert.ifError(res.error);
  return { code: res.status, stdout: res.stdout, stderr: res.stderr };
}

function assertMatchesPython(
  args: string[],
  records: Record<string, string>,
  opts: BoxOpts & { expectNoLock?: boolean } = {},
): void {
  const pyBox = makeBox(records, opts);
  const tsBox = makeBox(records, opts);
  try {
    const py = invoke(pyBox, args, "py", opts.skillOverride);
    const ts = invoke(tsBox, args, "native", opts.skillOverride);
    assert.deepEqual([ts.code, ts.stdout, ts.stderr], [py.code, py.stdout, py.stderr]);
    if (opts.expectNoLock === true) {
      assert.equal(readdirSync(tsBox.cfg).includes(LOCK_NAME), false);
      assert.equal(readdirSync(pyBox.cfg).includes(LOCK_NAME), false);
    }
    assert.deepEqual(
      snapshotDir(join(tsBox.state, "agent-orchestration")),
      snapshotDir(join(pyBox.state, "agent-orchestration")),
    );
  } finally {
    rmSync(pyBox.root, { recursive: true, force: true });
    rmSync(tsBox.root, { recursive: true, force: true });
  }
}

function assertDefers(args: string[], records: Record<string, string>, opts: BoxOpts = {}): void {
  const box = makeBox(records, opts);
  try {
    const beforeCfg = snapshotDir(box.cfg);
    const beforeState = snapshotDir(join(box.state, "agent-orchestration"));
    const ts = invoke(box, args, "native", opts.skillOverride);
    assert.equal(ts.code, 1, `expected defer, got stdout=${ts.stdout} stderr=${ts.stderr}`);
    assert.ok(ts.stderr.includes("not ported to the engine"), ts.stderr);
    assert.deepEqual(snapshotDir(box.cfg), beforeCfg);
    assert.deepEqual(snapshotDir(join(box.state, "agent-orchestration")), beforeState);
  } finally {
    rmSync(box.root, { recursive: true, force: true });
  }
}

for (const args of [[], ["--usage"]] as string[][]) {
  const label = args.length === 0 ? "history" : "history --usage";

  void test(`${label}: answers recorded ultrafast run matching Python`, () => {
    assertMatchesPython(
      args,
      { "ledger.jsonl": selectRow("PR-1") + usageRow({ provider: "codex" }) + frictionRow() },
      { withLock: true },
    );
  });

  void test(`${label}: counts repeated threads and deduplicates thread count`, () => {
    assertMatchesPython(
      args,
      {
        "ledger.jsonl":
          selectRow("PR-1") +
          usageRow({ provider: "codex", tier_thread: "t-1" }) +
          usageRow({ provider: "codex", tier_thread: "t-1" }) +
          usageRow({ provider: "codex", tier_thread: "t-2" }) +
          frictionRow("t-1") +
          frictionRow("t-2"),
      },
      { withLock: true },
    );
  });

  void test(`${label}: --last 1 skips older fast run without touching lock`, () => {
    assertMatchesPython(
      [...args, "--last", "1"],
      {
        "ledger.jsonl":
          usageRow({ provider: "codex", tier_thread: "old-unrec" }) +
          usageRow({ provider: "codex", service_tier: "standard", tier_thread: "t-2" }),
      },
      { expectNoLock: true },
    );
  });

  void test(`${label}: --last 2 keeps fast run inside window`, () => {
    assertMatchesPython(
      [...args, "--last", "2"],
      {
        "ledger.jsonl":
          usageRow({ provider: "codex", service_tier: "standard", tier_thread: "t-0" }) +
          usageRow({ provider: "codex", tier_thread: "t-1" }) +
          usageRow({ provider: "codex", service_tier: "standard", tier_thread: "t-2" }) +
          frictionRow("t-1"),
      },
      { withLock: true },
    );
  });

  void test(`${label}: --last 0 does not touch catalog or lock`, () => {
    assertMatchesPython(
      [...args, "--last", "0"],
      {
        "catalog.local.yaml": "index_versions: 1\n",
        "ledger.jsonl": usageRow({ provider: "codex" }),
      },
      { expectNoLock: true },
    );
  });

  void test(`${label}: policy precedence (true vs assets false, false vs assets true)`, () => {
    assertMatchesPython(
      args,
      {
        "assets.yaml": "providers: []\npreferences:\n  usage: {flag_unapproved_fast: false}\n",
        "ledger.jsonl": usageRow({ provider: "codex" }) + frictionRow(),
      },
      { repoPolicy: '- Usage: {"flag_unapproved_fast": true}\n', withLock: true },
    );
    assertMatchesPython(
      args,
      {
        "catalog.local.yaml": "index_versions: 1\n",
        "ledger.jsonl": usageRow({ provider: "codex" }),
      },
      { repoPolicy: '- Usage: {"flag_unapproved_fast": false}\n', expectNoLock: true },
    );
  });

  // Effective catalog: AO_SKILL_DIR with ultrafast marked standard vs without it.
  void test(`${label}: AO_SKILL_DIR marking ultrafast standard emits zero note and zero lock`, () => {
    const customSkill = makeSkillCopy((text) =>
      text.replace(
        "codex: {fast_quota_multiplier: 2.5, standard_service_tiers: [default, standard, flex, auto]",
        "codex: {fast_quota_multiplier: 2.5, standard_service_tiers: [default, standard, flex, auto, ultrafast]",
      ),
    );
    try {
      assertMatchesPython(
        args,
        { "ledger.jsonl": selectRow("PR-1") + usageRow({ provider: "codex" }) + frictionRow() },
        { skillOverride: customSkill, expectNoLock: true },
      );
    } finally {
      rmSync(customSkill, { recursive: true, force: true });
    }
  });

  void test(`${label}: AO_SKILL_DIR without ultrafast emits single note for recorded fast run`, () => {
    const customSkill = makeSkillCopy((text) => text);
    try {
      assertMatchesPython(
        args,
        { "ledger.jsonl": selectRow("PR-1") + usageRow({ provider: "codex" }) + frictionRow() },
        { skillOverride: customSkill, withLock: true },
      );
    } finally {
      rmSync(customSkill, { recursive: true, force: true });
    }
  });

  // Local catalog variations.
  const localCatalogCases: [string, Record<string, string>, boolean][] = [
    [
      "adds ultrafast (standard, zero lock)",
      {
        "catalog.local.yaml":
          "quirks:\n  codex: {standard_service_tiers: [default, standard, flex, auto, ultrafast]}\n",
        "ledger.jsonl": usageRow({ provider: "codex", service_tier: "ultrafast" }),
      },
      true,
    ],
    [
      "removes ultrafast (recorded fast, note + lock)",
      {
        "catalog.local.yaml":
          "quirks:\n  codex: {standard_service_tiers: [default, standard, flex, auto]}\n",
        "ledger.jsonl": usageRow({ provider: "codex", service_tier: "ultrafast" }) + frictionRow(),
      },
      false,
    ],
    [
      "empty codex/openai quirks (flex becomes fast, standard stays standard)",
      {
        "catalog.local.yaml": "quirks:\n  codex: {}\n  openai: {}\n",
        "ledger.jsonl":
          usageRow({ provider: "codex", service_tier: "flex", tier_thread: "t-1" }) +
          usageRow({ provider: "codex", service_tier: "standard", tier_thread: "t-2" }) +
          frictionRow("t-1"),
      },
      false,
    ],
    [
      "empty standard_service_tiers list (even standard is fast!)",
      {
        "catalog.local.yaml": "quirks:\n  codex: {standard_service_tiers: []}\n",
        "ledger.jsonl": usageRow({ provider: "codex", service_tier: "standard" }) + frictionRow(),
      },
      false,
    ],
    [
      "multiplier-only change does not defer",
      {
        "catalog.local.yaml":
          "quirks:\n  codex: {fast_quota_multiplier: 9, standard_service_tiers: [default, standard, flex, auto], t3_tier_option: serviceTier}\n",
        "ledger.jsonl":
          usageRow({ provider: "codex", service_tier: "flex", tier_thread: "t-0" }) +
          usageRow({ provider: "codex", service_tier: "ultrafast", tier_thread: "t-1" }) +
          frictionRow("t-1"),
      },
      false,
    ],
    [
      "explicit priority marked standard",
      {
        "catalog.local.yaml":
          "quirks:\n  codex: {standard_service_tiers: [default, standard, flex, auto, priority]}\n",
        "ledger.jsonl": usageRow({ provider: "codex", service_tier: "priority" }),
      },
      true,
    ],
    [
      "catalog without flex classifies codex flex as fast",
      {
        "catalog.local.yaml":
          "quirks:\n  codex: {standard_service_tiers: [default, standard, auto]}\n",
        "ledger.jsonl": usageRow({ provider: "codex", service_tier: "flex" }) + frictionRow(),
      },
      false,
    ],
  ];

  for (const [name, records, expectNoLock] of localCatalogCases) {
    void test(`${label} catalog: ${name}`, () => {
      assertMatchesPython(args, records, {
        withLock: !expectNoLock,
        expectNoLock,
      });
    });
  }

  // R1 provider / source / pool / driver / model family matrix.
  const r1Matrix: [string, Record<string, string>, boolean][] = [
    [
      "codex + flex (standard)",
      { "ledger.jsonl": usageRow({ provider: "codex", service_tier: "flex" }) },
      true,
    ],
    [
      "openai + flex (standard)",
      { "ledger.jsonl": usageRow({ provider: "openai", service_tier: "flex" }) },
      true,
    ],
    [
      "claude + flex (recorded fast)",
      { "ledger.jsonl": usageRow({ provider: "claude", service_tier: "flex" }) + frictionRow() },
      false,
    ],
    [
      "anthropic + flex (recorded fast)",
      { "ledger.jsonl": usageRow({ provider: "anthropic", service_tier: "flex" }) + frictionRow() },
      false,
    ],
    [
      "pool-1 by probe.kind codex + flex (standard)",
      {
        "assets.yaml":
          "providers:\n  - id: pool-1\n    probe: {kind: codex}\npreferences:\n  usage: {flag_unapproved_fast: true}\n",
        "ledger.jsonl": usageRow({ provider: "pool-1", service_tier: "flex" }),
      },
      true,
    ],
    [
      "t3 without provider + driver codex + flex (no providers, standard)",
      {
        "ledger.jsonl": usageRow({ source: "t3", provider_driver: "codex", service_tier: "flex" }),
      },
      true,
    ],
    [
      "t3 without provider + driver claude + flex (no providers, standard)",
      {
        "ledger.jsonl": usageRow({ source: "t3", provider_driver: "claude", service_tier: "flex" }),
      },
      true,
    ],
    [
      "t3 with unconfigured pool + model family anthropic",
      {
        "catalog.local.yaml":
          "quirks:\n  anthropic: {standard_service_tiers: [default, standard, auto, calm]}\n",
        "ledger.jsonl":
          usageRow({
            source: "t3",
            provider: "pool-x",
            model: "claude-opus-5-6",
            service_tier: "calm",
            tier_thread: "t-1",
          }) +
          usageRow({
            source: "t3",
            provider: "pool-x",
            model: "gpt-5",
            service_tier: "calm",
            tier_thread: "t-2",
          }) +
          frictionRow("t-2"),
      },
      false,
    ],
    [
      "t3 with configured pool ignores model family",
      {
        "assets.yaml":
          "providers:\n  - id: pool-x\npreferences:\n  usage: {flag_unapproved_fast: true}\n",
        "catalog.local.yaml":
          "quirks:\n  anthropic: {standard_service_tiers: [default, standard, auto, calm]}\n",
        "ledger.jsonl":
          usageRow({
            source: "t3",
            provider: "pool-x",
            model: "claude-opus-5-6",
            service_tier: "calm",
          }) + frictionRow(),
      },
      false,
    ],
    [
      "source claude + provider CODEX + flex (backend claude wins, fast)",
      {
        "ledger.jsonl":
          usageRow({ source: "claude", provider: "CODEX", service_tier: "flex" }) + frictionRow(),
      },
      false,
    ],
    [
      "sole codex pool named claude + flex (pool key claude wins, fast)",
      {
        "assets.yaml":
          "providers:\n  - id: claude\n    probe: {kind: codex}\npreferences:\n  usage: {flag_unapproved_fast: true}\n",
        "ledger.jsonl": usageRow({ source: "codex", service_tier: "flex" }) + frictionRow(),
      },
      false,
    ],
    [
      "two disagreeing codex pools (one keeps flex standard => not fast)",
      {
        "assets.yaml":
          "providers:\n  - id: pool-a\n    probe: {kind: codex}\n  - id: pool-b\n    probe: {kind: codex}\npreferences:\n  usage: {flag_unapproved_fast: true}\n",
        "catalog.local.yaml":
          "quirks:\n  pool-a: {standard_service_tiers: [default, standard, auto, flex]}\n  pool-b: {standard_service_tiers: [default, standard, auto]}\n",
        "ledger.jsonl": usageRow({ source: "codex", service_tier: "flex" }),
      },
      true,
    ],
  ];

  for (const [name, records, expectNoLock] of r1Matrix) {
    void test(`${label} R1: ${name}`, () => {
      assertMatchesPython(args, records, { withLock: !expectNoLock, expectNoLock });
    });
  }

  // Defer cases (must leave cfg and state completely untouched).
  void test(`${label}: defers unrecorded fast run`, () => {
    assertDefers(args, { "ledger.jsonl": usageRow({ provider: "codex" }) });
  });

  void test(`${label}: defers non-empty approved_fast`, () => {
    assertDefers(args, {
      "assets.yaml":
        "providers: []\npreferences:\n  approved_fast:\n    - target: codex\n      until: 2030-01-01\n  usage: {flag_unapproved_fast: true}\n",
      "ledger.jsonl": usageRow({ provider: "codex" }) + frictionRow(),
    });
  });

  void test(`${label}: defers slash provider ID (my/pool)`, () => {
    assertDefers(args, { "ledger.jsonl": usageRow({ provider: "my/pool" }) + frictionRow() });
  });

  void test(`${label}: defers non-ASCII service_tier "ſtandard"`, () => {
    assertDefers(args, {
      "ledger.jsonl":
        usageRow({ provider: "codex", service_tier: "\u017ftandard" }) + frictionRow(),
    });
  });

  void test(`${label}: ignores an invalid non-ASCII tier_thread`, () => {
    assertMatchesPython(
      args,
      { "ledger.jsonl": usageRow({ provider: "codex", tier_thread: "t-ñ" }) + frictionRow() },
      { expectNoLock: true },
    );
  });
}
