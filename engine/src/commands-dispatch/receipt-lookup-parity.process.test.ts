// Differential parity tests for PR 5c-1 (`receipt-lookup.ts`) against `orch.py`, plus an
// `AO_ALLOW_PYTHON=0` end-to-end check on the ported paths.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";

import { runDispatchCheck } from "./entry.ts";

const root = new URL("../../../", import.meta.url).pathname;
const orch = join(root, "skills/agent-orchestration/scripts/orch.py");
const cli = join(root, "engine/src/cli.ts");
const NOW = "2026-03-02T12:00:00+00:00";
const rung = "claude:claude-opus-5-5@high";

type Fields = Record<string, unknown>;
const receipt = (over: Fields = {}): Fields => ({
  event: "select-receipt",
  ts: "2026-03-02T11:00:00+00:00",
  repo: "r",
  ref: "x",
  run_id: "sel-1",
  role: "implementer",
  complexity: "standard",
  risk: "low",
  rubric: null,
  rung,
  service_tier: "default",
  candidates: [rung],
  provider_instance: "claude",
  score_breakdown: { [rung]: { capability: 1.5, measured_cost: [1, 2.5] } },
  provisional: false,
  ...over,
});
const lines = (...rows: Fields[]): string => rows.map((row) => JSON.stringify(row) + "\n").join("");
const stale = { ts: "2026-02-28T11:00:00+00:00" };

function tree(dir: string): [string, string][] {
  return readdirSync(dir, { recursive: true })
    .map(String)
    .filter((name) => !name.split("/").includes(".git"))
    .sort()
    .map((name) => {
      const path = join(dir, name);
      const file = statSync(path, { throwIfNoEntry: false })?.isFile() === true;
      return [name, file ? readFileSync(path, "latin1") : "/"];
    });
}

function lay(dir: string, files: Record<string, string>): void {
  mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
}

type Case = {
  name: string;
  args?: string[];
  ref?: string;
  now?: string;
  extra?: string[];
  home?: Record<string, string>;
  work?: Record<string, string>;
  links?: Record<string, string>;
  defers?: boolean;
  reason?: string;
  oracleSays?: string;
  noPython?: boolean;
};

