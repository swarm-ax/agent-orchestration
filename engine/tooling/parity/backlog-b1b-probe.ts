import {
  backlogPreferences,
  issueFields,
  itemConfig,
  priorityConfig,
} from "../../src/backlog/config.ts";
import { ranked, type ScoreItem } from "../../src/backlog/score.ts";
import type { YamlMap, YamlValue } from "../../src/core/yaml.ts";

const assets: YamlMap = new Map([
  [
    "preferences",
    new Map<string, YamlValue>([
      [
        "backlog",
        new Map<string, YamlValue>([
          ["half_life_days", 2.5],
          ["auto_signal_threshold", 3],
        ]),
      ],
      ["priority", new Map([["enabled", false]])],
    ]),
  ],
]);
const global = priorityConfig(assets);
const local = priorityConfig(assets, new Map([["enabled", true]]));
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
