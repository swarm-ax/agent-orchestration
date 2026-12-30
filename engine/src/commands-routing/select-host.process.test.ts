// Differential of `loadSelectHost` against what Python loads for a reviewer `select`, and the
// shapes it leaves to Python. No command reaches it yet, so this test is its only caller.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { finish as finishCommand, handled as commandHandled } from "../commands/shared/result.ts";
import { requirePlainPolicy } from "./assets-shape.ts";
import { loadSelectHost } from "./select-host.ts";
import { finish, guarded, handled } from "./types.ts";

const scripts = join(import.meta.dirname, "../../../skills/agent-orchestration/scripts");

// The rows Python ranks are its compact projection of the file, so the engine's raw rows are
// projected by the same function before the two are compared.
const ORACLE = `import json,os,sys
sys.path.insert(0,sys.argv[1])
import orch
history=orch._sibling_module("orch_selection_history")
path=sys.argv[2]
rows=json.load(sys.stdin,object_hook=lambda d:d["\\u0000float"] if list(d)==["\\u0000float"] else d)
got=[history._restore_projection(orch,c) for r in rows if (c:=history._compact(orch,r)) is not None]
ledger=os.path.join(os.path.dirname(path),"ledger.jsonl")
catalog=orch.load_catalog_with_local(orch.DEF_CATALOG,path)
class A: pass
print(json.dumps({"assets":orch._assets_at(path,validate=True),"models":catalog["models"],
  "plans":orch._plans_dir(A(),path),"got":got,
  "want":[r for _,r in history.ranking_rows(orch,ledger,cache_writes=False)]}))`;

const ASSETS = [
  "version: 1",
  "providers:",
  "  - id: claude",
  "    status: ok",
  "    aliases: [claudeAgent]",
  "  - id: codex",
  "    status: low",
  "followups:",
  "  - kind: resume",
  "    ref: item-1",
  "    needs: provider:codex/gpt-6-2-sol",
  "    recorded_at: 2026-01-02T03:04:05+00:00",
  "",
].join("\n");
const CATALOG = [
  "models:",
  "  - id: local-next",
  "    name: Local next",
  "    family: zeta",
  "    cost: normal",
  "    rating: estimated",
  "    scores: {low: 41, medium: 52.5}",
  "",
].join("\n");

const stamp = "2026-05-01T10:00:00+00:00";
const row = (event: string, more: object = {}): string =>
  JSON.stringify({ ts: stamp, event, repo: "r", ref: "item-1", ...more });
const ARCHIVE = [
  row("select", { provider: "codex", model: "gpt-6-2-sol", effort: "high", note: "kept raw" }),
  row("usage", { run_key: "k", usage: { input_tokens: 1 } }),
  row("gate", { gate: "select" }),
  row("select", { role: "reviewer", base: "abc", model: "m" }),
];
const ACTIVE = [
  row("complete", { outcome: "success", model: "m", provider: "codex" }),
  row("complete", { role: "reviewer", outcome: "success", model: "m", provider: "codex" }),
  row("review-round", { result: "clean", round: 1 }),
  row("usage", { note: 'a "quoted" event: select' }),
  row("capacity-success", { model: "m" }),
  row("implementation", { model: "m" }),
  row("instance-hold", { role: "implementer" }),
  "",
  row("friction", { failure_class: "context-cap", usd: 1.5 }),
];
const lines = (rows: string[]): string => rows.map((line) => line + "\n").join("");
const LEDGER = {
  "ledger.jsonl.archive-0000000000000001": lines(ARCHIVE),
  "ledger.jsonl": lines(ACTIVE),
};

