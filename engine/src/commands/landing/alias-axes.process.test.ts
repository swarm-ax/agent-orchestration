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

// A ledger with an `identity-correction` row keeps main's answer, whatever that row corrects.
const clean = { ...old, result: "clean" };
const claimed = (namespace: string) => ({
  ...clean,
  repo: namespace,
  ref_identity: { version: 1, kind: "local", namespace, local_id: "PR-7", external: "unverified" },
});
const pull = (k: Kit) => k.fact("pr", "7", "pull");
const at = (k: Kit, kind: string, authority: string, repo_path: string) => {
  const route = kind === "pr" ? { route: "pull" } : {};
  const proof = { fetch: `${authority}/${repo_path}`, ...route };
  return { ...k.fact(kind, "7"), authority, repo_path, proof };
};
const fixed = (k: Kit, fields: Row, identity = pull(k), more: Row = {}) => {
  const row = k.row(fields);
  return [row, k.correct(row, identity, more)];
};
const rehome = { ...own, rehome_from: "candidate" };
const rehomed = (k: Kit) => fixed(k, claimed("candidate"), pull(k), rehome);
const third = { ...claimed("third"), base: past.base, head: past.head };
const other = (k: Kit, kind: string) => at(k, kind, "other.example", "team/app");
const flat = { ...clean, ref: "https:-other.example-team-app-pull-7" };
const labelled = (ref: (k: Kit) => string) => (k: Kit) =>
  fixed(k, { ...clean, ref: ref(k), ref_identity: k.fact("unknown", "7") });
const edits: [cell: string, rows: (k: Kit) => Row[], hosts?: readonly Host[]][] = [
  // Rows of neither project.
  [
    "a third project's moved row",
    (k) =>
      fixed(k, third, at(k, "pr", "github.com", "fourth/repo"), {
        repo: "fourth",
        rehome_from: "third",
      }),
  ],
  [
    "another host's row",
    (k) => fixed(k, { ...flat, ref_identity: other(k, "unknown") }, other(k, "pr")),
  ],
  // A `rehome_from` that moves nothing.
  [
    "a move to the same project",
    (k) => fixed(k, claimed("candidate"), pull(k), { ...rehome, repo: "candidate" }),
  ],
  [
    "a move from no project",
    (k) => fixed(k, claimed("candidate"), pull(k), { ...rehome, rehome_from: "" }),
  ],
  [
    "a move as an issue",
    (k) => fixed(k, claimed("candidate"), k.fact("issue", "7", "issues"), rehome),
  ],
  // Spellings of a stored ref.
  ["an empty ref", labelled(() => "")],
  [
    "an upper-case host",
    labelled((k) => k.target.replace("forge.example", "FORGE.EXAMPLE")),
    forge,
  ],
  ["a flat URL", labelled((k) => `https:-${k.target.replaceAll("/", "-").replace("#", "-pull-")}`)],
  ["a route without a scheme", labelled((k) => k.target.replace("#", "/pull/"))],
  ["a padded ref", labelled(() => " PR-7 ")],
  ["a plain label", labelled(() => "my-pr")],
];
const corrected = edits.flatMap(([cell, rows, hosts = gh]) =>
  [live, ...(hosts === gh ? [saved] : [])].map((source): Cell => [
    cell,
    "alias",
    hosts,
    { ...source, rows },
  ]),
);

// The advisory above an `alias` is not ported for every spelling.
const plain = (text: string) =>
  text
    .split("\n")
    .filter((line) => !line.startsWith("advisory: "))
    .join("\n");

for (const [group, cells] of Object.entries({ labels, spellings, tips, stored }))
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

// A ledger with an `identity-correction` row defers before any live adapter call (Control #163).
const kept: [cell: string, rows: Given["rows"]][] = [
  ["a review moved to the checkout's project", (k) => rehomed(k)],
  ["a moved repository and a moved review", (k) => [moved(k), ...rehomed(k)]],
];
const earlyDefers: [cell: string, call: Call][] = [
  ...corrected.flatMap(([cell, , hosts, given]): [string, Call][] =>
    hosts.map((host) => [`corrected ${cell}`, { ...given, host }]),
  ),
  ...kept.flatMap(([cell, rows]): [string, Call][] =>
    [live, saved].map((source) => [`corrected ${cell}`, { ...source, host: "github", rows }]),
  ),
  ["a corrected row (--plan-ref)", { ...named, host: "github", rows: rehomed }],
  ["a corrected row (absent)", { ...absent, host: "forge", rows: rehomed }],
];
for (const [cell, call] of earlyDefers)
  void test(`alias axes ${cell} defers before live adapter: ${call.source} ${call.host}`, (t) => {
    const { native } = answers(t, call);
    assert.deepEqual(native.reply, { status: "defer", reason: "identity-correction" });
    assert.equal(native.wrote, false);
    assert.equal(native.calls, "");
  });

void test("alias axes two stored names of a short ref keeps main's defer: absent github", (t) => {
  const { native } = answers(t, { ...absent, host: "github", assets, ref: path, rows: two });
  assert.deepEqual(native.reply, { status: "defer", reason: "store-or-ref" });
  assert.equal(native.wrote, false);
});
