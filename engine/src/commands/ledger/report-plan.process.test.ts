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
  d(
    "incomplete item updates stay with the Python validator",
    [[...report(), "--state", "done"]],
    withPlan(),
  ),
  d(
    "an explicit item update remains a separate route",
    [[...report(), "--item", "g1", "--state", "done"]],
    withPlan(),
  ),
  d("forge reconciliation defers before any report writes", [report()], {
    ...withPlan(),
    home: { ...withPlan().home, "assets.yaml": "preferences: {board: {reconcile: true}}\n" },
  }),
]);
