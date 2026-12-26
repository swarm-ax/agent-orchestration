import {
  backlogPreferences,
  issueFields,
  itemConfig,
  priorityConfig,
} from "../../src/backlog/config.ts";
import { UnsupportedBacklog } from "../../src/backlog/identity.ts";
import { ranked, type ScoreItem } from "../../src/backlog/score.ts";
const assets =
  "preferences: {backlog: {half_life_days: 2.5, auto_signal_threshold: 3}, priority: {enabled: false}}";
const global = priorityConfig(assets);
const local = priorityConfig(assets, '{"enabled":true,"thresholds":{"P1":1e1}}');
const config = itemConfig("widget", "example/widget", "widget", "example/widget", local, global);
const fields = issueFields("Priority: P3\nRecurs: by-design");
const prefs = backlogPreferences(assets);
const item: ScoreItem = {
  ref: ["widget", 8],
  config,
  scope: [],
  planReady: [false],
  blocked: 1,
  owners: 0,
  repos: 1,
  threads: 0,
  reviews: [
    [
      [0, 1, true, true],
      [0, 2, true, false],
    ],
  ],
  dispatched: false,
  ownerHeld: false,
  staleState: "",
  escalation: 0,
  occurrences: 0,
  recurrence: 0,
  priority: 1,
  effort: 1,
  risk: 1,
  filedPriority: (fields.get("priority") ?? "").toUpperCase(),
  byDesign: fields.get("recurs") === "by-design",
  structuralAdded: false,
  skillReach: 0,
};
const result = ranked([item], prefs, global, "widget");
if (result.status !== "ranked") throw new Error(result.reason);
const top = result.items[0];
if (
  top?.score !== 20 ||
  top.effectivePriority !== "P1" ||
  top.canDispatch ||
  prefs.halfLifeDays !== 2.5
)
  throw new Error(JSON.stringify(result));

const decimals =
  "preferences: {board: {forge_cache_ttl_seconds: 0.0}, priority: {skill_reach: 4.0}}";
if (backlogPreferences(decimals).forgeCacheTtlSeconds !== 1800 || priorityConfig(decimals).enabled)
  throw new Error("integral decimal lost its scalar type");
if (
  priorityConfig("", '{"thresholds":{"P0":9007199254740993.0}}').thresholds.P0 !== 9007199254740992
)
  throw new Error("decimal threshold did not round as a float");
const projected = priorityConfig("", '{"thresholds":{"P0":11,"P4":1}}');
if (!projected.enabled || projected.thresholds.P0 !== 11)
  throw new Error("unknown project threshold changed the admitted bands");
if (
  backlogPreferences("preferences: {board: {forge_cache_ttl_seconds: 2147483648}}")
    .forgeCacheTtlSeconds !== 1800
)
  throw new Error("board TTL exceeded the policy limit");
try {
  priorityConfig("", `{"extension":${"9".repeat(4301)}}`);
  throw new Error("unmodelled numeric spelling was accepted in an ignored option");
} catch (error) {
  if (!(error instanceof UnsupportedBacklog)) throw error;
}
