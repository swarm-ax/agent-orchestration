import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  c,
  checkout,
  d,
  git,
  runCases,
  type Box,
} from "../commands/ledger/harness.process.test.ts";
import { storeReport } from "../receipt-archive.ts";

// Route | native decision | unchanged defer | forbidden effects
// Query | exact receipt key after cleaning or local fetch-remote proof | projection refresh,
//   unsupported Git input | no archive/ledger writes, lock, or forge access.
// Report | --repo-dir selects Git and policy, with input paths still relative to cwd | unmodelled
//   checkout spellings | no archive/ledger writes, lock, or forge access for classification.
// Unfinished report | checkout-qualified ref or cleaned ref in the retry | completion/observation
//   and dispatch binding | no archive/ledger writes, lock, or forge access.
// Blocked/invalid intake | archive and append one receipt; false auto-classify uses the manual
//   action | active attribution or PR/head requiring verification | no completion or forge access.

const CANONICAL = "github.com/o/worker#7";
const FLAT = "github.com-o-worker#7";
const PR = "https://github.com/o/worker/pull/7";
const REPORT = "STATUS: DONE\n";
const BLOCKED = "STATUS: BLOCKED\n";
const INDEXLESS = { env: () => ({ AO_LEDGER_INDEX: "0" }) };

function worker(box: Box): void {
  checkout(box);
  git(box, "remote", "add", "origin", "git@github.com:o/caller.git");
  const work = join(box.work, "worker");
  mkdirSync(join(work, "nested"), { recursive: true });
  const other = { ...box, work };
  checkout(other);
  git(other, "remote", "add", "origin", "git@github.com:o/fork.git");
  git(other, "remote", "add", "upstream", "git@github.com:o/worker.git");
}

function seed(box: Box, good: string, trailing: readonly string[] = []): void {
  worker(box);
  const ledger = join(box.home, "ledger.jsonl");
  const directory = ledger + ".receipts";
  mkdirSync(directory, { mode: 0o700 });
  const pointer = storeReport(directory, Buffer.from(BLOCKED));
  const row = {
    event: "handback-receipt",
    repo: "fork",
    check: "no-head",
    pointer,
    run_id: "turn-1",
  };
  const rows = [
    { ...row, ref: good },
    { ...row, ref: good === FLAT ? CANONICAL : FLAT, check: "invalid" },
    { ...row, ref: good, repo: "caller", check: "invalid" },
  ];
  writeFileSync(
    ledger,
    [...rows.map((record) => JSON.stringify(record)), ...trailing].join("\n") + "\n",
  );
}

const query = (ref: string) => [
  "handback",
  "--ref",
  ref,
  "--query",
  "summary",
  "--repo-dir",
  "worker/nested",
];
const report = (ref: string, ...flags: string[]) => [
  "handback",
  "--ref",
  ref,
  "--report",
  "report.md",
  "--repo-dir",
  "worker/nested",
  ...flags,
];

await runCases([
  ...[
    ["  my item  ", "my-item"],
    ["./inputs/item one.md", "item-one.md"],
    ["PR #7", "PR-#7"],
    ["!", "item"],
    [CANONICAL, CANONICAL],
    [PR, "https:-github.com-o-worker-pull-7"],
    ["other.example/o/worker#7", "other.example-o-worker#7"],
  ].map(([raw = "", key = ""]) =>
    c(`query resolves ${JSON.stringify(raw)}`, [query(raw)], {
      ...INDEXLESS,
      setup: (box) => seed(box, key),
    }),
  ),
  c(
    "a query follows removal and replacement of the checkout's matching fetch remote",
    [
      query(CANONICAL),
      (box) => {
        git({ ...box, work: join(box.work, "worker") }, "remote", "remove", "upstream");
        return query(CANONICAL);
      },
      (box) => {
        git(
          { ...box, work: join(box.work, "worker") },
          "remote",
          "add",
          "upstream",
          "git@github.com:O/Worker.git",
        );
        return query(CANONICAL);
      },
    ],
    { ...INDEXLESS, setup: (box) => seed(box, CANONICAL) },
  ),
  ...["event", "repo", "ref", "run_id"].map((key) =>
    c(
      `empty ${key} values never shadow the selected forge receipt`,
      [[...query(CANONICAL), "--run-id", "turn-1"]],
      {
        ...INDEXLESS,
        setup: (box) => {
          const row = { event: "handback-receipt", repo: "fork", ref: CANONICAL, run_id: "turn-1" };
          const trailing = ["[]", "{}", '""', "0", "0.0", "null"].map((value) =>
            JSON.stringify({ ...row, [key]: "EMPTY" }).replace('"EMPTY"', value),
          );
          seed(box, CANONICAL, trailing);
        },
      },
    ),
  ),
  c("report checks delivery against the selected checkout", [report("task", "--expect-pr")], {
    ...INDEXLESS,
    setup: worker,
    work: { "report.md": REPORT + `PR ${PR}, head 0123abc\n` },
  }),
  ...[CANONICAL, PR, "other.example/o/worker#7"].map((ref) =>
    c(`blocked retry resolves ${ref} against the selected checkout`, [report(ref)], {
      ...INDEXLESS,
      setup: worker,
      work: { "report.md": BLOCKED },
    }),
  ),
  c(
    "false auto classification leaves an actionable report for manual recording",
    [report(CANONICAL, "--run-id", "turn-1", "--effective", "test:model@low")],
    {
      ...INDEXLESS,
      setup: worker,
      home: {
        "assets.yaml":
          "preferences: {select: {early_handback_limit: 0}, handback: {auto_classify: false}}\n",
      },
      work: { "report.md": BLOCKED },
    },
  ),
  d(
    "true auto classification with complete fields still defers before recording",
    [report(CANONICAL, "--run-id", "turn-1", "--effective", "test:model@low")],
    {
      ...INDEXLESS,
      setup: worker,
      home: {
        "assets.yaml":
          "preferences: {select: {early_handback_limit: 0}, handback: {auto_classify: true}}\n",
      },
      work: { "report.md": BLOCKED },
    },
  ),
  d("query defers before refreshing the projection", [query(CANONICAL)], {
    setup: (box) => seed(box, CANONICAL),
    env: () => ({ AO_LEDGER_INDEX: "1" }),
  }),
]);
