import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import {
  answers,
  policies,
  three,
  work,
  type Call,
  type Host,
  type Kit,
} from "./alias-evidence-fixture.test.ts";

const says = {
  retry: '"$REVIEW_BASE"',
  cap: "review-round --cap",
  url: '--ref "$CHANGE_REQUEST_URL"',
  correction: "correct-identity",
};
type Answer = keyof typeof says;
type Cell = [cell: string, answer: Answer, hosts: readonly Host[], call: Omit<Call, "host">];

const both = ["github", "forge"] as const;
const [gh, forge] = [["github"], ["forge"]] as const;
const other = { base: "1".repeat(40), head: "2".repeat(40) };
const old = { ref: "PR-7", ref_identity: undefined };
const shapes = {
  finding: (k: Kit) => [k.row(old)],
  findings: (k: Kit) => three((run_id) => k.row({ ...old, run_id })),
  clean: (k: Kit) => [k.row({ ...old, result: "clean" })],
  "old range": (k: Kit) => [k.row({ ...old, ...other })],
  "granted issue": (k: Kit) => [
    k.row({ ref: k.issue, ...work }),
    k.row({ ref: k.issue, result: "clean" }),
    ...shapes.unnamed(k),
  ],
  unnamed: (k: Kit) => three((run_id) => k.row({ repo: undefined, result: "clean", run_id })),
  mixed: (k: Kit) => [k.row(old), k.row({ ref: k.issue })],
  foreign: (k: Kit) => [k.row({ ...old, repo: "example" })],
};
type Shape = keyof typeof shapes;
const each = (
  cell: string,
  answer: Answer,
  hosts: readonly Host[],
  call: Omit<Call, "host" | "rows">,
  names: readonly Shape[],
): Cell[] =>
  names.map((name) => [`${cell} ${name}`, answer, hosts, { ...call, rows: shapes[name] }]);

const unproven = ["finding", "findings", "old range", "granted issue", "unnamed", "mixed"] as const;
const [live, saved, absent] = [
  { source: "live" },
  { source: "saved" },
  { source: "absent" },
] as const;
const savedLinked = { ...saved, linked: true };
const cells: Cell[] = [
  ...each("M2", "correction", both, live, unproven),
  ...each("M3", "retry", both, live, ["foreign"]),
  ...each("M18", "correction", gh, saved, unproven),
  ...each("M18", "url", forge, saved, unproven),
  ...each("M19", "url", forge, saved, ["clean"]),
  ...each("M20", "retry", both, saved, ["foreign"]),
  ...each("M22", "correction", gh, savedLinked, ["finding", "unnamed", "mixed"]),
  ...each("M22", "url", forge, savedLinked, ["finding", "unnamed", "mixed"]),
  ...each("M23", "url", forge, savedLinked, ["clean"]),
  ...each("M24", "retry", both, savedLinked, ["foreign"]),
  ...each("M26", "correction", gh, savedLinked, ["granted issue"]),
  ...each("M26", "url", forge, savedLinked, ["granted issue"]),
  ...each("M37", "correction", gh, absent, ["finding", "findings", "old range", "mixed"]),
  ...each("M38", "retry", gh, absent, ["foreign"]),
  ...each("M39", "correction", gh, absent, ["granted issue", "unnamed"]),
  [
    "E2 granted issue, one unnamed review",
    "url",
    forge,
    { ...savedLinked, rows: (k) => shapes["granted issue"](k).slice(0, 3) },
  ],
  [
    "E6 clean reviews at the limit",
    "correction",
    both,
    { ...live, rows: (k) => three((run_id) => k.row({ ...old, result: "clean", run_id })) },
  ],
  [
    "E6 cap decision",
    "correction",
    both,
    {
      ...live,
      rows: (k) => [
        k.row({ ...old, event: "review-cap", decision: "redesign", result: undefined }),
      ],
    },
  ],
  ["E24 --plan", "correction", gh, { ...absent, more: ["--plan"], rows: shapes.finding }],
  ["E31 uppercase range", "correction", gh, { ...savedLinked, rows: (k) => upper(k) }],
  ["E31 uppercase range", "url", forge, { ...savedLinked, rows: (k) => upper(k) }],
  [
    "E37 a ref without its host",
    "correction",
    gh,
    {
      ...absent,
      ref: (k) => k.path + "#7",
      rows: (k) =>
        three((run_id) =>
          k.row({
            ref: k.path + "#7",
            ref_identity: undefined,
            repo: undefined,
            result: "clean",
            run_id,
          }),
        ),
    },
  ],
];

function upper(k: Kit) {
  const range = { base: k.base.toUpperCase(), head: k.head.toUpperCase() };
  return [
    k.row({ ref: k.issue, ...work, ...range }),
    k.row({ ref: k.issue, result: "clean", ...range }),
    ...shapes.unnamed(k),
  ];
}

const shallow = { shallow: true, rows: (k: Kit) => [k.row({ ...old, ...other, repo: "example" })] };
const hash = () => "#7";
const witnessed: Cell[] = [
  ["A1 shallow clone", "retry", forge, { ...live, ...shallow }],
  [
    "A2 shallow clone at the limit",
    "cap",
    gh,
    {
      ...live,
      ...shallow,
      rows: (k) => three((run_id) => k.row({ ...old, ...other, repo: "example", run_id })),
    },
  ],
  [
    "A3 commit with two names",
    "retry",
    gh,
    { ...live, rows: shallow.rows, renamed: [policies.duplicate] },
  ],
  ["A4 shallow clone without a forge", "retry", gh, { ...absent, ...shallow, ref: hash }],
  [
    "A5 shallow clone with --plan",
    "retry",
    gh,
    { ...absent, ...shallow, ref: hash, more: ["--plan"] },
  ],
  ["A6 shallow clone, saved state", "retry", forge, { ...saved, ...shallow }],
  [
    "A7 old name above the boundary",
    "retry",
    gh,
    {
      ...live,
      shallow: true,
      renamed: [policies.old],
      rows: (k) => [k.row({ ...old, ...other, repo: "oldname" })],
    },
  ],
];

for (const [cell, answer, hosts, given] of [...cells, ...witnessed])
  for (const host of hosts)
    void test(`alias evidence ${cell}: ${given.source} ${host}`, (t) => {
      const { python, native } = answers(t, { ...given, host });
      assert.ok(python.reply.stdout.includes(says[answer]), python.reply.stdout);
      assert.equal(python.wrote, false);
      assert.equal(native.wrote, false);
      assert.equal(native.calls, python.calls);
      if (answer !== "correction") {
        assert.deepEqual(native.reply, { status: "handled", ...python.reply });
        return;
      }
      assert.ok(native.reply.status === "handled");
      assert.equal(native.reply.exitCode, python.reply.exitCode);
      assert.equal(native.reply.stderr, python.reply.stderr);
      const { stdout } = native.reply;
      assert.ok(stdout.includes("hold landing; cannot prove which project owns this ref"), stdout);
      assert.ok(!stdout.includes(says.correction), stdout);
    });

void test("the correction text is a declared exception of land-check", () => {
  const file = join(import.meta.dirname, "../../../tooling/parity/deliberate-diffs.json");
  const { gate_exceptions: declared } = JSON.parse(readFileSync(file, "utf8")) as {
    gate_exceptions: { id: string; commands: string[] }[];
  };
  const entry = declared.find(({ id }) => id === "D-3823-correction-text");
  assert.deepEqual(entry?.commands, ["land-check"]);
});
