// Route contract for tracked `select` with `--surface-rule` (no `--plan`, `--override`,
// `--phase`, `--current`, `--repo`, `--repo-dir`):
//
// Answered (routed through `selectItem` -> `selectReviewer` with exact Python parity):
// - Implementer: --role implementer --complexity --risk --rubric --surface-rule --run-id --ref --available (any flag order)
// - Reviewer:    --role reviewer --implementer --complexity --risk --rubric --surface-rule --run-id --ref --available
// - Reviewer with --prefer-family: Python ignores --prefer-family when --implementer is set (`orch_dispatch_select.py:495-513`)
//
// Deferred unchanged (zero stdout, zero stderr, zero ledger writes):
// - Missing --ref (e.g. --surface-rule + --run-id + --rubric without --ref) -> "tracked or phased selection"
// - Implementer with --prefer-family + --surface-rule -> "tracked or phased selection"
// - Any of --phase, --current, --repo, --repo-dir, --plan -> "tracked or phased selection"
//
// Refused with zero ledger writes (must match Python exit code and leave ledger untouched):
// - Invalid --rubric (defers before any write; Python exits 1 with 0 writes)
// - Duplicate --run-id (refuses/defers before any write; Python exits 1 with 0 writes)
//
// Must never happen:
// - Writing to the ledger before validation completes or on any defer/refusal.
// - Printing stdout/stderr on any defer.
// - Taking the reviews lock on any implementerForm defer.
// - Dropping `surface_rule`, `rubric`, `run_id`, `ref`, or 32-hex `idempotency_key` from the receipt.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { fixture, pythonSelect, type Box } from "../../tooling/parity/select-journal-fixture.ts";
import { guardDefer } from "../../tooling/parity/write-guard.ts";
import { pythonRegex } from "../parity/regex.ts";
import { runSelect } from "./entry.ts";

const IDEMPOTENCY_KEY = pythonRegex("^[0-9a-f]{32}$");

const RUBRIC = "size=1,uncertainty=1,deps=0,consequences=1,verification=1,coordination=0";
const OFFERS = "claude:claude-opus-5-5,codex:gpt-6-2-sol";

function isolate(box: Box): Box {
  const home = box.env.env.HOME ?? box.root;
  return {
    ...box,
    env: {
      ...box.env,
      env: {
        ...box.env.env,
        CODEX_HOME: join(home, "codex"),
        CLAUDE_CONFIG_DIR: join(home, "claude"),
      },
    },
  };
}

function normalizeRows(raw: string): Record<string, unknown>[] {
  const trimmed = raw.trim();
  if (trimmed === "") return [];
  return trimmed.split("\n").map((line) => {
    const row = JSON.parse(line) as Record<string, unknown>;
    const key = row.idempotency_key;
    assert.ok(typeof key === "string");
    assert.match(key, IDEMPOTENCY_KEY);
    assert.equal(typeof row.ts, "string");
    delete row.ts;
    delete row.idempotency_key;
    return row;
  });
}

function assertParity(args: readonly string[], runId: string, surfaceRule: string): void {
  fixture((rawBox) => {
    const box = isolate(rawBox);
    const result = guardDefer(["select", ...args], () => runSelect(args, box.env));
    assert.equal(result.kind, "handled", result.kind === "defer" ? result.reason : "");
    const tsRows = normalizeRows(readFileSync(box.ledger, "utf8"));
    fixture((rawOther) => {
      const other = isolate(rawOther);
      const oracle = pythonSelect(other, [...args]);
      assert.equal(result.exitCode, oracle.status, oracle.stdout + oracle.stderr);
      assert.equal(result.stdout, oracle.stdout);
      assert.equal(result.stderr, oracle.stderr);
      const pyRows = normalizeRows(readFileSync(other.ledger, "utf8"));
      assert.deepEqual(tsRows, pyRows);
      assert.equal(tsRows.length, 1);
      const [receipt] = tsRows;
      assert.ok(receipt !== undefined);
      assert.equal(receipt.event, "select-receipt");
      assert.equal(receipt.run_id, runId);
      assert.equal(receipt.ref, "item-7");
      assert.equal(receipt.surface_rule, surfaceRule);
      assert.deepEqual(receipt.rubric, {
        size: 1,
        uncertainty: 1,
        deps: 0,
        consequences: 1,
        verification: 1,
        coordination: 0,
      });
    });
  });
}

