import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../../tooling/process-timeout.fixture.ts";
import { skillFile } from "../../skill-dir.ts";
import { resetWrite, writeGuard } from "../../slice-router/wrote.ts";
import { runExhaust } from "./exhaust.ts";

const SCRIPT = skillFile("scripts/orch.py");
const VERSION = readFileSync(skillFile("SKILL.md"), "utf8")
  .split("\n")
  .find((line) => line.startsWith('  version: "'))
  ?.split('"')[1];
if (VERSION === undefined) throw new Error("Missing skill version");
const NOW = "2026-12-25T10:00:00+00:00";
const CLAUDE = "claude:claude-sonnet-5-5";
const CODEX = "codex:gpt-6-2-sol";
const WORKER = ["--complexity", "trivial", "--risk", "low"];
const ORCH = ["--role", "orchestrator", "--coordination", "0"];
const PAIRS = `${CLAUDE},${CODEX}`;
const POOLS = "version: 1\nproviders:\n  - id: claude\n    status: ok\n  - id: codex\n";
const SPENT = POOLS + "    status: exhausted\n    exhausted_until: '2026-12-25T12:00:00+00:00'\n";
const OPEN = POOLS + "    status: ok\n";
const GROUP = OPEN + "    groups:\n      - name: primary\n        models: [gpt-6-2-sol]\n";
const LOCK = GROUP + "        exhausted_models: {gpt-6-2-sol: '2026-12-25T12:00:00+00:00'}\n";
const GROUP_SPENT =
  GROUP + "        status: exhausted\n        exhausted_until: '2026-12-25T12:00:00+00:00'\n";
const UUID = "81234567-9876-4321-8765-abcdef012345";

type Case = {
  name: string;
  yaml: string;
  flags: string[];
  says: string;
  provider?: string;
  message?: string;
  files?: Record<string, string>;
  noLedger?: boolean;
  implicitRepo?: boolean;
};

const success: Case[] = [
  {
    name: "self-switch derives its repo outside a checkout",
    yaml: OPEN,
    flags: ["--self", "--coordination", "1", "--available", "codex:gpt-5"],
    implicitRepo: true,
    says: "action: no tier match:",
  },
  {
    name: "scoped alias keeps its route in output and records the pool in needs",
    yaml: LOCK.replace("id: codex", "id: codex\n    aliases: {t3: [edge]}"),
    flags: [...WORKER, "--available", "@discovery.json"],
    files: {
      "discovery.json": JSON.stringify({
        providers: [{ providerInstanceId: "edge", canRunChildTask: true, models: ["gpt-6-2-sol"] }],
      }),
    },
    says: "needs provider:edge/gpt-6-2-sol",
  },
  {
    name: "an undated follow-up receives seen_at when a hold is written",
    yaml: SPENT + "followups:\n  - {kind: review, ref: older, needs: T1}\n",
    flags: [...WORKER, "--available", CODEX],
    says: "followup recorded",
  },
  {
    name: "leading spaces make @ text a literal invalid offer",
    yaml: OPEN,
    flags: [...WORKER, "--available", "  @offers.txt"],
    files: { "offers.txt": CODEX },
    says: "entries are not provider:model: @offers.txt",
    noLedger: true,
  },

  {
    name: "earliest competing reset",
    yaml: SPENT,
    flags: [...WORKER, "--available", PAIRS],
    says: "hold until 2026-12-25T11:02:00+00:00",
  },
  {
    name: "earliest competing reset regardless of order",
    yaml: SPENT,
    flags: [...WORKER, "--available", `${CODEX},${CLAUDE}`],
    says: "hold until 2026-12-25T11:02:00+00:00",
  },
  {
    name: "named group resumes at its own reset",
    yaml: GROUP_SPENT,
    flags: [...WORKER, "--available", CODEX],
    says: "needs provider:codex/primary/T1",
  },
  {
    name: "individual model resumes at its own reset",
    yaml: LOCK,
    flags: [...WORKER, "--available", CODEX],
    says: "needs provider:codex/gpt-6-2-sol",
  },
  {
    name: "unknown reset records a hold without a wakeup date",
    yaml: POOLS + "    status: exhausted\n",
    flags: [...WORKER, "--available", CODEX],
    says: "hold until the earliest reset (time unknown)",
  },
  {
    name: "cross-provider ladder",
    yaml: OPEN,
    flags: [...ORCH, "--available", PAIRS],
    provider: "other",
    says: "provider switch (phase boundary, ask the user first)",
  },
  {
    name: "self-switch names the alternate rung",
    yaml: OPEN,
    flags: ["--self", "--coordination", "0", "--available", PAIRS],
    provider: "other",
    says: "ask the user before the phase-boundary provider switch to",
  },
];

