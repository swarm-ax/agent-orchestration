// End-to-end §6.1 differential matrix cells for the isolated F4 select outcome/capability
// predicate: foreign cooldown-clearing `complete`, capability-evidence `failure`/`friction`/
// `dispatch-check`, and all negative (0-reload) counterparts.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { pythonRegex } from "../parity/regex.ts";
import { runSelect, type RoutingEnv, type RoutingResult } from "./entry.ts";

const BASE_ASSETS =
  "version: 1\nproviders:\n  - id: claude\n    status: ok\n  - id: codex\n    status: ok\n";
const REVIEW_ARGS = [
  "--role",
  "reviewer",
  "--available",
  "claude:claude-opus-5-5,codex:gpt-6-2-sol",
  "--implementer",
  "claude-opus-5-5",
  "--complexity",
  "standard",
  "--risk",
  "low",
  "--ref",
  "#101",
  "--run-id",
  "auto",
];
const TS = pythonRegex('"ts":"[^"]*"', "g");
const KEY = pythonRegex('"idempotency_key":"[0-9a-f]{32}"', "g");
const IDS = pythonRegex("[0-9a-f]{32}", "g");
const masked = (text: string): string =>
  text.replaceAll(TS, '"ts":""').replaceAll(KEY, '"idempotency_key":""').replaceAll(IDS, "ID");
const jsonLine = (row: Record<string, unknown>): string => `${JSON.stringify(row)}\n`;
const isoOffset = (min: number): string =>
  `${new Date(Date.now() + min * 60_000).toISOString().slice(0, 19)}+00:00`;

const makeEnv = (home: string): Record<string, string | undefined> => ({
  PATH: process.env.PATH,
  HOME: home,
  XDG_STATE_HOME: join(home, "state"),
  XDG_CACHE_HOME: join(home, "cache"),
  AGENT_ORCHESTRATION_ASSETS: join(home, "assets.yaml"),
  LANG: "C.UTF-8",
  PYTHONDONTWRITEBYTECODE: "1",
  TZ: process.env.TZ,
  AO_HOST_ID: "test-host",
  GIT_CONFIG_NOSYSTEM: "1",
});

type Box = { root: string; ledger: string; env: RoutingEnv };

function createBox(rows: readonly Record<string, unknown>[] = [], assets = BASE_ASSETS): Box {
  const root = mkdtempSync(join(tmpdir(), "select-tail-f4-"));
  const [home, work] = [join(root, "home"), join(root, "work")];
  mkdirSync(join(home, "plans"), { recursive: true });
  mkdirSync(work, { recursive: true });
  const assetsPath = join(home, "assets.yaml");
  writeFileSync(assetsPath, assets);
  const ledger = join(home, "ledger.jsonl");
  writeFileSync(ledger, rows.map(jsonLine).join(""));
  const env = makeEnv(home);
  spawnSync("git", ["init", "-q"], { cwd: work, env });
  spawnSync("git", ["remote", "add", "origin", "https://github.com/acme/orchard.git"], {
    cwd: work,
    env,
  });
  writeFileSync(join(work, "AGENTS.md"), "## Orchestration\n\n- Repo-name: orchard\n");
  return { root, ledger, env: { cwd: work, assetsPath, repoRoot: work, env } };
}

function cloneBox(box: Box): Box {
  const root = `${box.root}-fresh`;
  cpSync(box.root, root, { recursive: true });
  const [home, work] = [join(root, "home"), join(root, "work")];
  return {
    root,
    ledger: join(home, "ledger.jsonl"),
    env: { cwd: work, assetsPath: join(home, "assets.yaml"), repoRoot: work, env: makeEnv(home) },
  };
}

const normalize = (res: RoutingResult): RoutingResult =>
  res.kind === "defer" ? res : { ...res, stdout: masked(res.stdout) };

const cap = (provider: string, model: string): Record<string, unknown> => ({
  event: "capacity",
  ts: isoOffset(-5),
  until: isoOffset(60),
  provider,
  model,
});
const capCodex = (): Record<string, unknown> => cap("codex", "gpt-6-2-sol");