const cases: Case[] = [
  // Timestamps (receipt `ts`)
  {
    name: "receipt ts date-only",
    home: { "ledger.jsonl": lines(receipt({ ts: "2026-03-01" })) },
    noPython: true,
  },
  {
    name: "receipt ts space separator",
    home: { "ledger.jsonl": lines(receipt({ ts: "2026-03-01 11:00:00+00:00" })) },
    noPython: true,
  },
  {
    name: "receipt ts fractional seconds (expired)",
    home: { "ledger.jsonl": lines(receipt({ ts: "2026-03-01T11:00:00.123456+00:00" })) },
    noPython: true,
  },
  {
    name: "receipt ts sub-millisecond inside TTL reaches next guard",
    home: { "ledger.jsonl": lines(receipt({ ts: "2026-03-01T12:00:00.000001+00:00" })) },
    defers: true,
    oracleSays: "pass the worker turn ID in --observed or with --worker-run",
  },
  {
    name: "receipt ts compact offset +0000",
    home: { "ledger.jsonl": lines(receipt({ ts: "2026-03-01T11:00:00+0000" })) },
    noPython: true,
  },
  {
    name: "receipt ts compact offset +00",
    home: { "ledger.jsonl": lines(receipt({ ts: "2026-03-01T11:00:00+00" })) },
  },
  {
    name: "receipt ts 24:00:00 reaches next guard",
    home: { "ledger.jsonl": lines(receipt({ ts: "2026-03-01T24:00:00+00:00" })) },
    defers: true,
    oracleSays: "pass the worker turn ID in --observed or with --worker-run",
  },
  {
    name: "receipt ts integer YYYYMMDD",
    home: { "ledger.jsonl": lines(receipt({ ts: 20260301 })) },
    noPython: true,
  },
  {
    name: "receipt ts lowercase z defers cleanly",
    home: { "ledger.jsonl": lines(receipt({ ts: "2026-03-01T11:00:00z" })) },
    defers: true,
    reason: "timestamp form",
  },
  // `--now` flag
  {
    name: "--now with surrounding ASCII whitespace",
    now: `  ${NOW}  `,
    home: { "ledger.jsonl": lines(receipt(stale)) },
    noPython: true,
  },
  {
    name: "--now with compact offset +0000",
    now: "2026-03-02T12:00:00+0000",
    home: { "ledger.jsonl": lines(receipt(stale)) },
  },
  {
    name: "--now with fractional seconds",
    now: "2026-03-02T12:00:00.500000+00:00",
    home: { "ledger.jsonl": lines(receipt(stale)) },
  },
  {
    name: "--now date-only stale",
    now: "2026-03-02",
    home: { "ledger.jsonl": lines(receipt({ ts: "2026-03-01T12:00:00+00:00" })) },
    noPython: true,
  },
  {
    name: "--now date-only fresh reaches next guard",
    now: "2026-03-02",
    home: { "ledger.jsonl": lines(receipt({ ts: "2026-03-02T23:59:59+00:00" })) },
    defers: true,
    oracleSays: "pass the worker turn ID in --observed or with --worker-run",
  },
  {
    name: "--now naive local time matches Python when TZ agrees",
    now: "2026-03-02T12:00:00",
    home: { "ledger.jsonl": lines(receipt(stale)) },
  },
  // Path forms
  {
    name: "tilde ledger path expands HOME",
    extra: ["--ledger", "~/l.jsonl"],
    home: { "l.jsonl": lines(receipt(stale)) },
    noPython: true,
  },
  {
    name: "lexical parent dir with nonexistent segment",
    extra: ["--ledger", "missing/../l.jsonl"],
    work: { "l.jsonl": lines(receipt(stale)) },
    noPython: true,
  },
  {
    name: "dot and double-slash ledger path",
    extra: ["--ledger", "a/./../l.jsonl"],
    work: { "a/keep": "", "l.jsonl": lines(receipt(stale)) },
  },
  {
    name: "symlink before .. still defers safely",
    extra: ["--ledger", "link/../l.jsonl"],
    work: {
      "l.jsonl": lines(receipt(stale)),
      "real/sub/keep": "",
      "real/l.jsonl": lines(receipt()),
    },
    links: { link: "real/sub" },
    defers: true,
    reason: "path form",
    oracleSays: "pass the worker turn ID in --observed or with --worker-run",
  },
  // TTL forms
  {
    name: "TTL leading zero 0024",
    home: {
      "assets.yaml": "preferences:\n  selection:\n    receipt_ttl_hours: 0024\n",
      "ledger.jsonl": lines(receipt({ ts: "2026-03-01T12:00:00+00:00" })),
    },
    noPython: true,
  },
  {
    name: "TTL block mapping with other keys",
    home: {
      "assets.yaml": "preferences:\n  selection:\n    tie_margin: 2\n    receipt_ttl_hours: 1\n",
      "ledger.jsonl": lines(receipt({ ts: "2026-03-02T10:00:00+00:00" })),
    },
    noPython: true,
  },
  {
    name: "TTL flow mapping with extra key",
    home: {
      "assets.yaml": "preferences:\n  selection: {receipt_ttl_hours: 1, tie_margin: 2}\n",
      "ledger.jsonl": lines(receipt({ ts: "2026-03-02T10:00:00+00:00" })),
    },
    noPython: true,
  },
  {
    name: "TTL max 2147483647 uses exact BigInt comparison",
    home: {
      "assets.yaml": "preferences:\n  selection:\n    receipt_ttl_hours: 2147483647\n",
      "ledger.jsonl": lines(receipt(stale)),
    },
    defers: true,
    oracleSays: "pass the worker turn ID in --observed or with --worker-run",
  },
  // Policy compatibility
  {
    name: "satisfied Skill-version passes",
    work: { "AGENTS.md": "## Orchestration\n\n- Skill-version: >=0.0.1\n" },
    home: { "ledger.jsonl": lines(receipt(stale)) },
    noPython: true,
  },
  {
    name: "duplicate policy bullet warning passes",
    work: { "AGENTS.md": "## Orchestration\n\n- Land: foo\n- Land: bar\n" },
    home: { "ledger.jsonl": lines(receipt(stale)) },
    noPython: true,
  },
  {
    name: "auto_activating policy warning defers in policy-fields.ts",
    work: { "AGENTS.md": "## Orchestration\n\n- High risk: class:auto_activating\n" },
    home: { "ledger.jsonl": lines(receipt(stale)) },
    defers: true,
    reason: "High risk diagnostics",
  },
  // Non-ASCII ref, rung, and provider ID
  {
    name: "non-ASCII ref with stale receipt",
    ref: "caf\u00e9",
    home: { "ledger.jsonl": lines(receipt({ ref: "caf\u00e9", ...stale })) },
    noPython: true,
  },
  {
    name: "non-ASCII rung in stale receipt",
    home: {
      "ledger.jsonl": lines(
        receipt({
          rung: "claud\u00e9:m@high",
          candidates: ["claud\u00e9:m@high"],
          score_breakdown: { "claud\u00e9:m@high": { capability: 1 } },
          ...stale,
        }),
      ),
    },
    noPython: true,
  },
  {
    name: "non-ASCII Latin-1 provider ID in assets",
    home: {
      "assets.yaml": "providers:\n  - id: claud\u00e9\n  - id: codex\n",
      "ledger.jsonl": lines(receipt(stale)),
    },
    noPython: true,
  },
  {
    name: "non-ASCII NBSP ref defers safely",
    ref: "r\u00a0f",
    home: { "ledger.jsonl": lines(receipt(stale)) },
    defers: true,
    reason: "a value holds text Python may read differently",
  },
];

