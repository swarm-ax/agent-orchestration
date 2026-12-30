import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import test from "node:test";

import {
  fixture,
  pythonSelect,
  taken,
  type Answer,
  type Box,
} from "../../tooling/parity/select-journal-fixture.ts";
import { PyFloat, PyInt, type PyJson, type PyObject } from "../commands/landing/forge/py-json.ts";
import { Deferral } from "../commands/shared/result.ts";
import { pythonRegex } from "../parity/regex.ts";
import { runSelect } from "./entry.ts";
import { receiptRow, type RecordedCall, type RecordedPick, type Stamp } from "./record-rows.ts";

const SELECTION_HEX = pythonRegex(String.raw`(?<=--selection )[0-9a-f]{32}\b`, "g");
const MODEL = "gpt-6-2-sol";
const NOW = "2026-11-20T21:00:00+00:00";

function normalizeStdout(text: string): string {
  return text.replace(SELECTION_HEX, "<sel>");
}

type ReceiptRow = {
  rung?: string;
  task_shape?: Record<string, unknown>;
  quota_reason_mask?: Record<string, number>;
  [key: string]: unknown;
};

function selectBoth(
  assetsYaml: string,
  args: string[],
  label: string,
  history: Record<string, unknown>[] = [],
): { py: Answer; native: Answer; receipt: ReceiptRow } {
  let out: { py: Answer; native: Answer; receipt: ReceiptRow } | undefined;
  fixture((b: Box) => {
    writeFileSync(b.env.assetsPath, assetsYaml);
    if (history.length > 0) {
      writeFileSync(b.ledger, history.map((row) => JSON.stringify(row)).join("\n") + "\n");
    }
    const before = readFileSync(b.ledger, "utf8");
    const pyRun = pythonSelect(b, args);
    const py = taken(b, before, { exit: pyRun.status, stdout: pyRun.stdout, stderr: pyRun.stderr });

    const n = runSelect(args, b.env);
    assert.equal(n.kind, "handled", `${label}: expected handled, got ${JSON.stringify(n)}`);
    const native = taken(b, before, { exit: n.exitCode, stdout: n.stdout, stderr: n.stderr });

    assert.equal(
      native.exit,
      py.exit,
      `${label}: exitCode mismatch\nTS: ${native.stdout}\nPY: ${py.stdout}`,
    );
    assert.equal(
      normalizeStdout(native.stdout),
      normalizeStdout(py.stdout),
      `${label}: stdout mismatch\nTS: ${native.stdout}\nPY: ${py.stdout}`,
    );
    assert.equal(native.stderr, py.stderr, `${label}: stderr mismatch`);
    assert.deepEqual(native.rows, py.rows, `${label}: ledger rows mismatch`);

    const receipt = native.rows.find((row) => (row as ReceiptRow).event === "select-receipt") as
      | ReceiptRow
      | undefined;
    assert.ok(receipt !== undefined, `${label}: missing select-receipt`);
    out = { py, native, receipt };
  });
  assert.ok(out !== undefined);
  return out;
}

function baseArgs(offers: string[], extra: string[] = []): string[] {
  const available = offers.map((o) => (o.includes(":") ? o : `${o}:${MODEL}`)).join(",");
  return [
    "--available",
    available,
    "--repo",
    "private-repo",
    "--ref",
    "item-1",
    "--run-id",
    "attempt",
    "--complexity",
    "standard",
    "--risk",
    "high",
    "--now",
    NOW,
    ...extra,
  ];
}

function baseStamp(): Stamp {
  return {
    now: NOW,
    repo: "private-repo",
    identity: new Map<string, PyJson>([
      ["version", 1],
      ["kind", "local"],
      ["namespace", "private-repo"],
      ["local_id", "item-1"],
    ]),
    shadowed: false,
  };
}

function basePick(overrides: Partial<RecordedPick> = {}): RecordedPick {
  return {
    poolId: "pool-a",
    rung: "pool-a:gpt-6-2-sol@high",
    serviceTier: "default",
    candidates: ["pool-a:gpt-6-2-sol@high"],
    scoreBreakdown: new Map(),
    provisional: false,
    quotaReasonMask: new Map<string, PyJson>([
      ["exhausted", 0],
      ["capacity", 0],
      ["capped", 0],
      ["over_pace", 0],
    ]),
    action: "dispatch pool-a/gpt-6-2-sol now",
    ...overrides,
  };
}

function baseCall(overrides: Partial<RecordedCall> = {}): RecordedCall {
  return {
    complexity: "standard",
    risk: "high",
    ref: "item-1",
    repo: "private-repo",
    ...overrides,
  };
}

void test("missing paths leaves only measured task_shape and zero quota_reason_mask", () => {
  const { receipt } = selectBoth(
    "providers: []\n",
    baseArgs(["pool-a"], ["--risk", "low"]),
    "missing paths",
  );
  assert.deepEqual(receipt.task_shape, { touches_high_risk: false });
  assert.deepEqual(receipt.quota_reason_mask, {
    exhausted: 0,
    capacity: 0,
    capped: 0,
    over_pace: 0,
  });
});