const shapes: Array<[string, string[], string, string]> = [
  [
    "shape 1 (9x): implementer with --surface-rule",
    [
      "--role",
      "implementer",
      "--complexity",
      "standard",
      "--risk",
      "low",
      "--rubric",
      RUBRIC,
      "--surface-rule",
      "bounded-work",
      "--run-id",
      "impl-surface-1",
      "--ref",
      "item-7",
      "--available",
      OFFERS,
    ],
    "impl-surface-1",
    "bounded-work",
  ],
  [
    "shape 2 (5x): reviewer with --implementer and --surface-rule",
    [
      "--role",
      "reviewer",
      "--implementer",
      "claude-opus-5-5",
      "--complexity",
      "standard",
      "--risk",
      "low",
      "--rubric",
      RUBRIC,
      "--surface-rule",
      "harness",
      "--run-id",
      "rev-surface-1",
      "--ref",
      "item-7",
      "--available",
      OFFERS,
    ],
    "rev-surface-1",
    "harness",
  ],
  [
    "shape 3 (1x): implementer with reordered flags",
    [
      "--role",
      "implementer",
      "--complexity",
      "standard",
      "--risk",
      "low",
      "--run-id",
      "impl-surface-reordered",
      "--ref",
      "item-7",
      "--rubric",
      RUBRIC,
      "--available",
      OFFERS,
      "--surface-rule",
      "stacked",
    ],
    "impl-surface-reordered",
    "stacked",
  ],
  [
    "shape 4 (1x): reviewer with --implementer, --prefer-family, and --surface-rule",
    [
      "--role",
      "reviewer",
      "--implementer",
      "claude-opus-5-5",
      "--complexity",
      "standard",
      "--risk",
      "low",
      "--prefer-family",
      "openai",
      "--rubric",
      RUBRIC,
      "--surface-rule",
      "hours",
      "--run-id",
      "rev-surface-pref",
      "--ref",
      "item-7",
      "--available",
      OFFERS,
    ],
    "rev-surface-pref",
    "hours",
  ],
];

for (const [name, args, runId, surfaceRule] of shapes) {
  await test(name, () => assertParity(args, runId, surfaceRule));
}

await test("negative control: invalid --rubric refuses/defers with 0 writes", () =>
  fixture((rawBox) => {
    const box = isolate(rawBox);
    const args = [
      "--role",
      "implementer",
      "--complexity",
      "standard",
      "--risk",
      "low",
      "--rubric",
      "size=9",
      "--surface-rule",
      "bounded-work",
      "--run-id",
      "bad-rubric-1",
      "--ref",
      "item-7",
      "--available",
      OFFERS,
    ];
    const before = readFileSync(box.ledger, "utf8");
    const result = guardDefer(["select", ...args], () => runSelect(args, box.env));
    assert.equal(result.kind, "defer");
    assert.equal(readFileSync(box.ledger, "utf8"), before);
    fixture((rawOther) => {
      const other = isolate(rawOther);
      const oracle = pythonSelect(other, [...args]);
      assert.equal(oracle.status, 1, oracle.stdout + oracle.stderr);
      assert.equal(readFileSync(other.ledger, "utf8"), "");
    });
  }));

await test("negative control: duplicate --run-id refuses/defers with 0 writes", () =>
  fixture((rawBox) => {
    const box = isolate(rawBox);
    const args = [
      "--role",
      "implementer",
      "--complexity",
      "standard",
      "--risk",
      "low",
      "--rubric",
      RUBRIC,
      "--surface-rule",
      "bounded-work",
      "--run-id",
      "dup-run-1",
      "--ref",
      "item-7",
      "--available",
      OFFERS,
    ];
    const first = guardDefer(["select", ...args], () => runSelect(args, box.env));
    assert.equal(first.kind, "handled");
    assert.equal(first.exitCode, 0);
    const afterFirst = readFileSync(box.ledger, "utf8");
    const second = guardDefer(["select", ...args], () => runSelect(args, box.env));
    assert.equal(second.kind, "defer");
    assert.equal(readFileSync(box.ledger, "utf8"), afterFirst);
    fixture((rawOther) => {
      const other = isolate(rawOther);
      const pyFirst = pythonSelect(other, args);
      assert.equal(pyFirst.status, 0, pyFirst.stdout + pyFirst.stderr);
      const pyAfterFirst = readFileSync(other.ledger, "utf8");
      const pySecond = pythonSelect(other, args);
      assert.equal(pySecond.status, 1, pySecond.stdout + pySecond.stderr);
      assert.equal(readFileSync(other.ledger, "utf8"), pyAfterFirst);
    });
  }));

const stillDeferred: Array<[string, string[]]> = [
  ["--phase present", ["--phase", "plan"]],
  ["--current present", ["--current", "codex:gpt-6-2-sol@medium"]],
  ["--repo present", ["--repo", "orchard"]],
  ["--repo-dir present", ["--repo-dir", "."]],
  ["--plan present", ["--plan", "garden"]],
  ["implementer with --prefer-family", ["--prefer-family", "openai"]],
];