for (const spec of cases) {
  await test(`receipt-lookup parity: ${spec.name}`, () => {
    const sandbox = mkdtempSync("/tmp/receipt-lookup-parity-");
    try {
      const home = join(sandbox, "home");
      const work = join(sandbox, "work");
      lay(home, spec.home ?? {});
      lay(work, spec.work ?? {});
      for (const [name, target] of Object.entries(spec.links ?? {})) {
        mkdirSync(dirname(join(work, name)), { recursive: true });
        symlinkSync(target, join(work, name));
      }
      const env = {
        PATH: process.env.PATH,
        HOME: home,
        AGENT_ORCHESTRATION_ASSETS: join(home, "assets.yaml"),
        LANG: "C.UTF-8",
        PYTHONDONTWRITEBYTECODE: "1",
        _AO_HANDED_OFF: "1",
        ...(process.env.TZ === undefined ? {} : { TZ: process.env.TZ }),
      };
      const args = spec.args ?? [
        "--ref",
        spec.ref ?? "x",
        "--selection",
        "sel-1",
        "--now",
        spec.now ?? NOW,
        ...(spec.extra ?? []),
      ];
      const before = [tree(home), tree(work)];
      const actual = runDispatchCheck(args, {
        cwd: work,
        assetsPath: env.AGENT_ORCHESTRATION_ASSETS,
        repoRoot: work,
        env,
      });
      assert.deepEqual([tree(home), tree(work)], before, "the port must not write");
      const expected = spawnSync("python3", [orch, "dispatch-check", ...args], {
        cwd: work,
        encoding: "utf8",
        input: "",
        timeout: 60_000,
        env,
      });
      if (spec.defers === true) {
        assert.equal(actual.status, "defer", JSON.stringify(actual));
        if (spec.reason !== undefined) assert.equal(actual.reason, spec.reason);
        if (spec.oracleSays !== undefined)
          assert.equal(expected.stdout, `action: ${spec.oracleSays}\n`);
        return;
      }
      assert.equal(actual.status, "handled", JSON.stringify(actual));
      assert.deepEqual([tree(home), tree(work)], before, "the oracle must not write");
      assert.equal(actual.stdout, expected.stdout);
      assert.equal(actual.stderr, expected.stderr);
      assert.equal(actual.exitCode, expected.status);
      if (spec.noPython === true) {
        const cliRun = spawnSync(process.execPath, [cli, "dispatch-check", ...args], {
          cwd: work,
          encoding: "utf8",
          input: "",
          timeout: 60_000,
          env: {
            ...env,
            AO_ENGINE: "ts",
            AO_ALLOW_PYTHON: "0",
            AO_NATIVE: "0",
          },
        });
        assert.equal(cliRun.status, expected.status, cliRun.stderr);
        assert.equal(cliRun.stdout, expected.stdout);
        assert.equal(cliRun.stderr, expected.stderr);
      }
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });
}
