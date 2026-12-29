import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import test from "node:test";

import {
  fixture,
  pythonSelect,
  taken,
  type Box,
} from "../../tooling/parity/select-journal-fixture.ts";
import { pythonRegex } from "../parity/regex.ts";
import { runSelect } from "./entry.ts";

const SELECTION_HEX = pythonRegex(String.raw`(?<=--selection )[0-9a-f]{32}\b`, "g");
const OFFERS = "claude:claude-opus-5-5,codex:gpt-6-2-sol";
const NOW = "2026-12-20T12:00:00+00:00";

function normalizeStdout(text: string): string {
  return text.replace(SELECTION_HEX, "<sel>");
}

function assertDifferential(
  assetsYaml: string,
  args: string[],
  label: string,
  extraEnv?: Record<string, string>,
) {
  fixture((b: Box) => {
    writeFileSync(b.env.assetsPath, assetsYaml);
    const env = extraEnv ? { ...b.env, env: { ...b.env.env, ...extraEnv } } : b.env;
    const before = readFileSync(b.ledger, "utf8");
    const pyRun = pythonSelect({ ...b, env }, args);
    const py = taken(b, before, { exit: pyRun.status, stdout: pyRun.stdout, stderr: pyRun.stderr });

    const n = runSelect(args, env);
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

test("tracked implementer quota status: ok and omitted default match Python", () => {
  const env = { AO_NOW: NOW };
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
      env,
    );
  }
});

test("tracked implementer quota status: low (paced, unpaced, single pool) matches Python", () => {
  const env = { AO_NOW: NOW };
  const lowAndOk = assets(
    ["  - id: claude", "    status: low", "  - id: codex", "    status: ok"].join("\n"),
  );
  assertDifferential(
    lowAndOk,
    trackedArgs("standard", "low", "item-low-t2"),
    "low unpaced T2",
    env,
  );
  assertDifferential(lowAndOk, trackedArgs("hard", "low", "item-low-t3"), "low paced T3", env);

  const singleLow = assets(["  - id: claude", "    status: low"].join("\n"));
  assertDifferential(
    singleLow,
    trackedArgs("hard", "low", "item-single-low", "claude:claude-opus-5-5"),
    "single low pool T3",
    env,
  );
});

test("tracked implementer quota status: low suppresses flat over-pace note", () => {
  const env = { AO_NOW: NOW };
  const yaml = assets(
    [
      "  - id: claude",
      "    status: low",
      "    windows:",
      "      - window: 5h",
      "        used_percent: 80",
      "        observed_at: 2026-12-20T11:55:00+00:00",
      "        resets_at: 2026-12-20T14:30:00+00:00",
      "  - id: codex",
      "    status: ok",
    ].join("\n"),
  );
  assertDifferential(yaml, trackedArgs("hard", "low", "item-low-pace"), "low + over pace", env);
});

test("tracked implementer quota status: exhausted active and expired (-> ok, -> low) match Python", () => {
  const env = { AO_NOW: NOW };
  const activeExhausted = assets(
    [
      "  - id: claude",
      "    status: exhausted",
      "    exhausted_until: 2026-12-20T18:00:00+00:00",
      "  - id: codex",
      "    status: ok",
    ].join("\n"),
  );
  assertDifferential(
    activeExhausted,
    trackedArgs("hard", "low", "item-exh-active"),
    "exhausted active",
    env,
  );

  const expiredToOk = assets(
    [
      "  - id: claude",
      "    status: exhausted",
      "    exhausted_until: 2026-12-20T10:00:00+00:00",
      "  - id: codex",
      "    status: ok",
    ].join("\n"),
  );
  assertDifferential(
    expiredToOk,
    trackedArgs("hard", "low", "item-exh-ok"),
    "exhausted expired to ok",
    env,
  );

  const expiredToLow = assets(
    [
      "  - id: claude",
      "    status: exhausted",
      "    exhausted_until: 2026-12-20T10:00:00+00:00",
      "    windows:",
      "      - window: 5h",
      "        status: low",
      "        resets_at: 2026-12-20T15:00:00+00:00",
      "  - id: codex",
      "    status: ok",
    ].join("\n"),
  );
  assertDifferential(
    expiredToLow,
    trackedArgs("hard", "low", "item-exh-low"),
    "exhausted expired to low",
    env,
  );
});

test("tracked implementer quota status: non-standard statuses fail closed at assets validation", () => {
  const env = { AO_NOW: NOW };
  for (const status of ["unknown", "stale", "capped", "preserve"]) {
    const yaml = assets(
      ["  - id: claude", `    status: ${status}`, "  - id: codex", "    status: ok"].join("\n"),
    );
    fixture((b: Box) => {
      writeFileSync(b.env.assetsPath, yaml);
      const n = runSelect(trackedArgs("hard", "low", `item-${status}`), {
        ...b.env,
        env: { ...b.env.env, ...env },
      });
      assert.deepEqual(
        n,
        { kind: "defer", reason: "the assets file needs the full check" },
        `status ${status}`,
      );
    });
  }
});

test("tracked implementer quota status: group-level low and expired exhaustion match Python", () => {
  const env = { AO_NOW: NOW };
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
  assertDifferential(yaml, trackedArgs("hard", "low", "item-grp-low"), "group status low", env);
});

test("untracked implementer and tracked reviewer with low status match Python", () => {
  const env = { AO_NOW: NOW };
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
    env,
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
    env,
  );
});

test("untracked implementer preferenceNote includes non-ok status", () => {
  const env = { AO_NOW: NOW };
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
    env,
  );
});