function assertDeferZeroWrites(
  assetsYaml: string,
  args: string[],
  label: string,
  reason: string,
  history: Record<string, unknown>[] = [],
): ReceiptRow {
  let receipt: ReceiptRow | undefined;
  fixture((b: Box) => {
    writeFileSync(b.env.assetsPath, assetsYaml);
    if (history.length > 0) {
      writeFileSync(b.ledger, history.map((row) => JSON.stringify(row)).join("\n") + "\n");
    }
    const before = readFileSync(b.ledger, "utf8");
    const n = runSelect(args, b.env);
    assert.deepEqual(n, { kind: "defer", reason }, `${label}: unexpected native outcome`);
    assert.equal(readFileSync(b.ledger, "utf8"), before, `${label}: defer must not write ledger`);

    const pyRun = pythonSelect(b, args);
    const py = taken(b, before, { exit: pyRun.status, stdout: pyRun.stdout, stderr: pyRun.stderr });
    assert.equal(py.exit, 0, `${label}: python failed: ${py.stdout}`);
    receipt = py.rows.find((row) => (row as ReceiptRow).event === "select-receipt") as
      | ReceiptRow
      | undefined;
    assert.ok(receipt !== undefined, `${label}: missing python select-receipt`);
  });
  assert.ok(receipt !== undefined);
  return receipt;
}

void test("quota_reason_mask instance-cap retry defers fail-closed with zero writes until NP-1d", () => {
  const receipt = assertDeferZeroWrites(
    [
      "preferences:",
      "  select:",
      "    pace_aware: true",
      "providers:",
      "  - id: spent",
      "    status: exhausted",
      "  - id: busy",
      "    policy: spend-first",
      "    max_concurrent: 1",
      "  - id: hot",
      "    window: 7d",
      "    used_percent: 91",
      `    observed_at: "${NOW}"`,
      '    resets_at: "2026-11-22T21:00:00+00:00"',
      "  - id: cool",
      "    window: 7d",
      "    used_percent: 40",
      `    observed_at: "${NOW}"`,
      '    resets_at: "2026-11-22T21:00:00+00:00"',
      "  - id: backoff",
      "",
    ].join("\n"),
    baseArgs(["spent", "spent", "busy", "hot", "hot", "cool", "backoff"]),
    "distinct pools across retry",
    "instance caps",
    [
      {
        ts: NOW,
        event: "select",
        repo: "private-repo",
        ref: "occupied",
        role: "implementer",
        provider: "busy",
      },
      {
        ts: NOW,
        event: "capacity",
        provider: "backoff",
        model: MODEL,
        until: "2026-11-20T21:05:00+00:00",
      },
    ],
  );
  assert.ok(receipt.rung?.startsWith("cool:") === true);
  assert.deepEqual(receipt.quota_reason_mask, {
    exhausted: 1,
    capacity: 1,
    capped: 1,
    over_pace: 1,
  });
});

void test("advisory and unused reviewer scans do not count over_pace matching Python", () => {
  const assets = [
    "providers:",
    "  - id: hot",
    "    window: 7d",
    "    used_percent: 91",
    `    observed_at: "${NOW}"`,
    '    resets_at: "2026-11-22T21:00:00+00:00"',
    "  - id: cool",
    "",
  ].join("\n");
  for (const extra of [
    [],
    ["--complexity", "trivial"],
    ["--complexity", "trivial", "--implementer", "claude-opus-5-5"],
  ]) {
    const { receipt } = selectBoth(
      assets,
      baseArgs(["cool", "hot:claude-haiku-5-5"], extra),
      `advisory ${extra.join(" ")}`,
    );
    assert.ok(receipt.rung?.startsWith("cool:") === true);
    assert.equal(receipt.quota_reason_mask?.over_pace, 0);
  }
  const belowTier = assertDeferZeroWrites(
    assets,
    baseArgs(["cool", "hot:claude-haiku-5-5"], ["--implementer", "claude-opus-5-5"]),
    "below tier pace",
    "no reviewer meets the tier",
  );
  assert.equal(belowTier.quota_reason_mask?.over_pace, 1);
});

void test("capacity locks do not split a partitioned provider matching Python", () => {
  const models = ["claude-opus-5-5", "claude-sonnet-5-5"];
  const { receipt } = selectBoth(
    [
      "providers:",
      "  - id: antigravity",
      "    groups:",
      "      - name: shared",
      "        models:",
      "          - gemini-3-pro",
      "        window: 7d",
      "  - id: cool",
      "",
    ].join("\n"),
    baseArgs(["cool", ...models.map((m) => `antigravity:${m}`)]),
    "partitioned capacity lock",
    models.map((model) => ({
      ts: NOW,
      event: "capacity",
      provider: "antigravity",
      model,
      until: "2026-11-20T21:05:00+00:00",
    })),
  );
  assert.equal(receipt.quota_reason_mask?.capacity, 1);
});