type Cell = {
  name: string;
  assets?: string;
  argv?: readonly string[];
  initial?: readonly Record<string, unknown>[];
  rows: readonly Record<string, unknown>[];
  expectReloads: 0 | 1;
};

const MATRIX: readonly Cell[] = [
  {
    name: "F4 positive: foreign complete ok clears active cooldown on paused model",
    initial: [capCodex()],
    rows: [
      {
        event: "complete",
        ts: isoOffset(-1),
        repo: "other-repo",
        ref: "#999",
        provider: "codex",
        model: "gpt-6-2-sol",
        outcome: "ok",
      },
    ],
    expectReloads: 1,
  },
  {
    name: "D2: pool id with underscore clears active cooldown on foreign complete ok",
    assets:
      "version: 1\nproviders:\n  - id: claude\n    status: ok\n  - id: codex_pool\n    status: ok\n",
    argv: [
      "--role",
      "reviewer",
      "--available",
      "claude:claude-opus-5-5,codex_pool:gpt-6-2-sol",
      "--implementer",
      "claude-opus-5-5",
      "--complexity",
      "standard",
      "--risk",
      "low",
      "--ref",
      "#101",
      "--run-id",
      "auto",
    ],
    initial: [cap("codex_pool", "gpt-6-2-sol")],
    rows: [
      {
        event: "complete",
        ts: isoOffset(-1),
        repo: "other-repo",
        ref: "#999",
        provider: "codex_pool",
        model: "gpt-6-2-sol",
        outcome: "ok",
      },
    ],
    expectReloads: 1,
  },
  {
    name: "D2: model spelled with dot clears active cooldown on foreign complete ok",
    initial: [capCodex()],
    rows: [
      {
        event: "complete",
        ts: isoOffset(-1),
        repo: "other-repo",
        ref: "#999",
        provider: "codex",
        model: "gpt-6.2-sol",
        outcome: "ok",
      },
    ],
    expectReloads: 1,
  },
  {
    name: "D2: provider alias clears active cooldown on foreign complete ok",
    assets:
      "version: 1\nproviders:\n  - id: claude\n    status: ok\n  - id: codex\n    status: ok\n    aliases: [alt-codex]\n",
    initial: [cap("alt-codex", "gpt-6-2-sol")],
    rows: [
      {
        event: "complete",
        ts: isoOffset(-1),
        repo: "other-repo",
        ref: "#999",
        provider: "alt-codex",
        model: "gpt-6-2-sol",
        outcome: "ok",
      },
    ],
    expectReloads: 1,
  },
  {
    name: "D2: foreign complete rework clears active cooldown",
    initial: [capCodex()],
    rows: [
      {
        event: "complete",
        ts: isoOffset(-1),
        repo: "other-repo",
        ref: "#999",
        provider: "codex",
        model: "gpt-6-2-sol",
        outcome: "rework",
      },
    ],
    expectReloads: 1,
  },
  {
    name: "F4 negative: foreign complete ok without active cooldown keeps 0 reloads",
    rows: [
      {
        event: "complete",
        ts: isoOffset(-1),
        repo: "other-repo",
        ref: "#999",
        provider: "codex",
        model: "gpt-6-2-sol",
        outcome: "ok",
      },
    ],
    expectReloads: 0,
  },
  {
    name: "F4 positive: foreign complete ok while any cooldown is active reloads safely",
    initial: [capCodex()],
    rows: [
      {
        event: "complete",
        ts: isoOffset(-1),
        repo: "other-repo",
        ref: "#999",
        provider: "claude",
        model: "claude-opus-5-5",
        outcome: "ok",
      },
    ],
    expectReloads: 1,
  },
  {
    name: "F4 negative: foreign complete failed for paused model keeps 0 reloads",
    initial: [capCodex()],
    rows: [
      {
        event: "complete",
        ts: isoOffset(-1),
        repo: "other-repo",
        ref: "#999",
        provider: "codex",
        model: "gpt-6-2-sol",
        outcome: "failed",
      },
    ],
    expectReloads: 0,
  },
  {
    name: "F4 positive: foreign failure with capability_field invalidates",
    rows: [
      {
        event: "failure",
        ts: isoOffset(-1),
        repo: "other-repo",
        ref: "#999",
        capability_field: "effort",
      },
    ],
    expectReloads: 1,
  },
  {
    name: "F4 positive: foreign friction with mismatches invalidates",
    rows: [
      {
        event: "friction",
        ts: isoOffset(-1),
        repo: "other-repo",
        ref: "#999",
        mismatches: ["model"],
      },
    ],
    expectReloads: 1,
  },
  {
    name: "F4 positive: foreign failure with field or missing invalidates",
    rows: [
      { event: "failure", ts: isoOffset(-1), repo: "other-repo", ref: "#999", field: "model" },
    ],
    expectReloads: 1,
  },
  {
    name: "F4 negative: plain foreign failure and friction without capability keys keep 0 reloads",
    rows: [
      {
        event: "failure",
        ts: isoOffset(-1),
        repo: "other-repo",
        ref: "#999",
        failure_class: "timeout",
      },
      {
        event: "friction",
        ts: isoOffset(-1),
        repo: "other-repo",
        ref: "#998",
        failure_class: "retry",
      },
    ],
    expectReloads: 0,
  },
  {
    name: "F4 positive: foreign dispatch-check with non-empty mismatches invalidates",
    rows: [
      {
        event: "dispatch-check",
        ts: isoOffset(-1),
        repo: "other-repo",
        ref: "#999",
        mismatches: ["effort"],
        missing: [],
      },
    ],
    expectReloads: 1,
  },
  {
    name: "F4 positive: foreign dispatch-check with non-empty missing invalidates",
    rows: [
      {
        event: "dispatch-check",
        ts: isoOffset(-1),
        repo: "other-repo",
        ref: "#999",
        mismatches: [],
        missing: ["model"],
      },
    ],
    expectReloads: 1,
  },
  {
    name: "F4 negative: foreign dispatch-check with empty mismatches/missing keeps 0 reloads",
    rows: [
      {
        event: "dispatch-check",
        ts: isoOffset(-1),
        repo: "other-repo",
        ref: "#999",
        mismatches: [],
        missing: [],
      },
    ],
    expectReloads: 0,
  },
];

