import { mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { c, d, runCases, type Box } from "../commands/ledger/harness.process.test.ts";
import { storeReport } from "../receipt-archive.ts";

const query = (ref: string, mode = "summary", ...flags: string[]): string[] => [
  "handback",
  "--ref",
  ref,
  "--query",
  mode,
  ...flags,
];

function receipts(box: Box): void {
  const ledger = join(box.home, "ledger.jsonl");
  const directory = ledger + ".receipts";
  mkdirSync(directory, { mode: 0o700 });
  const sidecar = storeReport(
    directory,
    Buffer.from(
      JSON.stringify({
        STATUS: "BLOCKED",
        PR: null,
        HEAD: null,
        CHECKS: "passed",
        OBSTACLES: ["need an input"],
        VERIFICATION: [],
        SUMMARY: "waiting",
      }),
    ),
  );
  const pointer = storeReport(directory, Buffer.from("STATUS: BLOCKED\n"));
  const record = {
    event: "handback-receipt",
    repo: "orchard",
    ref: "item-1",
    check: "no-head",
    pointer,
    sidecar,
  };
  const earlier = { ...record, check: "invalid", run_id: "turn%3Aone" };
  writeFileSync(ledger + ".archive-0000000000000001", JSON.stringify(earlier) + "\n");
  writeFileSync(
    ledger,
    JSON.stringify(record) +
      "\n" +
      JSON.stringify({ ...record, check: "invalid", repo: "other" }) +
      "\n",
  );
}
const configured = {
  home: { "assets.yaml": "preferences: {handback: {summary_bytes: 512}}\n" },
  work: { ".agents/orchestration.md": "# Orchestration policy\n\n- Repo-name: orchard\n" },
  setup: receipts,
  env: (box: Box) => ({
    XDG_CONFIG_HOME: join(box.home, "config"),
    XDG_STATE_HOME: join(box.home, "state"),
    AO_LEDGER_INDEX: "0",
  }),
};

await runCases([
  c("handback reads the latest receipt for this repository", [query("item-1")], configured),
  c(
    "handback reads errors for an exact archived run",
    [query("item-1", "errors", "--run-id", "turn%3Aone")],
    configured,
  ),
  c(
    "handback does not match a different spelling of a run",
    [query("item-1", "summary", "--run-id", "turn:one")],
    configured,
  ),
  c(
    "handback refuses a query for a missing receipt on a configured host",
    [query("item-2")],
    configured,
  ),
  c("handback asks to restore a receipt with missing archive bytes", [query("item-1")], {
    ...configured,
    setup: (box) => {
      receipts(box);
      const archive = join(box.home, "ledger.jsonl.receipts");
      for (const name of readdirSync(archive)) unlinkSync(join(archive, name));
    },
  }),
  d("handback defers when Python may use the ledger projection", [query("item-1")], {
    ...configured,
    env: (box) => ({ ...configured.env(box), AO_LEDGER_INDEX: "1", AO_ENGINE: "ts" }),
  }),
  d("handback defers when AO_ENGINE is empty and runtime.engine is ts", [query("item-1")], {
    ...configured,
    home: {
      "assets.yaml": "preferences: {handback: {summary_bytes: 512}, runtime: {engine: ts}}\n",
    },
    env: (box) => ({
      XDG_CONFIG_HOME: join(box.home, "config"),
      XDG_STATE_HOME: join(box.home, "state"),
      AO_ENGINE: "",
    }),
  }),
  d("handback defers when runtime.engine is hybrid", [query("item-1")], {
    ...configured,
    home: {
      "assets.yaml": "preferences: {handback: {summary_bytes: 512}, runtime: {engine: hybrid}}\n",
    },
    env: (box) => ({
      XDG_CONFIG_HOME: join(box.home, "config"),
      XDG_STATE_HOME: join(box.home, "state"),
    }),
  }),
  d("handback defers a T3 receipt budget overlay", [query("item-1")], {
    ...configured,
    home: {
      "assets.yaml": [
        "preferences: {ledger: {index: false}}",
        "harnesses:",
        "  t3:",
        "    preferences: {handback: {summary_bytes: 300}}",
        "",
      ].join("\n"),
    },
    env: (box) => ({ ...configured.env(box), T3CODE_THREAD_ID: "t-1" }),
  }),
  d("handback defers an archived pointer with a different field order", [query("item-1")], {
    ...configured,
    setup: (box) => {
      receipts(box);
      const ledger = join(box.home, "ledger.jsonl");
      const line = readFileSync(ledger, "utf8").split("\n")[0] ?? "";
      const row = JSON.parse(line) as { pointer: { sha256: string; mode: string; path: string } };
      const { sha256, mode, path } = row.pointer;
      writeFileSync(ledger, JSON.stringify({ ...row, pointer: { sha256, mode, path } }) + "\n");
    },
  }),
]);