for (const [label, extra] of stillDeferred) {
  await test(`negative control: ${label} still defers unchanged with 0 writes`, () =>
    fixture((rawBox) => {
      const box = isolate(rawBox);
      const args = [
        "--role",
        "implementer",
        "--complexity",
        "standard",
        "--risk",
        "low",
        "--rubric",
        RUBRIC,
        "--surface-rule",
        "bounded-work",
        "--run-id",
        "defer-1",
        "--ref",
        "item-7",
        "--available",
        OFFERS,
        ...extra,
      ];
      let locked = false;
      const before = readFileSync(box.ledger, "utf8");
      const result = guardDefer(["select", ...args], () =>
        runSelect(args, {
          ...box.env,
          selectHooks: {
            beforeLock: () => {
              locked = true;
              throw new Error("unexpected lock");
            },
          },
        }),
      );
      assert.equal(locked, false, "defer must not lock");
      assert.deepEqual(result, { kind: "defer", reason: "tracked or phased selection" });
      assert.equal(readFileSync(box.ledger, "utf8"), before);
    }));
}

await test("negative control: missing --ref still defers unchanged with 0 writes", () =>
  fixture((rawBox) => {
    const box = isolate(rawBox);
    const args = [
      "--role",
      "implementer",
      "--complexity",
      "standard",
      "--risk",
      "low",
      "--rubric",
      RUBRIC,
      "--surface-rule",
      "bounded-work",
      "--run-id",
      "defer-no-ref",
      "--available",
      OFFERS,
    ];
    let locked = false;
    const before = readFileSync(box.ledger, "utf8");
    const result = guardDefer(["select", ...args], () =>
      runSelect(args, {
        ...box.env,
        selectHooks: {
          beforeLock: () => {
            locked = true;
            throw new Error("unexpected lock");
          },
        },
      }),
    );
    assert.equal(locked, false, "defer must not lock");
    assert.deepEqual(result, { kind: "defer", reason: "tracked or phased selection" });
    assert.equal(readFileSync(box.ledger, "utf8"), before);
  }));

const EXHAUSTED_ASSETS = [
  "version: 1",
  "providers:",
  "  - id: claude",
  "    status: exhausted",
  "    resets_at: 2099-01-01T00:00:00Z",
  "  - id: codex",
  "    status: exhausted",
  "    resets_at: 2099-01-01T00:00:00Z",
  "",
].join("\n");

function assertQuotaHoldParity(
  args: readonly string[],
  expectedSurfaceLine: string | undefined,
): void {
  fixture((rawBox) => {
    const box = isolate(rawBox);
    writeFileSync(box.env.assetsPath, EXHAUSTED_ASSETS);
    const result = guardDefer(["select", ...args], () => runSelect(args, box.env));
    assert.equal(result.kind, "handled", result.kind === "defer" ? result.reason : "");
    assert.equal(result.exitCode, 4, result.stdout + result.stderr);
    const tsRows = normalizeRows(readFileSync(box.ledger, "utf8"));
    fixture((rawOther) => {
      const other = isolate(rawOther);
      writeFileSync(other.env.assetsPath, EXHAUSTED_ASSETS);
      const oracle = pythonSelect(other, [...args]);
      assert.equal(result.exitCode, oracle.status, oracle.stdout + oracle.stderr);
      assert.equal(result.stdout, oracle.stdout);
      assert.equal(result.stderr, oracle.stderr);
      const pyRows = normalizeRows(readFileSync(other.ledger, "utf8"));
      assert.deepEqual(tsRows, pyRows);
      if (expectedSurfaceLine !== undefined) {
        assert.ok(result.stdout.includes(expectedSurfaceLine), result.stdout);
      } else {
        assert.equal(result.stdout.includes("surface:"), false, result.stdout);
      }
    });
  });
}

await test("quota hold: implementer with --surface-rule bounded-work prints surface line", () =>
  assertQuotaHoldParity(
    [
      "--role",
      "implementer",
      "--complexity",
      "standard",
      "--risk",
      "low",
      "--rubric",
      RUBRIC,
      "--surface-rule",
      "bounded-work",
      "--run-id",
      "impl-quota-hold-1",
      "--ref",
      "item-7",
      "--available",
      OFFERS,
    ],
    "surface: subagent (bounded-work)",
  ));

await test("quota hold: reviewer with --surface-rule bounded-work prints surface line", () =>
  assertQuotaHoldParity(
    [
      "--role",
      "reviewer",
      "--implementer",
      "claude-opus-5-5",
      "--complexity",
      "standard",
      "--risk",
      "low",
      "--rubric",
      RUBRIC,
      "--surface-rule",
      "bounded-work",
      "--run-id",
      "rev-quota-hold-1",
      "--ref",
      "item-7",
      "--available",
      OFFERS,
    ],
    "surface: subagent (bounded-work)",
  ));

await test("quota hold: without --surface-rule omits surface line", () =>
  assertQuotaHoldParity(
    [
      "--role",
      "implementer",
      "--complexity",
      "standard",
      "--risk",
      "low",
      "--rubric",
      RUBRIC,
      "--run-id",
      "impl-quota-hold-no-surface",
      "--ref",
      "item-7",
      "--available",
      OFFERS,
    ],
    undefined,
  ));