function setup(t: { after(fn: () => void): void }, yaml: string, implicitRepo?: boolean) {
  const root = mkdtempSync(join(tmpdir(), "exhaust-pr2-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = implicitRepo === true ? join(root, "work") : root;
  if (implicitRepo === true) mkdirSync(cwd);
  const assetsPath = join(cwd, "assets.yaml");
  const ledger = join(cwd, "ledger.jsonl");
  writeFileSync(assetsPath, yaml);
  return {
    cwd,
    assetsPath,
    ledger,
    env: {
      AO_ENGINE: "python",
      HOME: cwd,
      PATH: process.env.PATH,
      TZ: "UTC",
      AO_HOST_ID: "0123456789abcdef0123456789abcdef",
    },
  };
}

const argv = (entry: Case, assets: string): string[] => [
  entry.provider ?? "claude",
  entry.message ?? "resets in 1h",
  ...entry.flags,
  "--assets",
  assets,
  ...(entry.implicitRepo === true ? [] : ["--repo", "demo"]),
  "--now",
  NOW,
  "--run-id",
  "same-run",
];

const bytes = (path: string) => (existsSync(path) ? readFileSync(path) : undefined);

await test("exhaust O1 PR 2 matches Python's process output and state bytes", async (t) => {
  for (const entry of success) {
    await t.test(entry.name, (sub) => {
      const py = setup(sub, entry.yaml, entry.implicitRepo);
      const ts = setup(sub, entry.yaml, entry.implicitRepo);
      for (const box of [py, ts])
        for (const [name, content] of Object.entries(entry.files ?? {}))
          writeFileSync(join(box.cwd, name), content);
      // Pin the ledger nonce at the random source in both processes, keeping serialization intact.
      const oracle = spawnSync(
        "python3",
        [
          "-I",
          "-B",
          "-c",
          "import runpy, sys, uuid; fixed = uuid.UUID(sys.argv.pop(1)); uuid.uuid4 = lambda: fixed; sys.path.insert(0, sys.argv.pop(1)); sys.argv.pop(0); runpy.run_path(sys.argv[0], run_name='__main__')",
          UUID,
          dirname(SCRIPT),
          SCRIPT,
          "exhaust",
          ...argv(entry, py.assetsPath),
        ],
        { ...py, encoding: "utf8", timeout: PROCESS_HANG_TIMEOUT_MS },
      );
      const native = spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `import crypto from "node:crypto";
         import { syncBuiltinESMExports } from "node:module";
         crypto.randomUUID = () => ${JSON.stringify(UUID)};
         syncBuiltinESMExports();
         const { runExhaust } = await import(${JSON.stringify(new URL("./exhaust.ts", import.meta.url).href)});
         const result = runExhaust(process.argv.slice(1), ${JSON.stringify({ ...ts, skillVersion: VERSION, durable: false })});
         if (result.status === "defer") { console.error(result.reason); process.exitCode = 99; }
         else { process.stdout.write(result.stdout); process.stderr.write(result.stderr); process.exitCode = result.exitCode; }`,
          "--",
          ...argv(entry, ts.assetsPath),
        ],
        { ...ts, encoding: "utf8", timeout: PROCESS_HANG_TIMEOUT_MS },
      );
      assert.equal(oracle.error, undefined);
      assert.equal(native.error, undefined);
      assert.ok(oracle.stdout.includes(entry.says), oracle.stdout + oracle.stderr);
      assert.equal(native.status, oracle.status, native.stderr);
      assert.equal(native.stdout, oracle.stdout);
      assert.equal(native.stderr, oracle.stderr);
      assert.deepEqual(bytes(ts.assetsPath), bytes(py.assetsPath));
      assert.equal(existsSync(py.ledger), entry.noLedger !== true);
      assert.deepEqual(bytes(ts.ledger), bytes(py.ledger));
    });
  }
});

const worker = (pairs: string) => [...WORKER, "--available", pairs];
const reviewer = (implementer: string) => [
  ...worker(CODEX),
  "--role",
  "reviewer",
  "--implementer",
  implementer,
];

