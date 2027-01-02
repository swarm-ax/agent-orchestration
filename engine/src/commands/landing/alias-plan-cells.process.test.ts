import assert from "node:assert/strict";
import { test } from "node:test";

import { answers, type Call, type Host, type Kit } from "./alias-evidence-fixture.test.ts";

const both = ["github", "forge"] as const;
const ALIAS = "whether to map";
const actionOf = (stdout: string) =>
  stdout.split("\n").find((line) => line.startsWith("action: ")) ?? "";

const two = (k: Kit) => [...k.plan(), ...k.plan("work2")];
const planThenFinding = (k: Kit) => [...k.plan(), k.row({ ref: "PR-7", ref_identity: undefined })];
const planThenCanonical = (k: Kit) => [...k.plan(), k.row()];

type Cell = [
  title: string,
  call: Omit<Call, "host">,
  hosts: readonly Host[],
  marker: (host: Host) => string,
  rc?: number,
];

const cells: Cell[] = [
  // E45: saved, one plan of requested / base / third project
  [
    "E45 saved one plan (requested)",
    { source: "saved", rows: (k) => k.plan() },
    both,
    (h) => (h === "github" ? "review-round --cap" : '--ref "$CHANGE_REQUEST_URL"'),
  ],
  [
    "E45 saved one plan (base)",
    { source: "saved", rows: (k) => k.plan("work", { repo: "example" }) },
    both,
    (h) => (h === "github" ? "review-round --cap" : '--ref "$CHANGE_REQUEST_URL"'),
  ],
  [
    "E45 saved one plan (third)",
    { source: "saved", rows: (k) => k.plan("work", { repo: "third" }) },
    both,
    (h) => (h === "github" ? "review-round --cap" : '--ref "$CHANGE_REQUEST_URL"'),
  ],
  // E46: saved, two plans
  [
    "E46 saved two plans",
    { source: "saved", rows: two },
    both,
    (h) => (h === "github" ? '"$REVIEW_BASE"' : '--ref "$CHANGE_REQUEST_URL"'),
  ],
  // E47: saved, one plan then a finding
  [
    "E47 saved one plan then legacy finding",
    { source: "saved", rows: planThenFinding },
    both,
    (h) => (h === "github" ? "review-round --cap" : '--ref "$CHANGE_REQUEST_URL"'),
  ],
  [
    "E47 saved one plan then canonical finding",
    { source: "saved", rows: planThenCanonical },
    both,
    () => "review-round --cap",
  ],
  // E48: live, one plan of base or third project
  [
    "E48 live one plan (base)",
    { source: "live", rows: (k) => k.plan("work", { repo: "example" }) },
    both,
    () => "review-round --cap",
  ],
  [
    "E48 live one plan (third)",
    { source: "live", rows: (k) => k.plan("work", { repo: "third" }) },
    both,
    () => "review-round --cap",
  ],
  // E49: live, two plans / one plan then a finding
  ["E49 live two plans", { source: "live", rows: two }, both, () => '"$REVIEW_BASE"'],
  [
    "E49 live one plan then finding",
    { source: "live", rows: planThenFinding },
    both,
    () => "--plan-ref work",
  ],
  // E50: absent, one plan (any project), or one plan then a finding
  [
    "E50 absent one plan (requested)",
    { source: "absent", rows: (k) => k.plan() },
    both,
    () => "review-round --cap",
  ],
  [
    "E50 absent one plan (base)",
    { source: "absent", rows: (k) => k.plan("work", { repo: "example" }) },
    both,
    () => "review-round --cap",
  ],
  [
    "E50 absent one plan (third)",
    { source: "absent", rows: (k) => k.plan("work", { repo: "third" }) },
    both,
    () => "review-round --cap",
  ],
  [
    "E50 absent one plan then finding",
    { source: "absent", rows: planThenFinding },
    both,
    () => "review-round --cap",
  ],
  // E51: absent, one plan, ref #7
  [
    "E51 absent one plan ref #7",
    { source: "absent", ref: () => "#7", rows: (k) => k.plan() },
    both,
    () => "review-round --cap",
  ],
  // E52: absent, one plan, --plan
  [
    "E52 absent one plan --plan",
    { source: "absent", more: ["--plan"], rows: (k) => k.plan() },
    both,
    () => "review-round --cap",
    1,
  ],
];

for (const [title, call, hosts, marker, rc = 3] of cells)
  for (const host of hosts)
    void test(`1c ${title}: ${host}`, (t) => {
      const { python, native } = answers(t, { ...call, host });
      assert.equal(python.wrote, false);
      assert.equal(native.wrote, false);
      assert.equal(native.reply.status, "handled", JSON.stringify(native.reply));
      assert.equal(native.reply.exitCode, rc);
      assert.equal(native.reply.exitCode, python.reply.exitCode);
      assert.equal(actionOf(native.reply.stdout), actionOf(python.reply.stdout));
      assert.ok(actionOf(native.reply.stdout).includes(marker(host)), native.reply.stdout);
    });

// E53: controls (PR head without plan, unreviewed plan, plan on another base) across live/saved/absent & github/forge
const controls: [title: string, more: Partial<Call>, rows: Call["rows"]][] = [
  ["PR head without plan", { sibling: true }, (k) => k.plan()],
  ["unreviewed plan", {}, (k) => k.plan().slice(0, 1)],
  [
    "plan on another base",
    {},
    (k) => k.plan("work", { base: "1".repeat(40), head: "2".repeat(40) }),
  ],
];

for (const [title, more, rows] of controls)
  for (const source of ["live", "saved", "absent"] as const)
    for (const host of both)
      void test(`1c E53 control ${title}: ${source} ${host}`, (t) => {
        const { python, native } = answers(t, { host, source, rows, ...more });
        assert.ok(python.reply.stdout.includes(ALIAS), python.reply.stdout);
        if (source === "absent" && host === "forge") {
          assert.equal(native.reply.status, "defer", JSON.stringify(native.reply));
          assert.equal(native.wrote, false);
          return;
        }
        assert.deepEqual(native.reply, { status: "handled", ...python.reply });
        assert.equal(native.calls, python.calls);
        assert.equal(native.wrote, python.wrote);
      });
