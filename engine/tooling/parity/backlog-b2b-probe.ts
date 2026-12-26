import { backlogPreferences, priorityConfig } from "../../src/backlog/config.ts";
import { attributeBacklog } from "../../src/backlog/evidence.ts";
import { decodeForgeCache } from "../../src/backlog/forge-cache.ts";
import { readBacklogLedger } from "../../src/backlog/ledger-source.ts";
import { backlogMicros } from "../../src/backlog/timestamp.ts";

const ts = "2026-12-26T12:00:00Z";
const now = backlogMicros(ts) ?? 0;
const encoder = new TextEncoder();
const cache = decodeForgeCache(
  encoder.encode(`{"example/widget":{"8":{"state":"open","ts":"${ts}"}}}`),
  now,
  1800,
);
const rows = readBacklogLedger({
  inventory: () => [{ suffix: "", revision: "a" }],
  read: () =>
    encoder.encode(
      `{"event":"friction","issue":"example/widget#8","repo":"widget","ref":"PR-1","ts":"${ts}"}\n` +
        `{"event":"gate","gate":"land-check-docs","ref":"widget/#1","ts":"${ts}"}\n` +
        `{"event":"filing","issue":"#8","repo":"widget","ref":"tracking","rows":[1],"ts":"${ts}"}\n`,
    ),
});
const prefs = backlogPreferences(new Map());
const global = priorityConfig(new Map());
const { items } = attributeBacklog(rows, { repo: "widget", now, cache, prefs, global });
const first = items.at(0);
if (first?.occurrences !== 1 || first.blocked !== 1 || first.ref[1] !== 8)
  throw new Error("backlog attribution probe");
