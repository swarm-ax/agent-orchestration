import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import test from "node:test";

import {
  fixture,
  jsonLine,
  provenRound,
  pythonSelect,
  taken,
  type Answer,
  type Box,
} from "../../tooling/parity/select-journal-fixture.ts";
import { runSelect } from "./entry.ts";

const future = "2090-01-01T00:00:00+00:00";
const assets = [
  "version: 1",
  "providers:",
  "  - id: claude",
  "    status: exhausted",
  `    resets_at: ${future}`,
  "  - id: codex",
  "    status: exhausted",
  `    resets_at: ${future}`,
  "",
].join("\n");

const marked = provenRound(0, 42);
const unmarked = provenRound(1, 42);
const flatPull = {
  ...marked,
  ref: "https:-github.com-acme-orchard-pull-42",
  ref_identity: {
    ...(marked["ref_identity"] as Record<string, unknown>),
    proof: { fetch: "github.com/acme/orchard", route: "pull" },
  },
};

function sandbox(
  rows: readonly Record<string, unknown>[],
  run: (b: Box, start: string) => Answer,
): Answer {
  const start = rows.map(jsonLine).join("");
  let result: Answer | undefined;
  fixture((b) => {
    writeFileSync(b.env.assetsPath, assets);
    writeFileSync(b.ledger, start);
    result = run(b, start);
  });
  assert.ok(result);
  return result;
}

const cases = [
  { ref: "#42", rows: [marked], marks: ["same"] },
  { ref: "#42", rows: [flatPull, unmarked], marks: ["distinct", "same"] },
  { ref: "#42", rows: [], marks: [] },
  { ref: "task-42", rows: [marked], marks: [], gateRef: "item-0dac28a66a39d237b6b91fa2" },
];

for (const { ref, rows, marks, gateRef = ref } of cases) {
  void test(`exhausted select writes the Python gate row for ${ref} with marks ${marks.join(",") || "absent"}`, () => {
    const argv = [
      "--role",
      "reviewer",
      "--complexity",
      "standard",
      "--risk",
      "low",
      "--implementer",
      "claude-opus-5-5",
      "--ref",
      ref,
      "--run-id",
      "turn-1",
      "--available",
      "claude:claude-sonnet-5-5,codex:gpt-6-2-sol",
    ];
    const python = sandbox(rows, (b, start) => {
      const p = pythonSelect(b, argv);
      return taken(b, start, { exit: p.status, stdout: p.stdout, stderr: p.stderr });
    });
    const native = sandbox(rows, (b, start) => {
      const n = runSelect(argv, b.env);
      assert.equal(n.kind, "handled", JSON.stringify(n));
      return taken(b, start, { exit: n.exitCode, stdout: n.stdout, stderr: n.stderr });
    });
    assert.equal(python.exit, 4, python.stdout + python.stderr);
    assert.deepEqual(python.rows, [
      {
        event: "gate",
        gate: "select",
        ref: `orchard/${gateRef}`,
        reason: "hold",
        component: "skill:agent-orchestration",
        host_id: "test-host",
        skill_version: (python.rows[0] as Record<string, unknown> | undefined)?.["skill_version"],
        ...(marks.length === 0
          ? {}
          : {
              ref_shadow: marks.map((current) => ({
                reader: "cap",
                current,
                shadow: "unresolved",
              })),
            }),
      },
    ]);
    assert.deepEqual(native, python);
  });
}
