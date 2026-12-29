// Differential parity of the ported `check` against `python3 -I orch.py check`: what the port
// handles must match byte for byte apart from TS retirement warnings.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { guardDefer } from "../../../tooling/parity/write-guard.ts";
import { parseYaml, type YamlMap } from "../../core/entry.ts";
import { plainAssets } from "./check-data.ts";
import { runOpsCommand } from "./entry.ts";

const { testCliEntry } = await import("../../../tooling/test-cli-entry.ts");

const root = new URL("../../../../", import.meta.url).pathname;
const orch = join(root, "skills/agent-orchestration/scripts/orch.py");
const example = join(root, "skills/agent-orchestration/assets/assets.example.yaml");
const shipped = readFileSync(example, "utf8");
const OK = "ok: catalog and assets valid\n";

type Case = {
  name: string;
  args?: string[];
  files?: Record<string, string>;
  env?: Record<string, string>;
  defers?: boolean;
  oldGh?: boolean;
  repoRoot?: boolean;
};

const assets = (body: string): Partial<Case> => ({
  args: ["--assets", "a.yaml"],
  files: { "work/a.yaml": body },
});
const prefs = (body: string): Partial<Case> => assets(`preferences:\n  ${body}\n`);
const providers = (...rows: string[]): Partial<Case> =>
  assets(`providers:\n${rows.map((row) => `  - ${row}\n`).join("")}`);
const host = (files: Record<string, string>, over: Partial<Case> = {}): Partial<Case> => ({
  args: ["--assets", example],
  files,
  ...over,
});
const handled = (name: string, extra: Partial<Case>): Case => ({ name, ...extra });
const deferred = (name: string, extra: Partial<Case>): Case => ({ name, ...extra, defers: true });
const record = (value: unknown): Record<string, string> => ({
  "home/.agents/.skill-lock.json": JSON.stringify(value),
});
const lock = (updatedAt: string): Record<string, string> =>
  record({ skills: { "agent-orchestration": { updatedAt } } });

const overlap = (blocked: string): string =>
  `{id: a, groups: [{${blocked}, policy: avoid}, {name: quota, used_percent: 1, models: [new-model]}]}`;
const overlaps = [
  overlap("name: blocked, models: [vendor/new-model]"),
  overlap("name: blocked, models: [new-model-2026-12-01]"),
  overlap("name: new-model"),
];

const hostShape = readFileSync(
  join(root, "engine/src/slice-router/host-shape/home/.config/agent-orchestration/assets.yaml"),
  "utf8",
);