type DeferredCase = Pick<Case, "yaml" | "flags" | "provider" | "message"> & {
  reason: string;
  plans?: boolean;
  ledger?: string;
  absent?: boolean;
};
const defers: DeferredCase[] = [
  { yaml: SPENT, flags: reviewer("claude-sonnet-5-5"), reason: "selection hold needs Python" },
  { yaml: SPENT, flags: reviewer("unknown-model"), reason: "unknown implementing model" },
  {
    yaml: SPENT.replace("id: claude", "id: claude\n    manual_reset: true"),
    flags: worker(PAIRS),
    reason: "selection hold needs Python",
  },
  {
    yaml: OPEN,
    flags: [...worker(CLAUDE), "--model", "claude-sonnet-5-5"],
    message: "503 Service Unavailable",
    reason: "selection hold needs Python",
  },
  { yaml: SPENT, flags: [...ORCH, "--available", PAIRS], reason: "competing resets need Python" },
  {
    yaml: GROUP_SPENT,
    flags: [...ORCH, "--available", CODEX],
    reason: "scoped or unknown reset needs Python",
  },
  {
    yaml: SPENT.replace("id: codex", "id: codex\n    aliases: [edge]"),
    flags: [...ORCH, "--available", "edge:gpt-6-2-sol"],
    reason: "alias hold needs Python",
  },
  {
    yaml: SPENT,
    flags: worker(`${CODEX},other:unknown-model`),
    reason: "selection fallback needs Python",
  },
  {
    yaml: SPENT + "preferences: {tier_floors: {T1: 999}}\n",
    flags: worker(CODEX),
    reason: "no exhausted offer meets the tier",
  },
  {
    yaml: OPEN,
    flags: ["--complexity", "hard", "--risk", "low", "--available", CODEX],
    reason: "selection pacing needs Python",
    provider: "other",
  },
  {
    yaml: OPEN + "preferences: {implementer_family: openai}\n",
    flags: worker(PAIRS),
    reason: "selection preferences need Python",
  },
  {
    yaml: OPEN + "preferences: {pay_per_use: ask}\n",
    flags: worker(PAIRS),
    reason: "selection billing needs Python",
  },
  {
    yaml: OPEN + "    service_tier: fast\n",
    flags: worker(PAIRS),
    reason: "selection provider options need Python",
  },
  {
    yaml: OPEN,
    flags: [...worker(PAIRS), "--full"],
    absent: true,
    reason: "selection output needs Python",
  },
  { yaml: OPEN, flags: [...worker(PAIRS), "--ui"], reason: "selection output needs Python" },
  {
    yaml: OPEN,
    flags: [...worker(PAIRS), "--ref", "https://example.test/1"],
    reason: "--ref URL needs Python",
  },
  { yaml: OPEN, flags: worker(PAIRS), ledger: "{\n", reason: "selection history needs Python" },
  {
    yaml: SPENT + "followups:\n  - legacy # retained by Python\n",
    flags: worker(CODEX),
    reason: "a follow-up is not a mapping",
  },
  {
    yaml: OPEN,
    flags: [...ORCH, "--available", PAIRS],
    provider: "other",
    plans: true,
    reason: "a plan may name the coordinator for the switch",
  },
];

await test("remaining exhaust selection defers leave no directories, locks or writes", async (t) => {
  for (const [index, fixture] of defers.entries()) {
    await t.test(`${index + 1}. ${fixture.reason}`, (sub) => {
      const box = setup(sub, fixture.yaml);
      const assetsPath =
        fixture.absent === true ? join(box.cwd, "new-parent", "assets.yaml") : box.assetsPath;
      if (fixture.plans === true) {
        mkdirSync(join(box.cwd, "plans"));
        writeFileSync(join(box.cwd, "plans", "work.md"), "# Work\n");
      }
      if (fixture.ledger !== undefined) writeFileSync(box.ledger, fixture.ledger);
      const before = new Set(readdirSync(box.cwd, { recursive: true, encoding: "utf8" }));
      resetWrite();
      const entry = { ...fixture, name: fixture.reason, says: "" };
      const result = runExhaust(argv(entry, assetsPath), { ...box, skillVersion: VERSION });
      assert.deepEqual(result, { status: "defer", reason: fixture.reason });
      assert.equal(writeGuard(["exhaust"]), undefined);
      assert.deepEqual(
        new Set(readdirSync(box.cwd, { recursive: true, encoding: "utf8" })),
        before,
      );
      assert.equal(readFileSync(box.assetsPath, "utf8"), fixture.yaml);
      assert.equal(bytes(box.ledger)?.toString(), fixture.ledger);
    });
  }
});
