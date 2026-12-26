import { decodeForgeCache } from "../../src/backlog/forge-cache.ts";
import {
  datedBacklog,
  readBacklogLedger,
  type LedgerSource,
} from "../../src/backlog/ledger-source.ts";
import { backlogMicros } from "../../src/backlog/timestamp.ts";

const stamp = "2026-12-26T12:00:00.000001Z";
const now = backlogMicros(stamp);
if (now === null) throw new Error("probe timestamp");
const utf8 = new TextEncoder();
const cache = decodeForgeCache(
  utf8.encode(
    `{"example/widget":{"9":{"state":"open","ts":"${stamp}","signatures":["a:b:c"]},"2":{"state":"open","ts":"${stamp}","signatures":["a:b:c"]}}}`,
  ),
  now,
  1800,
);
const source: LedgerSource = {
  inventory: () => [
    { suffix: "", revision: "a" },
    { suffix: ".archive-0000000000000001", revision: "b" },
  ],
  read(suffix) {
    return utf8.encode(
      suffix === ""
        ? '{"event":"friction","ts":"2026-12-26T12:00:00.000002Z"}'
        : 'ignored\r{"event":"gate","ts":"2026-12-26T12:00:00.000001Z"}\n',
    );
  },
};
const ledger = readBacklogLedger(source);
const dated = datedBacklog(ledger, now);
if (
  cache.activeSignatures.get("a:b:c")?.[1] !== 9 ||
  dated.length !== 1 ||
  dated[0]?.[0] !== 2 ||
  dated[0][1].event !== "gate"
)
  throw new Error(JSON.stringify({ ledger, dated, states: cache.states }));
