import assert from "node:assert/strict";
import { test } from "node:test";

import {
  answers,
  policies,
  three,
  type Call,
  type Host,
  type Kit,
} from "./alias-evidence-fixture.test.ts";

type Answer = "retry" | "cap" | "alias" | "move";
type Cell = [cell: string, answer: Answer, hosts: readonly Host[], call: Omit<Call, "host">];

const both = ["github", "forge"] as const;
const gh = ["github"] as const;
const says = {
  retry: '"$REVIEW_BASE"',
  cap: "review-round --cap",
  move: "if the owner confirms this repository move, add",
  alias: "whether to map candidate to example",
};
const review = (repo: string) => (k: Kit) => [
  k.row({
    ref: "PR-7",
    ref_identity: undefined,
    base: "1".repeat(40),
    head: "2".repeat(40),
    repo,
  }),
];
const limit = (k: Kit) => three((run_id) => ({ ...review("example")(k)[0], run_id }));
const hash = () => "#7";
const mapped = (repo: string, ref: string) => (k: Kit) =>
  `    legacy_item_refs: {${k.target}: {repo: ${repo}, ref: ${ref}}}\n`;

const moved = (k: Kit) =>
  k.row({ ref: k.target.replace(k.path, "other/path"), ref_identity: undefined });
const capped = (k: Kit) => k.row({ repo: "example", event: "review-cap", result: undefined });
const event = (name: string) => (k: Kit) => [k.row({ repo: "example", event: name })];

const owned = { rows: review("example"), assets: mapped("example", "PR-7") };
const [live, saved, absent] = [
  { ...owned, source: "live" },
  { ...owned, source: "saved" },
  { ...owned, source: "absent", ref: hash },
] as const;
const duplicate = { renamed: [policies.duplicate] };
const cells: Cell[] = [
  [
    "E03 old commit with another invalid field",
    "retry",
    gh,
    { source: "live", renamed: [policies.invalid], rows: review("oldname") },
  ],
  [
    "E04 head without a policy, shallow clone",
    "retry",
    gh,
    { source: "absent", ref: hash, shallow: true, last: null, rows: review("example") },
  ],
  [
    "E05 head with an unreadable policy",
    "retry",
    gh,
    { source: "live", last: Uint8Array.of(0xff, 0xfe, 0x0a), rows: review("example") },
  ],
  ["(ex) full history", "retry", both, live],
  ["(ex) full history, saved state", "retry", both, saved],
  ["(ex) shallow clone", "retry", both, { ...live, shallow: true }],
  ["(ex) shallow clone at the limit", "cap", both, { ...live, shallow: true, rows: limit }],
  ["(ex) commit with two names", "retry", both, { ...live, ...duplicate }],
  ["(ex) shallow clone, saved state", "retry", both, { ...saved, shallow: true }],
  ["(ex) commit with two names, saved state", "retry", both, { ...saved, ...duplicate }],
  ["(ex) shallow clone without a forge", "retry", gh, { ...absent, shallow: true }],
  ["(ex) shallow clone with --plan", "retry", gh, { ...absent, shallow: true, more: ["--plan"] }],
  ["(ex) commit with two names without a forge", "retry", gh, { ...absent, ...duplicate }],
  [
    "a map to the requested project",
    "alias",
    both,
    {
      ...live,
      rows: (k) => [k.row({ ref: "PR-7", ref_identity: undefined })],
      assets: mapped("candidate", "PR-7"),
    },
  ],
  [
    "a map to a plan of the checkout's project",
    "alias",
    both,
    {
      source: "live",
      rows: (k) => k.plan("work", { repo: "example" }).slice(1),
      assets: mapped("example", "work"),
    },
  ],
  ["a moved repository", "move", both, { source: "live", rows: (k) => [moved(k)] }],
  [
    "a moved repository, relative assets",
    "move",
    gh,
    { ...absent, more: ["--assets", "../state/assets.yaml"], assets: "", rows: (k) => [moved(k)] },
  ],
  [
    "a moved repository after a cap decision",
    "move",
    ["forge"],
    { source: "live", rows: (k) => [capped(k), moved(k)] },
  ],
  [
    "a moved repository with --plan",
    "move",
    ["forge"],
    { source: "live", more: ["--plan"], rows: (k) => [moved(k), capped(k)] },
  ],
  ["a cap decision of the checkout", "cap", both, { source: "live", rows: (k) => [capped(k)] }],
  [
    "a cap decision with --plan",
    "cap",
    both,
    { source: "live", more: ["--plan"], rows: (k) => [capped(k)] },
  ],
  ["gate telemetry", "alias", both, { source: "live", rows: event("gate") }],
  [
    "one review without a project",
    "alias",
    gh,
    { source: "live", rows: (k) => [k.row({ repo: undefined })] },
  ],
];

for (const [cell, answer, hosts, given] of cells)
  for (const host of hosts)
    void test(`alias history ${cell}: ${given.source} ${host}`, (t) => {
      const { python, native } = answers(t, { ...given, host });
      assert.ok(python.reply.stdout.includes(says[answer]), python.reply.stdout);
      assert.deepEqual(native.reply, { status: "handled", ...python.reply });
      assert.equal(python.wrote, answer === "alias");
      assert.equal(native.wrote, python.wrote);
      assert.equal(native.calls, python.calls);
    });
