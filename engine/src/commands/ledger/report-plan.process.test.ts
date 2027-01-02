import { createHash } from "node:crypto";
import { mkdirSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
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
  c(
    "R1: legacy table without ID column preserves Program code and hashes title",
    [
      [...report("e1"), "--item", "g1", "--state", "done"],
      [...report("e2"), "--item", "Fix bug", "--state", "done"],
      [...report("e3"), "--item", "Plant seeds", "--state", "done"],
    ],
    withPlan(
      plan +
        "| Program | What | State | Needs owner |\n| --- | --- | --- | --- |\n" +
        "| g1 | Fix bug | pending | no |\n" +
        "| Plant seeds | | pending | no |\n",
    ),
  ),
  c(
    "R1: legacy table with only Item column generates deterministic i- hash ID",
    [[...report("e1"), "--item", "Plant seeds", "--state", "done"]],
    withPlan(
      plan +
        "| Item | State | Needs owner |\n| --- | --- | --- |\n" +
        "| Plant seeds | pending | no |\n",
    ),
  ),
  c(
    "R2: double .md plan file emits its relative path instead of colliding with .md",
    [
      [...report("e1", "garden.md.md"), "--item", "g1", "--state", "done"],
      ({ home }) => [
        ...report("e2", join(home, "plans/garden.md.md")),
        "--item",
        "g1",
        "--state",
        "done",
      ],
    ],
    {
      home: {
        "plans/garden.md": plan + table + "| g1 | Other | pending | no |\n",
        "plans/garden.md.md": plan + table + "| g1 | Double | pending | no |\n",
      },
      setup: ({ home }: Box) => {
        utimesSync(join(home, "plans/garden.md"), OLD, OLD);
        utimesSync(join(home, "plans/garden.md.md"), OLD, OLD);
      },
    },
  ),
  c(
    "R2: nested double .md and non-.md plan files emit relative paths; symlink resolves cleanly",
    [
      [...report("e1", "plans/sub/garden.md.md"), "--item", "g1", "--state", "done"],
      [...report("e2", "garden.txt"), "--item", "g1", "--state", "done"],
      ({ home }) => [
        ...report("e3", join(home, "plans/linked.md.md")),
        "--item",
        "g1",
        "--state",
        "done",
      ],
    ],
    {
      home: {
        "plans/linked.md.md": plan + table + "| g1 | Linked | pending | no |\n",
      },
      work: {
        "plans/sub/garden.md.md": plan + table + "| g1 | Nested | pending | no |\n",
        "garden.txt": plan + table + "| g1 | Text | pending | no |\n",
      },
      setup: ({ home, work }: Box) => {
        symlinkSync("linked.md.md", join(home, "plans/linked.md"));
        utimesSync(join(home, "plans/linked.md.md"), OLD, OLD);
        utimesSync(join(work, "plans/sub/garden.md.md"), OLD, OLD);
        utimesSync(join(work, "garden.txt"), OLD, OLD);
      },
    },
  ),
  c(
    "R3: relative AGENT_ORCHESTRATION_ASSETS matching caller cwd omits --assets",
    [
      [...report("e1"), "--item", "g1", "--state", "done"],
      [...report("e2"), "--item", "g1", "--state", "done", "--assets", "state/assets.yaml"],
    ],
    {
      work: {
        "state/assets.yaml": "preferences: {}\n",
        "state/plans/garden.md": plan + table + "| g1 | Plant | pending | no |\n",
      },
      env: () => ({ [ASSETS]: "state/assets.yaml" }),
      setup: ({ work }: Box) => utimesSync(join(work, "state/plans/garden.md"), OLD, OLD),
    },
  ),
  c(
    "R3 negative control: explicit --assets differing from relative default emits --assets",
    [[...report("e1"), "--item", "g1", "--state", "done", "--assets", "other/assets.yaml"]],
    {
      work: {
        "state/assets.yaml": "preferences: {}\n",
        "other/assets.yaml": "preferences: {}\n",
        "other/plans/garden.md": plan + table + "| g1 | Plant | pending | no |\n",
      },
      env: () => ({ [ASSETS]: "state/assets.yaml" }),
      setup: ({ work }: Box) => utimesSync(join(work, "other/plans/garden.md"), OLD, OLD),
    },
  ),
  c(
    "R4: paused plan without --item/--state ignores malformed board.state_prefixes",
    [report("e1")],
    {
      ...withPlan(plan + '<!-- orch:paused {"plan":"waiting"} -->\n'),
      home: {
        ...withPlan(plan + '<!-- orch:paused {"plan":"waiting"} -->\n').home,
        "assets.yaml": 'preferences: {board: {state_prefixes: "invalid"}}\n',
      },
    },
  ),
  c(
    "R5: broken symlink and symlink loop in plans/ do not break a .md.md plan report",
    [
      [...report("e1", "sub/garden.md.md"), "--item", "g1", "--state", "done"],
      [...report("e2", "sub/loop.md.md"), "--item", "g1", "--state", "done"],
    ],
    {
      work: {
        "state/assets.yaml": "preferences: {}\n",
        "sub/garden.md.md": plan + table + "| g1 | Broken | pending | no |\n",
        "sub/loop.md.md": plan + table + "| g1 | Loop | pending | no |\n",
      },
      env: () => ({ [ASSETS]: "state/assets.yaml" }),
      setup: ({ work }: Box) => {
        mkdirSync(join(work, "state/plans"), { recursive: true });
        symlinkSync("missing.md", join(work, "state/plans/garden.md"));
        symlinkSync("loop.md", join(work, "state/plans/loop.md"));
        utimesSync(join(work, "sub/garden.md.md"), OLD, OLD);
        utimesSync(join(work, "sub/loop.md.md"), OLD, OLD);
      },
    },
  ),
  c(
    "R5: broken symlink at cwd falls through to valid symlink in plans/",
    [[...report("e1", "sub/garden.md.md"), "--item", "g1", "--state", "done"]],
    {
      work: {
        "state/assets.yaml": "preferences: {}\n",
        "sub/garden.md.md": plan + table + "| g1 | Fallback | pending | no |\n",
      },
      env: () => ({ [ASSETS]: "state/assets.yaml" }),
      setup: ({ work }: Box) => {
        mkdirSync(join(work, "state/plans"), { recursive: true });
        symlinkSync("missing.md", join(work, "garden.md"));
        symlinkSync(join(work, "sub/garden.md.md"), join(work, "state/plans/garden.md"));
        utimesSync(join(work, "sub/garden.md.md"), OLD, OLD);
      },
    },
  ),
  d("forge reconciliation defers before any report writes", [report()], {
    ...withPlan(),
    home: { ...withPlan().home, "assets.yaml": "preferences: {board: {reconcile: true}}\n" },
  }),
]);