function within(files: Record<string, string>, run: (home: string) => void): void {
  const home = mkdtempSync(join(tmpdir(), "select-host-"));
  try {
    for (const [name, text] of Object.entries(files)) writeFileSync(join(home, name), text);
    run(home);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

const envAt = (home: string, assetsPath = join(home, "assets.yaml")) => ({
  cwd: home,
  assetsPath,
  repoRoot: home,
  env: { HOME: home },
});

const plain = (value: unknown): unknown =>
  JSON.parse(
    JSON.stringify(value, (_key, item: unknown) =>
      item instanceof Map ? Object.fromEntries(item as Map<string, unknown>) : item,
    ),
  );

function load(home: string): ReturnType<typeof loadSelectHost> {
  let loaded: ReturnType<typeof loadSelectHost> | undefined;
  const result = guarded(() => {
    loaded = loadSelectHost(envAt(home));
    return handled(0, []);
  });
  assert.deepEqual(result.kind === "defer" ? result.reason : "", "");
  return loaded ?? assert.fail("not loaded");
}

function oracle(home: string, rows: readonly unknown[]) {
  const run = spawnSync("python3", ["-I", "-c", ORACLE, scripts, join(home, "assets.yaml")], {
    input: JSON.stringify(rows),
    encoding: "utf8",
    env: { HOME: home, PATH: process.env["PATH"] ?? "" },
  });
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout) as Record<"assets" | "models" | "plans" | "got" | "want", unknown>;
}

const snapshot = (home: string): string[] =>
  readdirSync(home).map((name) => `${name} ${String(statSync(join(home, name)).mtimeMs)}`);

void test("a policy reader reports unreadable files without deciding the command result", () => {
  for (const kind of ["directory", "invalid UTF-8"] as const) {
    within({}, (home) => {
      const path = join(home, "AGENTS.md");
      if (kind === "directory") mkdirSync(path);
      else writeFileSync(path, Buffer.from([0xff]));
      const before = snapshot(home);
      if (kind === "directory")
        assert.throws(() => requirePlainPolicy(home), {
          message: "repository policy cannot be read",
        });
      else
        assert.deepEqual(
          guarded(() => {
            requirePlainPolicy(home);
            return handled(0, []);
          }),
          { kind: "defer", reason: "repository policy cannot be read" },
        );
      assert.deepEqual(snapshot(home), before);
    });
  }
});

const refusal = ["error: selection refused", "action: update the plan and rerun select"];
for (const [source, stop] of [
  ["routing", () => finish(handled(1, refusal))],
  ["command", () => finishCommand(commandHandled(1, refusal))],
] as const) {
  void test(`an early ${source} refusal is handled without Python, locks or writes`, () => {
    within({ "assets.yaml": ASSETS, ...LEDGER }, (home) => {
      const before = snapshot(home);
      const base = envAt(home);
      const env = {
        ...base,
        env: { ...base.env, AO_ALLOW_PYTHON: "0" },
        selectHooks: { beforeLock: () => assert.fail("early refusal reached a lock") },
      };
      const result = guarded(() => {
        loadSelectHost(env, "", stop, {
          afterRead: () => assert.fail("early refusal read the ledger"),
        });
        return assert.fail("early refusal returned a host");
      });
      assert.deepEqual(result, {
        kind: "handled",
        exitCode: 1,
        stdout: "error: selection refused\naction: update the plan and rerun select\n",
        stderr: "",
      });
      assert.deepEqual(snapshot(home), before);
    });
  });
}

for (const [name, files] of Object.entries({
  "assets, local catalog and ledger": {
    "assets.yaml": ASSETS,
    "catalog.local.yaml": CATALOG,
    ...LEDGER,
  },
  "no local catalog and no ledger": { "assets.yaml": ASSETS },
}))
  void test(`loads what Python loads: ${name}`, () => {
    within(files, (home) => {
      const before = snapshot(home);
      const beforeLoad = Date.now();
      const host = load(home);
      const afterLoad = Date.now();
      assert.deepEqual(snapshot(home), before);
      const python = oracle(home, host.rows);
      assert.deepEqual(plain(host.assets), python.assets);
      assert.deepEqual(plain(host.catalog.get("models")), python.models);
      assert.equal(host.plansDir, python.plans);
      assert.deepEqual(python.got, python.want);
      assert.equal(host.rows.length > 0, "ledger.jsonl" in files);
      assert.equal(host.resolve("gpt-6-2-sol", true, true)[0]?.get("id"), "gpt-6-2-sol");
      assert.equal(host.now.offsetMinutes, -new Date().getTimezoneOffset());
      assert.ok(
        host.now.ms >= beforeLoad && host.now.ms <= afterLoad,
        "host reads the current time",
      );
    });
  });

void test("keeps only the events Python reads, with every key, in file order", () => {
  within({ "assets.yaml": ASSETS, ...LEDGER }, (home) => {
    const { rows } = load(home);
    assert.deepEqual(
      rows.map((r) => r["event"]),
      [
        "select",
        "select",
        "complete",
        "complete",
        "review-round",
        "implementation",
        "instance-hold",
        "friction",
      ],
    );
    assert.equal(rows[0]?.["note"], "kept raw");
  });
});

const defers: [string, string, Record<string, string>, string?][] = [
  ["no assets file", "no assets file", {}],
  ["a parent segment in the path", "assets path form", { "assets.yaml": ASSETS }, "../assets.yaml"],
  [
    "assets the check would report",
    "the assets file needs the full check",
    { "assets.yaml": ASSETS + "unknown: 1\n" },
  ],
  [
    "a harness overlay",
    "the assets file needs the full check",
    { "assets.yaml": ASSETS + "harnesses:\n  t3:\n    preferences:\n      below_tier: wait\n" },
  ],
  [
    "a follow-up Python would stamp",
    "an undated follow-up would be written",
    { "assets.yaml": ASSETS.split("    recorded_at")[0] ?? "" },
  ],
  [
    "an unreadable local catalog",
    "YAML needs Python",
    { "assets.yaml": ASSETS, "catalog.local.yaml": "models: &a []\n" },
  ],
  [
    "a split ledger",
    "unsupported ledger layout",
    { "assets.yaml": ASSETS, "ledger.jsonl": "", "ledger.jsonl.order": "" },
  ],
  [
    "a damaged ledger row",
    "ledger row needs Python",
    { "assets.yaml": ASSETS, "ledger.jsonl": '{"event":"select"\n' },
  ],
];
for (const [name, reason, files, path] of defers)
  void test(`leaves to Python: ${name}`, () => {
    within(files, (home) => {
      const result = guarded(() => {
        loadSelectHost(envAt(home, path === undefined ? undefined : join(home, "x") + "/" + path));
        return handled(0, []);
      });
      assert.deepEqual(result, { kind: "defer", reason });
    });
  });