const cases: Case[] = [
  handled("Unicode host assets", assets(hostShape)),
  handled("Unicode host assets with full output", {
    ...assets(hostShape),
    args: ["--assets", "a.yaml", "--full"],
  }),
  deferred(
    "ambiguous scoped aliases",
    assets(
      "providers:\n  - {id: a, aliases: {t3: [shared]}}\n  - {id: b, aliases: {other: [shared]}}\n",
    ),
  ),
  deferred(
    "Unicode alias collision",
    assets('preferences:\n  ledger:\n    repo_aliases: {"é": one, "é": two}\n'),
  ),
  handled("help with exact formatting", { args: ["--help"] }),
  handled("unknown flag", { args: ["--nope"] }),
  deferred("another unknown flag", { args: ["--fulx"] }),
  deferred("help with a value", { args: ["--help=x"] }),
  deferred("help with an unknown flag", { args: ["--help", "--nope"] }),
  deferred("unknown flag with a value", { args: ["--nope=1"] }),
  deferred("missing flag value", { args: ["--assets"] }),
  handled("example from the repository root, as CI runs it", {
    args: ["--assets", "skills/agent-orchestration/assets/assets.example.yaml"],
    repoRoot: true,
  }),
  handled("example, --full", { args: ["--assets", example, "--full"] }),
  handled("example as the default assets file", {
    files: { "home/.config/agent-orchestration/assets.yaml": shipped },
  }),
  handled("empty assets", assets("")),
  handled("a changed boolean", prefs("report_acks: true")),
  handled("matching engine pin", host({}, { env: { AO_ENGINE: "python" } })),
  handled("fresh install record", host(lock(new Date().toISOString()))),
  handled("standard codex tier", host({ "home/.codex/config.toml": 'service_tier = "default"\n' })),
  deferred("missing assets", { args: ["--assets", "none.yaml"] }),
  deferred("no default assets", {}),
  deferred("unknown key", prefs("nope: 1")),
  deferred("low threshold out of range", prefs("low_threshold: 101")),
  deferred("changed bound", prefs("low_threshold: 80")),
  deferred("null engine", prefs("runtime: {engine: null}")),
  deferred("wrong type", prefs("report_acks: 1")),
  deferred("duplicate key", assets("version: 1\nversion: 1\n")),
  deferred("odd indentation", assets("version: 1\n   updated: 2\n")),
  deferred("tab", assets("preferences:\n\treport_acks: true\n")),
  deferred("own-line flow map", assets("preferences:\n  {report_acks: true}\n")),
  deferred("harness overlay", assets("harnesses: {h: {}}\n")),
  deferred("provider without id", providers("policy: normal")),
  deferred("bad provider policy", providers("{id: a, policy: nope}")),
  deferred("duplicate provider", providers("{id: a}", "{id: a}")),
  deferred(
    "shared probe account",
    providers("{id: a, probe: {kind: claude}}", "{id: b, probe: {kind: claude}}"),
  ),
  handled("local catalog without models", {
    ...assets(""),
    files: { "work/a.yaml": "", "work/catalog.local.yaml": "models: []\n" },
  }),
  deferred("another catalog", { args: ["--assets", example, "--catalog", "x.yaml"] }),
  handled("available pairs", { args: ["--assets", example, "--available", "a:b"] }),
  deferred("--now", { args: ["--assets", example, "--now", "2030-01-01T00:00:00+00:00"] }),
  deferred("engine override", host({}, { env: { AO_ENGINE: "ts" } })),
  deferred("native override", host({}, { env: { AO_NATIVE: "0" } })),
  deferred("stale install record", host(lock("2001-01-01T00:00:00+00:00"))),
  deferred("fast codex tier", host({ "home/.codex/config.toml": 'service_tier = "fast"\n' })),
  deferred("fast claude mode", host({ "home/.claude/settings.json": '{"fastMode": true}' })),
  deferred("old gh", host({}, { oldGh: true })),
  deferred(
    "auto-activating policy",
    host({ "work/AGENTS.md": "## Orchestration\n\n- High risk: class:auto-activating\n" }),
  ),
  deferred(
    "unknown policy key",
    host({ "work/AGENTS.md": '## Orchestration\n\n- Retro: {"nope": 1}\n' }),
  ),
  deferred("F1 float where an integer is required", providers("{id: a, max_concurrent: 1.0}")),
  deferred(
    "F1 integer rule past double precision",
    providers("{id: a, tpm_limit: 1.0000000000000000001}"),
  ),
  deferred(
    "F1 float that rounds to an integer",
    providers("{id: a, max_concurrent: 99999999999999.001}"),
  ),
  deferred("F1 exponent for an integer", providers("{id: a, tpm_limit: 1e3}")),
  deferred("F9 non-ASCII digit as a model", providers("{id: a, groups: [{name: a, models: [١]}]}")),
  deferred("F9 non-ASCII digit as an id", providers("{id: ١}")),
  deferred("F10 signed literal of 15 characters", providers("{id: a, spent_usd: -00000000000000}")),
  ...overlaps.map((row, at) => deferred(`F11 policy-only overlap ${at}`, providers(row))),
  deferred("F12 block field after an inline item", providers("{id: a}\n    budget_usd: -1")),
  deferred("F12 deeper field after an inline item", providers("{id: a}\n      budget_usd: -1")),
  deferred(
    "F12 block field after a scalar item",
    providers("id: a\n    efforts:\n      - low\n        policy: avoid"),
  ),
  deferred("F13 explicit key in a flow map", providers("{id: a, ? id: b}")),
  deferred(
    "F13 explicit preference key in a flow map",
    prefs("review: {warn_red_ci_on_clean: true, ? warn_red_ci_on_clean: false}"),
  ),
  deferred("F15 flow entry without a colon", providers("{id, id: a}")),
  deferred(
    "F16 unindented dash after a map",
    assets("preferences:\n  report_acks: true\n- id: a\n"),
  ),
  deferred("F17 dash left of its open key", providers("id: a\n    plan:\n   - ignored")),
  deferred("F1 overflowing budget", providers(`{id: a, budget_usd: ${"9".repeat(320)}.0}`)),
  deferred("F1 float preference", prefs("escalation: {max: 2.0}")),
  deferred("F2 quoted flow key", providers("{id: a, 'id': b}")),
  deferred("F2 quoted block key", prefs("report_acks: nope\n  'report_acks': true")),
  deferred("F3 malformed lockfile", host(record({ skills: "broken" }))),
  deferred("F3 impossible date", host(lock("2027-02-29T00:00:00Z"))),
  deferred(
    "F4 nested fastMode",
    host({ "home/.claude/settings.json": '{"fastMode":true,"nested":{"fastMode":false}}' }),
  ),
  deferred("F4 unparseable settings", host({ "home/.claude/settings.json": "{" })),
  deferred(
    "F5 nested policy map",
    host({ "work/AGENTS.md": '## Orchestration\n\n- Priority: {"thresholds":{"nope":999}}\n' }),
  ),
];

