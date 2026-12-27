import { join } from "node:path";

import { c, checkCli, d, runCases, type Box } from "../commands/ledger/harness.process.test.ts";

const recorded = '{"event":"report","repo":"orchard","ref":"ev-1"}\n';
const configured = {
  home: {
    "assets.yaml": "preferences: {owner_language: es, report_acks: true}\n",
    "ledger.jsonl": recorded,
    "ledger.jsonl.reports.lock": "",
  },
  work: { ".agents/orchestration.md": "# Orchestration policy\n\n- Repo-name: orchard\n" },
  env: (box: Box) => ({
    XDG_CONFIG_HOME: join(box.home, "config"),
    XDG_STATE_HOME: join(box.home, "state"),
  }),
};

const report = (event: string, kind: string, ...extra: string[]): string[] => [
  "report",
  "--event",
  event,
  "--kind",
  kind,
  ...extra,
];

const archived = c(
  "a configured update suppresses a recorded event in an archive",
  [report("ev-1", "update")],
  {
    ...configured,
    home: {
      ...configured.home,
      "ledger.jsonl": "",
      "ledger.jsonl.archive-0000000000000001": recorded,
    },
  },
);

const named = c(
  "a configured ack finds its recorded event in a named ledger via a repo alias",
  [report("ev-1", "ack", "--ledger", "alternate.jsonl")],
  {
    ...configured,
    home: {
      ...configured.home,
      "assets.yaml": "preferences: {ledger: {repo_aliases: {orchard-old: orchard}}}\n",
      "ledger.jsonl": "",
    },
    work: {
      ".agents/orchestration.md": "# Orchestration policy\n\n- Repo-name: orchard-old\n",
      "alternate.jsonl": recorded,
      "alternate.jsonl.reports.lock": "",
    },
  },
);

const fresh = d(
  "a configured report with a new event must acquire Python's report lock",
  [report("ev-2", "ack")],
  configured,
);

await runCases([
  archived,
  named,
  fresh,
  d(
    "a configured duplicate defers before creating a missing report lock",
    [report("ev-1", "update")],
    {
      ...configured,
      home: { "assets.yaml": configured.home["assets.yaml"], "ledger.jsonl": recorded },
    },
  ),
  d("a configured duplicate defers on an unreadable archive layout", [report("ev-1", "ack")], {
    ...configured,
    home: { ...configured.home, "ledger.jsonl.rollup-0000000000000001": "" },
  }),
  d("a configured duplicate defers if its ledger has a torn row", [report("ev-1", "ack")], {
    ...configured,
    home: { ...configured.home, "ledger.jsonl": '{"event":\n' + recorded },
  }),
]);

for (const spec of [archived, named, fresh]) await checkCli(spec);
