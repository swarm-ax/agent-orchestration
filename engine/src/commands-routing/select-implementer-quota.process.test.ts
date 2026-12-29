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
import { pythonRegex } from "../parity/regex.ts";
import { runSelect } from "./entry.ts";

const SELECTION_HEX = pythonRegex(String.raw`(?<=--selection )[0-9a-f]{32}\b`, "g");
const OFFERS = "claude:claude-opus-5-5,codex:gpt-6-2-sol";

function isoOffset(baseMs: number, minutes: number): string {
  return new Date(baseMs + minutes * 60_000).toISOString().slice(0, 19) + "+00:00";
}

function normalizeStdout(text: string): string {
  return text.replace(SELECTION_HEX, "<sel>");
}

type ReceiptRow = {
  candidates?: string[];
  quota_reason_mask?: Record<string, number>;
  score_breakdown?: Record<string, { calibration_replay?: { hard?: number[] } }>;
};

function assertDifferential(
  assetsYaml: string,
  args: string[],
  label: string,
  check?: (native: Answer) => void,
) {
  fixture((b: Box) => {
    writeFileSync(b.env.assetsPath, assetsYaml);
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
    check?.(native);
  });
}

const trackedArgs = (complexity: string, risk: string, ref: string, offers = OFFERS) => [
  "--role",
  "implementer",
  "--complexity",
  complexity,
  "--risk",
  risk,
  "--available",
  offers,
  "--ref",
  ref,
  "--run-id",
  "run-1",
];

function assets(providersYaml: string, prefsYaml = ""): string {
  return [
    "version: 1",
    "preferences:",
    "  pay_per_use: never",
    "  selection: {receipt_ttl_hours: 876000}",
    prefsYaml,
    "providers:",
    providersYaml,
    "",
  ]
    .filter((line) => line !== "")
    .join("\n");
}

void test("tracked implementer quota status: ok and omitted default match Python", () => {
  for (const [label, statusLine] of [
    ["explicit ok", "    status: ok"],
    ["omitted status", ""],
  ] as const) {
    assertDifferential(
      assets(
        ["  - id: claude", statusLine, "  - id: codex", "    status: ok"]
          .filter(Boolean)
          .join("\n"),
      ),
      trackedArgs("hard", "low", "item-ok"),
      label,
    );
  }
});

void test("tracked implementer quota status: low (paced, unpaced, single pool) matches Python", () => {
  const lowAndOk = assets(
    ["  - id: claude", "    status: low", "  - id: codex", "    status: ok"].join("\n"),
  );
  assertDifferential(lowAndOk, trackedArgs("standard", "low", "item-low-t2"), "low unpaced T2");
  assertDifferential(lowAndOk, trackedArgs("hard", "low", "item-low-t3"), "low paced T3", (res) => {
    const row = res.rows[0] as ReceiptRow;
    assert.equal(
      row.score_breakdown?.["claude:claude-opus-5-5@high"]?.calibration_replay?.hard?.[3],
      1,
    );
  });

  const singleLow = assets(["  - id: claude", "    status: low"].join("\n"));
  assertDifferential(
    singleLow,
    trackedArgs("hard", "low", "item-single-low", "claude:claude-opus-5-5"),
    "single low pool T3",
  );
});

void test("tracked implementer quota status: low suppresses flat over-pace note while ok emits it", () => {
  const nowMs = Date.now();
  const observed = isoOffset(nowMs, -5);
  const resets = isoOffset(nowMs, 150);
  const makeYaml = (status: string) =>
    assets(
      [
        "  - id: claude",
        `    status: ${status}`,
        "    windows:",
        "      - window: 5h",
        "        used_percent: 80",
        `        observed_at: ${observed}`,
        `        resets_at: ${resets}`,
        "  - id: codex",
        "    status: ok",
      ].join("\n"),
    );

  assertDifferential(
    makeYaml("ok"),
    trackedArgs("hard", "low", "item-ok-pace"),
    "ok + over pace",
    (res) => {
      assert.ok(res.stdout.includes("note: over pace:"), res.stdout);
      const row = res.rows[0] as ReceiptRow;
      assert.equal(row.quota_reason_mask?.over_pace, 1);
    },
  );

  assertDifferential(
    makeYaml("low"),
    trackedArgs("hard", "low", "item-low-pace"),
    "low + over pace",
    (res) => {
      assert.ok(!res.stdout.includes("over pace:"), res.stdout);
      const row = res.rows[0] as ReceiptRow;
      assert.equal(row.quota_reason_mask?.over_pace, 1);
    },
  );
});