function lay(dir: string, spec: Case): Record<string, string> {
  for (const [path, body] of Object.entries(spec.files ?? {})) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), body);
  }
  for (const name of ["work", "home", "bin"]) mkdirSync(join(dir, name), { recursive: true });
  if (spec.oldGh === true) {
    writeFileSync(join(dir, "bin/gh"), "#!/bin/sh\necho 'gh version 2.0.0'\n");
    chmodSync(join(dir, "bin/gh"), 0o755);
  }
  return {
    HOME: join(dir, "home"),
    PATH: `${join(dir, "bin")}:${process.env.PATH ?? "/usr/bin:/bin"}`,
    ...spec.env,
  };
}

for (const spec of cases) {
  await test(`check ${spec.name}`, () => {
    const dir = mkdtempSync(join(tmpdir(), "check-parity-"));
    try {
      const env = lay(dir, spec);
      const cwd = spec.repoRoot === true ? root : join(dir, "work");
      const args = spec.args ?? [];
      const port = guardDefer(["check", ...args], () => runOpsCommand("check", args, { cwd, env }));
      if (spec.defers === true) {
        assert.equal(port.status, "defer", JSON.stringify(port));
        return;
      }
      const run = spawnSync("python3", ["-I", orch, "check", ...(spec.args ?? [])], {
        cwd,
        env: { ...env, _AO_HANDED_OFF: "1" },
        encoding: "utf8",
        timeout: 30_000,
      });
      assert.deepEqual(port, {
        status: "handled",
        exitCode: run.status,
        stdout: run.stdout,
        stderr: run.stderr,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

await test("F1 every numeric rule requires a finite value", () => {
  const read = (path: string): YamlMap => parseYaml(readFileSync(path, "utf8")) as YamlMap;
  const catalog = read(join(root, "skills/agent-orchestration/catalog.yaml"));
  for (const key of ["used_percent", "budget_usd", "spent_usd"]) {
    const provider = new Map<string, string | number>([["id", "a"]]).set(key, Infinity);
    assert.equal(plainAssets(new Map([["providers", [provider]]]), read(example), catalog), false);
  }
});

// The handler reads catalog.yaml beside itself, so tampering needs a copy of the tree.
// assets/assets.example.yaml is bundled and must not defer when changed, missing, or unreadable.
for (const file of [undefined, "catalog.yaml", "assets/assets.example.yaml"]) {
  await test(`F6 a distributed ${file ?? "tree left intact"} is pinned`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "check-pin-"));
    try {
      for (const path of ["engine/src", "engine/package.json", "skills/agent-orchestration"])
        cpSync(join(root, path), join(dir, path), { recursive: true });
      if (file === "catalog.yaml") {
        const text = readFileSync(join(root, "skills/agent-orchestration", file), "utf8");
        const at = text.indexOf("\nmodels:");
        writeFileSync(
          join(dir, "skills/agent-orchestration", file),
          `${text.slice(0, at < 0 ? 0 : at + 1)}models: [{id: review-probe, pay_per_use: true}]\n`,
        );
      } else if (file !== undefined)
        appendFileSync(join(dir, "skills/agent-orchestration", file), "# edited\n");
      const entry = join(dir, "engine/src/commands/ops/entry.ts");
      const { runOpsCommand: copied } = (await import(entry)) as typeof import("./entry.ts");
      const env = { HOME: dir, PATH: process.env.PATH ?? "" };
      const port = copied("check", ["--assets", example], { cwd: dir, env });
      assert.equal(
        port.status,
        file === "catalog.yaml" ? "defer" : "handled",
        JSON.stringify(port),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

for (const mode of ["changed", "missing", "unreadable", "directory"] as const) {
  await test(`check answers natively when checkout assets.example.yaml is ${mode}`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "check-example-"));
    const skillExample = join(dir, "skills/agent-orchestration/assets/assets.example.yaml");
    try {
      for (const path of ["engine/src", "engine/package.json", "skills/agent-orchestration"])
        cpSync(join(root, path), join(dir, path), { recursive: true });
      if (mode === "changed") appendFileSync(skillExample, "# local edit\n");
      else if (mode === "missing") unlinkSync(skillExample);
      else if (mode === "unreadable") chmodSync(skillExample, 0o000);
      else {
        unlinkSync(skillExample);
        mkdirSync(skillExample);
      }
      const entry = join(dir, "engine/src/commands/ops/entry.ts");
      const { runOpsCommand: copied } = (await import(entry)) as typeof import("./entry.ts");
      const env = { HOME: dir, PATH: process.env.PATH ?? "" };
      const copiedOrch = join(dir, "skills/agent-orchestration/scripts/orch.py");
      const assetsWithRetired = join(dir, "retired.yaml");
      writeFileSync(
        assetsWithRetired,
        "preferences:\n  rebalance: off\n  ledger:\n    usage_rotate_bytes: 33554432\n",
      );
      const retiredWarning =
        "warning: retired keys will stop applying; remove from the assets YAML " +
        "(and any mapping left empty): preferences.ledger.usage_rotate_bytes, preferences.rebalance\n";
      for (const [label, target, extra] of [
        ["clean example copy", example, ""],
        ["retired keys", assetsWithRetired, retiredWarning],
      ] as const) {
        const port = copied("check", ["--assets", target], { cwd: dir, env });
        const run = spawnSync("python3", ["-I", copiedOrch, "check", "--assets", target], {
          cwd: dir,
          env: { ...env, _AO_HANDED_OFF: "1" },
          encoding: "utf8",
          timeout: 30_000,
        });
        assert.deepEqual(
          port,
          {
            status: "handled",
            exitCode: run.status,
            stdout: run.stdout.replace(OK, `${extra}${OK}`),
            stderr: run.stderr,
          },
          `${mode}: ${label}`,
        );
      }
    } finally {
      if (mode === "unreadable") chmodSync(skillExample, 0o644);
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

await test("bundled ASSETS_EXAMPLE_YAML matches skills/agent-orchestration/assets/assets.example.yaml", async () => {
  const { ASSETS_EXAMPLE_YAML } = await import("./check-example.ts");
  assert.equal(
    ASSETS_EXAMPLE_YAML,
    shipped,
    "check-example.ts is out of date with skills/agent-orchestration/assets/assets.example.yaml; regenerate it",
  );
});

await test("F6 the pinned freshness date follows the oldest catalog index", () => {
  const catalog = readFileSync(join(root, "skills/agent-orchestration/catalog.yaml"), "utf8");
  const retrieved = catalog
    .split("retrieved: ")
    .slice(1)
    .map((part) => part.slice(0, 10))
    .toSorted((a, b) => a.localeCompare(b));
  const [oldest] = retrieved;
  const dir = mkdtempSync(join(tmpdir(), "check-fresh-"));
  try {
    for (const [days, status] of [
      [88, "handled"],
      [89, "defer"],
    ] as const) {
      const now = () => Date.parse(`${oldest}T00:00:00Z`) + days * 86_400_000;
      const env = { HOME: dir, PATH: process.env.PATH ?? "" };
      const port = runOpsCommand("check", ["--assets", example], { cwd: dir, env, now });
      assert.equal(port.status, status);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// F7: the public entry point. The router takes the engine from the default assets file, which
// opts in to ts, while `--assets` names the file under check. An empty PATH holds no
// Python, so a bridged run would fail instead of printing the oracle's bytes.
for (const row of [
  undefined,
  "{id: a, max_concurrent: 99999999999999.001}",
  "{id: a, groups: [{name: a, models: [١]}]}",
  ...overlaps,
]) {
  await test(`check through cli.ts on a ts host: ${row ?? "clean"}`, () => {
    const dir = mkdtempSync(join(tmpdir(), "check-cli-"));
    try {
      const ts = "preferences:\n  runtime:\n    engine: ts\n";
      const files: Record<string, string> = {
        "home/.config/agent-orchestration/assets.yaml": ts,
      };
      if (row !== undefined) files["work/a.yaml"] = `providers:\n  - ${row}\n`;
      lay(dir, { name: "cli", files });
      const args = ["check", "--assets", row === undefined ? example : "a.yaml"];
      const options = { cwd: join(dir, "work"), encoding: "utf8", timeout: 60_000 } as const;
      const home = join(dir, "home");
      const path = process.env.PATH ?? "";
      const python = spawnSync("python3", ["-I", orch, ...args], {
        ...options,
        env: { HOME: home, PATH: path, _AO_HANDED_OFF: "1" },
      });
      // Without a PATH a clean run cannot have come from the Python bridge.
      const cli = spawnSync(process.execPath, [testCliEntry(), ...args], {
        ...options,
        env: { HOME: home, PATH: row === undefined ? "" : path },
      });
      assert.deepEqual(
        [cli.status, cli.stdout, cli.stderr],
        [python.status, python.stdout, python.stderr],
      );
      assert.equal(cli.stdout === OK, row === undefined, cli.stdout);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
