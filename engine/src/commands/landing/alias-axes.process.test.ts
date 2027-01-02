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

const says = {
  alias: "whether to map candidate to example",
  plan: "is not the one plan reviewed for this range",
  move: "if the owner confirms this repository move, add",
  retry: '"$REVIEW_BASE"',
  cap: "review-round --cap",
  url: '--ref "$CHANGE_REQUEST_URL"',
  correction: "correct-identity",
};
type Answer = keyof typeof says;
type Given = Omit<Call, "host">;
type Row = ReturnType<Kit["row"]>;
type Cell = [cell: string, answer: Answer, hosts: readonly Host[], call: Given];

const both = ["github", "forge"] as const;
const [gh, forge] = [["github"], ["forge"]] as const;
const [live, saved, absent] = [
  { source: "live" },
  { source: "saved" },
  { source: "absent" },
] as const;
const plan = { more: ["--plan"] };
const old = { ref: "PR-7", ref_identity: undefined };
const short = { ref: "PR-7" };
const reviews = (k: Kit, fields: Row) =>
  three((run_id) => k.row({ result: "clean", ...fields, run_id }));
const cleaned = (k: Kit) => k.target.replaceAll("/", "-");

const own = { repo: "example" };
const ours = (k: Kit) => k.row({ ...own, result: "clean" });
const moved = (k: Kit) =>
  k.row({ ref: k.target.replace(k.path, "other/path"), ref_identity: undefined });

// `--plan-ref`: only a plan that this range reviewed can answer it.
const named = { ...live, more: ["--plan-ref", "work"] };
const labels: Cell[] = [
  ["a review of the checkout", "plan", gh, { ...named, rows: (k) => [ours(k)] }],
  ["a finding of the request", "plan", gh, { ...named, rows: (k) => [k.row(old)] }],
  ["a finding of the checkout", "plan", gh, { ...named, rows: (k) => [{ ...k.row(old), ...own }] }],
  ["a moved repository", "move", gh, { ...named, rows: (k) => [moved(k)] }],
];
// A row can state the request as the ledger spells it.
const spelled = (k: Kit) => [k.row({ ref: cleaned(k), ref_identity: undefined })];
const spelledClean = (k: Kit) => reviews(k, { ref: cleaned(k), ref_identity: undefined });
const spellings: Cell[] = [
  ["a finding on the cleaned ref", "alias", gh, { ...live, rows: spelled }],
  ["a finding on the cleaned ref", "alias", gh, { ...saved, rows: spelled }],
  ["a finding on the cleaned ref", "alias", gh, { ...absent, rows: spelled }],
  ["a finding on the cleaned ref", "alias", forge, { ...live, rows: spelled }],
  ["a finding on the cleaned ref, --plan", "alias", gh, { ...absent, ...plan, rows: spelled }],
  ["clean reviews on the cleaned ref", "correction", both, { ...live, rows: spelledClean }],
  ["a finding on another spelling", "correction", both, { ...live, rows: (k) => [k.row(old)] }],
  [
    "clean reviews on another spelling",
    "correction",
    both,
    { ...absent, ref: () => "#7", rows: (k) => reviews(k, old) },
  ],
];

// The committed names end at the forge's base, or at the remote tip that the range was read from.
const past = { ...old, repo: "oldname", base: "1".repeat(40), head: "2".repeat(40) };
const renamed = { upstream: policies.old, rows: (k: Kit) => [k.row(past)] };
const many = (k: Kit) => reviews(k, past);
const tips: Cell[] = [
  ["a name of the remote tip", "retry", both, { ...absent, ...renamed }],
  [
    "a name of the remote tip, short ref",
    "retry",
    both,
    { ...absent, ...renamed, ref: () => "#7" },
  ],
  ["a name of the remote tip, --plan", "retry", both, { ...absent, ...renamed, ...plan }],
  ["a name of the remote tip at the limit", "cap", both, { ...absent, ...renamed, rows: many }],
  ["a name of the forge's base", "retry", both, { ...live, ...renamed }],
  ["a name of the forge's base", "retry", both, { ...saved, ...renamed }],
];

// One project under two stored names is two projects until an identity is corrected.
const assets = "  ledger:\n    repo_aliases:\n      cand-alias: candidate\n";
const [path, mixed] = [
  (k: Kit) => k.path + "#7",
  (names: (string | undefined)[], ref: (k: Kit) => string) => (k: Kit) =>
    names.map((repo, at) =>
      k.row({ ref: ref(k), ref_identity: undefined, repo, result: "clean", run_id: `r${at}` }),
    ),
];
const alias = "cand-alias";
const two = mixed([alias, alias, "candidate"], path);
const stored: Cell[] = [
  [
    "one stored name",
    "correction",
    gh,
    { ...absent, assets, ref: path, rows: mixed([alias, alias, alias], path) },
  ],
  [
    "two stored names",
    "alias",
    gh,
    { ...live, assets, rows: mixed([alias, alias, "candidate"], cleaned) },
  ],
];

