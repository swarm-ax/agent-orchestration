import { createHash } from "node:crypto";
import { symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { ASSETS, c, d, runCases, rx, type Box } from "./harness.process.test.ts";

const NOW = "2026-01-02T00:00:00+00:00";
const OLD = new Date("2026-01-01T00:00:00Z");
const plan = "## Current state\n\nWork in progress.\n";
const report = (event = "e1", target = "garden", now = NOW, kind = "update") => [
  "report",
  "--event",
  event,
  "--kind",
  kind,
  "--plan",
  target,
  "--now",
  now,
];
const withPlan = (body = plan) => ({
  home: { "plans/garden.md": body },
  setup: ({ home }: Box) => utimesSync(join(home, "plans/garden.md"), OLD, OLD),
});
const table = "| ID | Item | State | Needs owner |\n| --- | --- | --- | --- |\n";
const staleKey = rx`"plan_refresh":"[0-9a-f]{16}:2026-01-02"`;
const noWrite = {
  ...withPlan(),
  assetsAt: "assets.yaml",
  unset: [ASSETS],
  work: { garden: plan },
  setup: ({ work }: Box) => utimesSync(join(work, "garden"), OLD, OLD),
  env: ({ home }: Box) => ({ XDG_CONFIG_HOME: home }),
};

await runCases([
  c(
    "stale plan warns once per day across events and symlinks",
    [
      report(),
      report(),
      ({ home }) => report("e2", join(home, "garden-alias.md")),
      report("e3", "garden", "2026-01-03T00:00:00+00:00"),
    ],
    {
      ...withPlan(),
      setup: (box) => {
        withPlan().setup(box);
        symlinkSync("plans/garden.md", join(box.home, "garden-alias.md"));
      },
      has: staleKey,
    },
  ),
  c(
    "fresh plan reports without a refresh marker",
    [report("e1", "garden", "2026-01-01T23:59:59+00:00")],
    withPlan(),
  ),
  c(
    "completed rows keep an old plan inactive",
    [report()],
    withPlan(plan + table + "| g1 | Plant | done | no |\n"),
  ),
  c(
    "explicit assets appear in both follow-up commands",
    [({ home }) => [...report(), "--assets", join(home, "assets.yaml")]],
    withPlan(),
  ),
  c(
    "explicit checkout and assets appear in both follow-up commands",
    [
      ({ home }) => [
        ...report(),
        "--repo-dir",
        "other checkout",
        "--assets",
        join(home, "assets.yaml"),
      ],
    ],
    {
      ...withPlan(),
      work: { "other checkout/.agents/orchestration.md": "- Repo-name: reporting\n" },
      has: staleKey,
    },
  ),
  c(
    "validation rejects plans without Current state before touching the ledger",
    [report()],
    withPlan("# Garden\n"),
  ),
  c(
    "validation rejects a plan on an ack before touching the ledger",
    [report("e1", "garden", NOW, "ack")],
    withPlan(),
  ),
  c("unlocated --now prints the stale hint and skips all writes", [report()], noWrite),
  c(
    "honors a configured stale threshold and nudge timezone",
    [report("e1", "garden", "2026-01-01T12:00:00+00:00")],
    {
      ...withPlan(),
      home: {
        ...withPlan().home,
        "assets.yaml": "preferences: {board: {stale_hours: 1, nudge_timezone: America/New_York}}\n",
      },
      has: rx`"plan_refresh":"[0-9a-f]{16}:2026-01-01"`,
    },
  ),
  c(
    "honors plan-wide pauses",
    [report()],
    withPlan(plan + '<!-- orch:paused {"plan":"waiting"} -->\n'),
  ),
  c("finds refresh claims in archives even under another repository", [report()], {
    ...withPlan(),
    setup: (box) => {
      withPlan().setup(box);
      const path = join(box.home, "plans/garden.md");
      const hash = createHash("sha256").update(path).digest("hex").slice(0, 16);
      writeFileSync(
        join(box.home, "ledger.jsonl.archive-0000000000000001"),
        JSON.stringify({
          event: "report",
          repo: "other",
          ref: "old",
          plan_refresh: `${hash}:2026-01-02`,
        }) + "\n",
      );
    },
  }),
  c("a duplicate event still validates its plan", [report()], {
    home: { "ledger.jsonl": '{"event":"report","repo":"work","ref":"e1"}\n' },
  }),
  c(
    "incomplete item updates are rejected before touching the ledger",
    [
      [...report(), "--state", "done"],
      [...report(), "--item", "g1"],
      ["report", "--event", "e1", "--kind", "update", "--item", "g1"],
      ["report", "--event", "e1", "--kind", "update", "--state", "done"],
    ],
    withPlan(plan + table + "| g1 | Plant | active | no |\n"),
  ),
  c(
    "an explicit item update emits orch.py item without a refresh marker",
    [
      [...report(), "--item", "g1", "--state", "done"],
      [...report(), "--item", "g1", "--state", "done"],
      [...report("e2"), "--item", "Plant", "--state", "done"],
    ],
    withPlan(plan + table + "| g1 | Plant | active | no |\n"),
  ),
  c(
    "an explicit item update matching the current state falls through to stale refresh",
    [[...report(), "--item", "g1", "--state", "in progress"]],
    {
      ...withPlan(plan + table + "| g1 | Plant | in progress | no |\n"),
      has: staleKey,
    },
  ),
  c(
    "an explicit item update on a paused stale plan still emits orch.py item",
    [[...report(), "--item", "g1", "--state", "done"]],
    withPlan(
      plan + table + "| g1 | Plant | active | no |\n" + '<!-- orch:paused {"plan":"waiting"} -->\n',
    ),
  ),
  c(
    "missing, ambiguous, invalid-state and new-title item updates match Python",
    [
      [...report(), "--item", "g999", "--state", "done"],
      [...report(), "--item", "g1", "--state", "not-a-state"],
      [...report(), "--item", "Plant new tree", "--state", "done"],
    ],
    withPlan(plan + table + "| g1 | Plant | active | no |\n"),
  ),
  d(
    "control characters in item selector defer at the shared flag reader",
    [[...report(), "--item", "g1\nline", "--state", "done"]],
    withPlan(plan + table + "| g1 | Plant | active | no |\n"),
  ),
  c(
    "ambiguous item selector is rejected before touching the ledger",
    [[...report(), "--item", "Plant", "--state", "done"]],
    withPlan(plan + table + "| g1 | Plant | active | no |\n| g2 | Plant | active | no |\n"),
  ),
  c(
    "item update with explicit assets and repo-dir repeats relative flags",
    [
      ({ home }) => [
        ...report(),
        "--item",
        "g1",
        "--state",
        "done",
        "--repo-dir",
        "other checkout",
        "--assets",
        join(home, "assets.yaml"),
      ],
    ],
    {
      ...withPlan(plan + table + "| g1 | Plant | active | no |\n"),
      work: { "other checkout/.agents/orchestration.md": "- Repo-name: reporting\n" },
    },
  ),
  d(
    "item update with a selector starting with a dash defers at the shared flag reader",
    [[...report(), "--item=-weird", "--state", "done"]],
    withPlan(plan + table + "| g1 | Plant | active | no |\n"),
  ),
  c(
    "item update with a plan slug colliding with a subcommand uses a path",
    [[...report("e1", "sync"), "--item", "g1", "--state", "done"]],
    {
      home: { "plans/sync.md": plan + table + "| g1 | Plant | active | no |\n" },
      setup: ({ home }: Box) => utimesSync(join(home, "plans/sync.md"), OLD, OLD),
    },
  ),
  c(
    "item update rejects a plan on an ack before touching the ledger",
    [[...report("e1", "garden", NOW, "ack"), "--item", "g1", "--state", "done"]],
    withPlan(plan + table + "| g1 | Plant | active | no |\n"),
  ),
  d(
    "non-ASCII item selector defers before any report writes",
    [[...report(), "--item", "pl\u00e1nt", "--state", "done"]],
    withPlan(plan + table + "| g1 | Plant | active | no |\n"),
  ),
  d("forge reconciliation defers before any report writes", [report()], {
    ...withPlan(),
    home: { ...withPlan().home, "assets.yaml": "preferences: {board: {reconcile: true}}\n" },
  }),
]);