void test("caps count only eligible pools defers fail-closed with zero writes until NP-1d", () => {
  for (const policy of ["spend-first", "preserve"]) {
    const receipt = assertDeferZeroWrites(
      [
        "providers:",
        "  - id: busy",
        `    policy: ${policy}`,
        "    max_concurrent: 1",
        "  - id: spent",
        "    status: exhausted",
        "    max_concurrent: 1",
        "  - id: avoid",
        "    policy: avoid",
        "    max_concurrent: 1",
        "  - id: cool",
        "",
      ].join("\n"),
      baseArgs(["busy", "spent", "avoid", "cool"]),
      `caps policy=${policy}`,
      "instance caps",
      ["busy", "spent", "avoid"].map((pool) => ({
        ts: NOW,
        event: "select",
        repo: "private-repo",
        ref: `occupied-${pool}`,
        role: "implementer",
        provider: pool,
      })),
    );
    assert.deepEqual(receipt.quota_reason_mask, {
      exhausted: 1,
      capacity: 0,
      capped: 1,
      over_pace: 0,
    });
  }
});

void test("receiptRow task_shape normalizes backslashes, lowercases suffixes, and hides raw paths", () => {
  const row = receiptRow(
    baseCall({
      paths: [
        "private\\src\\FILE.TS",
        "private/src/FILE.TS",
        "private/src/script.PY",
        "private/tests/test_file.py",
        "private/README.md",
      ],
    }),
    basePick(),
    baseStamp(),
    { run: "run-1", rubric: null },
  ) as unknown as Map<string, PyJson>;
  const shape = row.get("task_shape") as PyObject;
  assert.ok(shape instanceof Map);
  assert.equal(shape.get("touches_high_risk"), true);
  assert.ok(shape.get("files_log2") instanceof PyFloat);
  assert.equal((shape.get("files_log2") as PyFloat).value, 2.0);
  assert.equal((shape.get("test_ratio") as PyFloat).value, 0.25);
  assert.equal(shape.get("lang_ts"), true);
  assert.equal(shape.get("lang_py"), true);
  assert.ok(!JSON.stringify([...row.entries()]).includes("private/"));

  const posixSlashes = receiptRow(
    baseCall({ paths: ["//src/app.ts", "/src/app.ts", "///src/app.ts"] }),
    basePick(),
    baseStamp(),
    { run: "run-posix", rubric: null },
  ) as unknown as Map<string, PyJson>;
  const slashShape = posixSlashes.get("task_shape") as PyObject;
  assert.equal((slashShape.get("files_log2") as PyFloat).value, 1.0);
});

void test("receiptRow omits empty task_shape and emits orchestrator path features without touches_high_risk", () => {
  const empty = receiptRow(baseCall({ risk: "" }), basePick(), baseStamp(), {
    run: "run-1",
    rubric: null,
  }) as unknown as Map<string, PyJson>;
  assert.equal(empty.has("task_shape"), false);

  const orchWithPaths = receiptRow(
    baseCall({ orchestrator: true, risk: "", paths: ["src/app.ts", "tests/app.test.ts"] }),
    basePick(),
    baseStamp(),
    { run: "run-2", rubric: null },
  ) as unknown as Map<string, PyJson>;
  const shape = orchWithPaths.get("task_shape") as PyObject;
  assert.ok(shape instanceof Map);
  assert.equal(shape.has("touches_high_risk"), false);
  assert.equal((shape.get("files_log2") as PyFloat).value, 1.0);
  assert.equal((shape.get("test_ratio") as PyFloat).value, 0.5);
  assert.equal(shape.get("lang_ts"), true);
  assert.equal(shape.get("lang_py"), false);
});

void test("receiptRow omits absent quota_reason_mask, canonicalizes partial masks, and defers invalid values", () => {
  const omitted = receiptRow(baseCall(), basePick({ quotaReasonMask: undefined }), baseStamp(), {
    run: "run-1",
    rubric: null,
  }) as unknown as Map<string, PyJson>;
  assert.equal(omitted.has("quota_reason_mask"), false);

  const partial = receiptRow(
    baseCall(),
    basePick({ quotaReasonMask: new Map<string, PyJson>([["over_pace", new PyInt(2n)]]) }),
    baseStamp(),
    { run: "run-2", rubric: null },
  ) as unknown as Map<string, PyJson>;
  const mask = partial.get("quota_reason_mask") as PyObject;
  assert.deepEqual(
    [...mask.entries()],
    [
      ["exhausted", 0],
      ["capacity", 0],
      ["capped", 0],
      ["over_pace", 2],
    ],
  );

  for (const bad of [
    new Map<string, PyJson>([["exhausted", -1]]),
    new Map<string, PyJson>([["capacity", 1.5]]),
    new Map<string, PyJson>([["unknown_reason", 1]]),
    new Map<string, PyJson>([["capped", "1"]]),
    new Map<string, PyJson>([["capped", null]]),
  ]) {
    assert.throws(
      () =>
        receiptRow(baseCall(), basePick({ quotaReasonMask: bad }), baseStamp(), {
          run: "run-bad",
          rubric: null,
        }),
      Deferral,
    );
  }
});
