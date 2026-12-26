import { readBacklogLedger } from "../../src/backlog/ledger-source.ts";
import { evaluatePromotion } from "../../src/backlog/promotion.ts";
import { backlogMicros } from "../../src/backlog/timestamp.ts";

const ts = "2026-12-26T12:00:00Z";
const ledger = readBacklogLedger({
  inventory: () => [{ suffix: "", revision: "a" }],
  read: () =>
    new TextEncoder().encode(
      `{"event":"friction","ref":"PR-1","repo":"widget","ts":"${ts}"}\n` +
        `{"event":"friction","ref":"PR-2","repo":"widget","ts":"${ts}"}\n` +
        `{"event":"friction","ref":"PR-3","repo":"widget","ts":"${ts}"}\n` +
        `{"event":"filing","ref":"tracking","issue":"#8","repo":"widget","severity":"P3","rows":[1,2,3],"ts":"${ts}"}\n`,
    ),
});
const now = backlogMicros(ts) ?? 0;
const options = { now, repo: "widget", ref: "#8", severity: "P3" };
const promotion = evaluatePromotion(ledger, ledger, options);
if (
  promotion?.effective !== "P2" ||
  promotion.score !== 6 ||
  promotion.occurrences !== 3 ||
  evaluatePromotion(ledger, ledger, { ...options, severity: "P2" }) !== null
)
  throw new Error("backlog promotion probe");