// An `identity-correction` row changes what an earlier row proves.
const unknown = (k: Kit, fields: Row = {}) =>
  k.row({ ref_identity: k.fact("unknown", "7"), ...fields });
const fixedTo =
  (kind: string, route: string, fields: Row = {}, more: Row = {}) =>
  (k: Kit) => {
    const row = unknown(k, fields);
    return [row, k.correct(row, k.fact(kind, "7", route), more)];
  };
const clean = { result: "clean" };
const pull = (fields?: Row, more?: Row) => fixedTo("pr", "pull", fields, more);
const issue = (fields?: Row) => fixedTo("issue", "issues", fields);
const early = (k: Kit) => pull(clean)(k).toReversed();
const twice = (k: Kit) =>
  ["a", "b", "c"].flatMap((run_id) => [
    ...pull({ ...clean, run_id })(k),
    ...issue({ ...clean, run_id })(k).slice(1),
  ]);
const corrected: Cell[] = [
  ["a finding made a pull request", "alias", gh, { ...live, rows: pull() }],
  ["a finding on a short ref made a pull request", "alias", gh, { ...live, rows: pull(short) }],
  ["clean reviews made two things", "correction", gh, { ...live, rows: twice }],
  ["a clean review made a pull request", "url", forge, { ...saved, rows: pull(clean) }],
  ["a clean review made an issue", "url", forge, { ...saved, rows: issue(clean) }],
  ["a clean review, corrected before it", "url", forge, { ...saved, rows: early }],
  ["a correction of another project", "url", forge, { ...saved, rows: pull(clean, own) }],
];

// The advisory above an `alias` is not ported for every spelling.
const plain = (text: string) =>
  text
    .split("\n")
    .filter((line) => !line.startsWith("advisory: "))
    .join("\n");

for (const [group, cells] of Object.entries({ labels, spellings, tips, stored, corrected }))
  for (const [cell, answer, hosts, given] of cells)
    for (const host of hosts)
      void test(`alias axes ${group} ${cell}: ${given.source} ${host}`, (t) => {
        const { python, native } = answers(t, { ...given, host });
        assert.ok(python.reply.stdout.includes(says[answer]), python.reply.stdout);
        assert.ok(native.reply.status === "handled");
        const [theirs, mine] = [plain(python.reply.stdout), plain(native.reply.stdout)];
        if (answer === "correction")
          assert.ok(mine.includes("hold landing; cannot prove which project owns this ref"), mine);
        else assert.equal(mine, theirs);
        assert.equal(native.reply.exitCode, python.reply.exitCode);
        assert.equal(native.reply.stderr, python.reply.stderr);
        assert.equal(native.wrote, python.wrote);
        assert.equal(native.calls, python.calls);
      });

// A correction that moves a row to another project is not ported.
const rehomed = (k: Kit) => {
  const local = { version: 1, kind: "local", namespace: "candidate", local_id: "PR-7" };
  const row = k.row({ ...short, ref_identity: { ...local, external: "unverified" } });
  return [row, k.correct(row, k.fact("pr", "7", "pull"), { ...own, rehome_from: "candidate" })];
};
for (const host of both) {
  void test(`alias axes an unported correction holds after a forge read: ${host}`, (t) => {
    const { native } = answers(t, { ...live, host, rows: rehomed });
    assert.ok(native.reply.status === "handled");
    assert.equal(native.reply.exitCode, 3);
    assert.ok(native.reply.stdout.includes("cannot prove which project owns this ref"));
    assert.equal(native.wrote, false);
  });
  void test(`alias axes an unported correction is left to Python: ${host}`, (t) => {
    const { native } = answers(t, { ...saved, host, rows: rehomed });
    assert.deepEqual(native.reply, { status: "defer", reason: "landing identity correction" });
    assert.equal(native.wrote, false);
  });
}

void test("alias axes two stored names of a short ref keep main's defer", (t) => {
  const { native } = answers(t, { ...absent, host: "github", assets, ref: path, rows: two });
  assert.deepEqual(native.reply, { status: "defer", reason: "store-or-ref" });
  assert.equal(native.wrote, false);
});