for (const entry of MATRIX) {
  await test(`§6.1 F4 matrix: ${entry.name}`, () => {
    const fastBox = createBox(entry.initial, entry.assets);
    const freshBox = cloneBox(fastBox);
    const argv = entry.argv ?? REVIEW_ARGS;
    try {
      const appendAll = (ledger: string) => {
        for (const row of entry.rows) appendFileSync(ledger, jsonLine(row));
      };
      const state = { reloads: 0, mutated: false };
      const fastEnv: RoutingEnv = {
        ...fastBox.env,
        selectHooks: {
          beforeLock: (attempt) => {
            if (attempt === 0) {
              appendAll(fastBox.ledger);
              state.mutated = true;
            }
          },
          onReload: () => {
            state.reloads += 1;
          },
        },
      };
      const fast = normalize(runSelect(argv, fastEnv));
      assert.equal(state.mutated, true, `cell never reached beforeLock: ${entry.name}`);
      appendAll(freshBox.ledger);
      const fresh = normalize(runSelect(argv, freshBox.env));

      assert.equal(state.reloads, entry.expectReloads, `reload_count mismatch for ${entry.name}`);
      assert.deepEqual(fast, fresh, `fast(S0->S1) diverged from fresh(S1) for ${entry.name}`);
      assert.equal(
        masked(readFileSync(fastBox.ledger, "utf8")),
        masked(readFileSync(freshBox.ledger, "utf8")),
        `ledger state diverged for ${entry.name}`,
      );
    } finally {
      rmSync(fastBox.root, { recursive: true, force: true });
      rmSync(freshBox.root, { recursive: true, force: true });
    }
  });
}
