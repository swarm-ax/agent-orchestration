import test from "node:test";

import { check, plan, row, type Spec } from "./host-harness.process.test.ts";
import { runPair, type Spec as OwnerSpec } from "./owner-harness.process.test.ts";

// The issue flow lines of `board` for plans that name a repository, over a host with no forge cache.
const repo = (name: string, rows = [row("r1", "pending", "#7")], fields = "") =>
  plan(rows, `Repo: ${name}\n${fields}`);
const FLOW = "issue flow github.com/acme/widgets: unavailable";
const two = {
  "a.md": repo("acme/widgets"),
  "b.md": repo("`https://gitlab.com/group/project`"),
  "c.md": plan([row("c1", "pending")]),
  "d.md": repo("Acme/Widgets", [row("d1", "done", "#9")]),
};
const growth = (days: string) => `preferences: {board: {issue_growth_days: ${days}}}\n`;

const answers: Spec[] = [
  { name: "a plan repository", plans: { "r.md": repo("acme/widgets") }, python: FLOW },
  { name: "several repositories, full", plans: two, args: ["--full"], python: FLOW },
  { name: "json", plans: two, args: ["--json"], python: FLOW },
  { name: "json exceptions", plans: two, args: ["--json", "--exceptions"], python: FLOW },
  {
    name: "stale plan and a qualified ref",
    plans: { "r.md": repo("acme/widgets", [row("r1", "running", "acme/widgets#7")]) },
    now: "2026-04-01T00:00:00+00:00",
    python: FLOW,
  },
  { name: "without assets", assets: null, plans: two, python: FLOW },
  { name: "default growth days", assets: growth("3"), plans: two, python: FLOW },
  { name: "a repository that is not one", plans: { "r.md": repo("nothing") } },
];

const defers: Spec[] = [
  {
    name: "a longer growth window",
    assets: growth("30"),
    plans: two,
    defers: "board.issue_growth_days needs Python",
  },
  ...["Repo: acme/widgets\u00a0\n", "Repo:\u3000\n  - acme/widgets\n"].map((header) => ({
    name: `a wide space in ${JSON.stringify(header)}`,
    // The harness writes latin1, so the header goes in as its UTF-8 bytes.
    plans: { "r.md": plan([row("r1", "pending", "#7")], Buffer.from(header).toString("latin1")) },
    defers: "non-ASCII space in a plan header",
  })),
];

const owner: OwnerSpec[] = [
  ...[[], ["--json"]].map((flags): OwnerSpec => ({
    name: `owner view ranks its open refs ${flags.join(" ")}`,
    args: ["--mine", "owner-1", ...flags],
    plans: {
      "r.md": repo(
        "acme/widgets",
        [row("r1", "running", "acme/widgets#12")],
        "Owner thread: owner-1",
      ),
      "s.md": repo("acme/widgets", [row("s1", "pending", "#13")], "Owner thread: owner-2"),
    },
    stdoutIncludes: "backlog: #12",
  })),
  {
    name: "owner view ranks an unqualified ref of a plan repository",
    args: ["--mine", "owner-1"],
    plans: { "r.md": repo("acme/widgets", undefined, "Owner thread: owner-1") },
    stdoutIncludes: "backlog: ",
  },
  {
    name: "owner view of a plan repository without an open ref",
    args: ["--mine", "owner-1"],
    plans: {
      "r.md": repo("acme/widgets", [row("r1", "done", "#7")], "Owner thread: owner-1"),
    },
    stdoutIncludes: FLOW,
  },
  {
    name: "owner view with priority disabled",
    args: ["--mine", "owner-1"],
    assets: "preferences: {priority: {enabled: false}}\n",
    plans: { "r.md": repo("acme/widgets", undefined, "Owner thread: owner-1") },
    stdoutIncludes: FLOW,
  },
];

void test("board shows the issue flow of plan repositories as Python does", async (t) => {
  for (const spec of answers) await t.test(spec.name, () => check(spec));
});

void test("board defers what the issue flow or its repository changes", async (t) => {
  for (const spec of defers) await t.test(spec.name, () => check(spec));
});

void test("board --mine shows the issue flow as Python does", async (t) => {
  for (const spec of owner) await t.test(spec.name, () => runPair(spec));
});