void test("tracked implementer quota status: exhausted active and expired (-> ok, -> low) match Python", () => {
  const nowMs = Date.now();
  const activeExhausted = assets(
    [
      "  - id: claude",
      "    status: exhausted",
      `    exhausted_until: ${isoOffset(nowMs, 360)}`,
      "    unparsed: true",
      "  - id: codex",
      "    status: ok",
    ].join("\n"),
  );
  assertDifferential(
    activeExhausted,
    trackedArgs("hard", "low", "item-exh-active"),
    "exhausted active with an unparsed reset report",
    (res) => {
      assert.ok(res.stdout.includes("note: provider exhausted: claude"), res.stdout);
      const row = res.rows[0] as ReceiptRow;
      assert.equal(row.quota_reason_mask?.exhausted, 1);
      assert.deepEqual(row.candidates, ["codex:gpt-6-2-sol@medium"]);
    },
  );

  const expiredToOk = assets(
    [
      "  - id: claude",
      "    status: exhausted",
      `    exhausted_until: ${isoOffset(nowMs, -120)}`,
      "  - id: codex",
      "    status: ok",
    ].join("\n"),
  );
  assertDifferential(
    expiredToOk,
    trackedArgs("hard", "low", "item-exh-ok"),
    "exhausted expired to ok",
    (res) => {
      assert.ok(
        res.stdout.includes("previous exhaustion expired -> treating provider as ok"),
        res.stdout,
      );
      const row = res.rows[0] as ReceiptRow;
      assert.equal(row.quota_reason_mask?.exhausted, 0);
    },
  );

  const expiredToLow = assets(
    [
      "  - id: claude",
      "    status: exhausted",
      `    exhausted_until: ${isoOffset(nowMs, -120)}`,
      "    windows:",
      "      - window: 5h",
      "        status: low",
      `        resets_at: ${isoOffset(nowMs, 180)}`,
      "  - id: codex",
      "    status: ok",
    ].join("\n"),
  );
  assertDifferential(
    expiredToLow,
    trackedArgs("hard", "low", "item-exh-low"),
    "exhausted expired to low",
    (res) => {
      assert.ok(
        res.stdout.includes("previous exhaustion expired -> treating provider as low"),
        res.stdout,
      );
      const row = res.rows[0] as ReceiptRow;
      assert.equal(row.quota_reason_mask?.exhausted, 0);
      assert.equal(
        row.score_breakdown?.["claude:claude-opus-5-5@high"]?.calibration_replay?.hard?.[3],
        1,
      );
    },
  );
});

void test("tracked implementer quota status: non-standard statuses fail closed at assets validation", () => {
  for (const status of ["unknown", "stale", "capped", "preserve"]) {
    const yaml = assets(
      ["  - id: claude", `    status: ${status}`, "  - id: codex", "    status: ok"].join("\n"),
    );
    fixture((b: Box) => {
      writeFileSync(b.env.assetsPath, yaml);
      const n = runSelect(trackedArgs("hard", "low", `item-${status}`), b.env);
      assert.deepEqual(
        n,
        { kind: "defer", reason: "the assets file needs the full check" },
        `status ${status}`,
      );
    });
  }
});

void test("tracked implementer quota status: group-level low and expired exhaustion match Python", () => {
  const yaml = assets(
    [
      "  - id: claude",
      "    status: ok",
      "    groups:",
      "      - name: opus",
      "        models: [claude-opus-5-5]",
      "        status: low",
      "        window: 5h",
      "  - id: codex",
      "    status: ok",
    ].join("\n"),
  );
  assertDifferential(
    yaml,
    trackedArgs("hard", "low", "item-grp-low"),
    "group status low",
    (res) => {
      const row = res.rows[0] as ReceiptRow;
      assert.equal(
        row.score_breakdown?.["claude:claude-opus-5-5@high"]?.calibration_replay?.hard?.[3],
        1,
      );
    },
  );
});

void test("untracked implementer and tracked reviewer with low status match Python", () => {
  const yaml = assets(
    ["  - id: claude", "    status: low", "  - id: codex", "    status: ok"].join("\n"),
  );
  const untrackedYaml = [
    "version: 1",
    "preferences:",
    "  pay_per_use: never",
    "providers:",
    "  - id: claude",
    "    status: low",
    "  - id: codex",
    "    status: ok",
    "",
  ].join("\n");
  assertDifferential(
    untrackedYaml,
    [
      "--complexity",
      "standard",
      "--risk",
      "low",
      "--available",
      OFFERS,
      "--surface-rule",
      "stacked",
    ],
    "untracked stacked low+ok",
  );
  assertDifferential(
    yaml,
    [
      "--role",
      "reviewer",
      "--implementer",
      "claude-opus-5-5",
      "--complexity",
      "standard",
      "--risk",
      "low",
      "--available",
      OFFERS,
      "--ref",
      "item-rev-low",
      "--run-id",
      "run-rev",
    ],
    "tracked reviewer low+ok",
  );
});

void test("untracked implementer preferenceNote includes non-ok status", () => {
  const yaml = assets(
    ["  - id: claude", "    status: low", "  - id: codex", "    status: ok"].join("\n"),
  );
  assertDifferential(
    yaml,
    [
      "--complexity",
      "standard",
      "--risk",
      "low",
      "--available",
      "claude:claude-opus-5-5",
      "--ui",
      "--prefer-family",
      "codex",
    ],
    "untracked preferenceNote with low status",
    (res) => {
      assert.ok(res.stdout.includes(", status low)"), res.stdout);
    },
  );
});
