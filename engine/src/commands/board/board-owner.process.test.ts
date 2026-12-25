import test from "node:test";

import {
  CURRENT_VERSION,
  fp,
  nudges,
  OWNED,
  plan,
  row,
  runPair,
  versions,
  WIDE_HEAD,
  wideRow,
  type Spec,
} from "./owner-harness.process.test.ts";

const reportedHome = (ts: string, question = "pick a name") => ({
  "plans/.skill-versions.json": versions({ "owner-1": CURRENT_VERSION }),
  "plans/.board-nudges.json": nudges({
    "owner-1": { '["alpha", "a2"]': { fingerprint: fp([question, "pending"]), ts } },
  }),
});

const MANY_DUE = {
  "many.md": plan(
    Array.from({ length: 12 }, (_, i) =>
      row(`q${String(i).padStart(2, "0")}`, "pending", `#${i + 1}`, `yes: ask ${i}`),
    ),
    "Owner thread: owner-1",
  ),
};

const generated: Spec[] = [
  { name: "mine without plans folder", args: ["--mine", "owner-1"] },
  {
    name: "mine with empty plans folder",
    args: ["--mine", "owner-1"],
    plans: { "note.log.md": "log\n" },
  },
  {
    name: "mine first call records baseline and owner delivery",
    args: ["--mine", "owner-1"],
    plans: OWNED,
    env: { AO_BUILD_ENGINE_VERSION: CURRENT_VERSION, AO_BUILD_SOURCE_TREE: "c".repeat(64) },
  },
  {
    name: "mine second call reports already delivered",
    args: ["--mine", "owner-1"],
    plans: OWNED,
    home: reportedHome("2026-03-04T04:00:00+00:00"),
    stdoutIncludes: "yes, already reported",
  },
  {
    name: "mine --full shows decision for already reported",
    args: ["--mine", "owner-1", "--full"],
    plans: OWNED,
    home: reportedHome("2026-03-04T04:00:00+00:00"),
    stdoutIncludes: "yes, already reported: pick a name",
  },
  {
    name: "mine boundary 23h59m59s stays reported",
    args: ["--mine", "owner-1"],
    plans: OWNED,
    home: reportedHome("2026-03-03T05:06:08+00:00"),
    stdoutIncludes: "unchanged owner decision(s) already reported",
  },
  {
    name: "mine boundary 24h00m00s is due again",
    args: ["--mine", "owner-1"],
    plans: OWNED,
    home: reportedHome("2026-03-03T05:06:07+00:00"),
    stdoutIncludes: "bring the 1 owner decision(s)",
  },
  {
    name: "mine future delivery timestamp is due again",
    args: ["--mine", "owner-1"],
    plans: OWNED,
    home: reportedHome("2026-03-04T06:00:00+00:00"),
    stdoutIncludes: "bring the 1 owner decision(s)",
  },
  {
    name: "mine custom reminder hours preference",
    args: ["--mine", "owner-1"],
    assets: "preferences: {board: {owner_question_reminder_hours: 6}}\n",
    plans: OWNED,
    home: reportedHome("2026-03-03T23:06:07+00:00"),
    stdoutIncludes: "bring the 1 owner decision(s)",
  },
  {
    name: "mine changed question fingerprint re-delivers",
    args: ["--mine", "owner-1"],
    plans: OWNED,
    home: reportedHome("2026-03-04T04:00:00+00:00", "old question"),
    stdoutIncludes: "bring the 1 owner decision(s)",
  },
  {
    name: "mine with asked_at and decisions columns",
    args: ["--mine", "owner-1"],
    plans: {
      "w.md": plan(
        [
          wideRow("w1", "pending", "#1", "yes: pick", "[]", "2026-03-01T00:00:00Z"),
          wideRow("w2", "owner decision", "#2", "no"),
        ],
        "Owner thread: owner-1",
        WIDE_HEAD,
      ),
    },
  },
  {
    name: "mine paused row preserves previous entry",
    args: ["--mine", "owner-1"],
    plans: {
      "p.md": plan(
        [row("p1", "pending", "#1", "yes: go")],
        'Owner thread: owner-1\n<!-- orch:paused {"item p1": "hold"} -->',
      ),
    },
    home: {
      "plans/.skill-versions.json": versions({ "owner-1": CURRENT_VERSION }),
      "plans/.board-nudges.json": nudges(
        {
          "owner-1": {
            '["p", "p1"]': { fingerprint: fp(["go", "pending"]), ts: "2026-03-04T01:00:00+00:00" },
          },
          "owner-2": {
            '["other", "x1"]': { fingerprint: "1".repeat(64), ts: "2026-03-04T01:00:00+00:00" },
          },
        },
        { keep: "2026-03-01" },
      ),
    },
  },
  {
    name: "mine removes owner entry when no pending questions remain",
    args: ["--mine", "owner-1"],
    plans: { "done.md": plan([row("d1", "done", "#1")], "Owner thread: owner-1") },
    home: {
      "plans/.skill-versions.json": versions({ "owner-1": CURRENT_VERSION }),
      "plans/.board-nudges.json": nudges(
        {
          "owner-1": {
            '["done", "d1"]': { fingerprint: "2".repeat(64), ts: "2026-03-04T01:00:00+00:00" },
          },
        },
        { keep: "2026-03-01" },
      ),
    },
  },
  {
    name: "mine filters out other owner stale and repo plans",
    args: ["--mine", "owner-1"],
    now: "2026-04-01T00:00:00+00:00",
    plans: {
      "other.md": plan([row("o1", "running", "#9")], "Owner thread: owner-2\nRepo: acme/widgets"),
    },
  },
  {
    name: "mine cross-plan reusable decision from another owner",
    args: ["--mine", "owner-1"],
    assets: "preferences: {priority: {enabled: false}}\n",
    plans: {
      "a.md": plan(
        [wideRow("a1", "pending", "acme/widgets#5", "yes: ship?", "", "2026-03-01T00:00:00+00:00")],
        "Owner thread: owner-1",
        WIDE_HEAD,
      ),
      "b.md": plan(
        [
          wideRow(
            "a1",
            "done",
            "acme/widgets#5",
            "no",
            JSON.stringify([
              {
                at: "2026-03-02T00:00:00+00:00",
                text: "yes",
                question: "ship?",
                source: "owner-2",
              },
            ]),
          ),
        ],
        "Owner thread: owner-2",
        WIDE_HEAD,
      ),
    },
    stdoutIncludes: "--source owner-1 --reuse",
  },
  {
    name: "mine qualified ref with priority enabled defers before write",
    args: ["--mine", "owner-1"],
    plans: { "q.md": plan([row("q1", "running", "acme/widgets#12")], "Owner thread: owner-1") },
    defers: "backlog ranking needs Python",
  },
  {
    name: "mine done-state row needing owner with qualified ref defers",
    args: ["--mine", "owner-1"],
    plans: {
      "q.md": plan(
        [row("q1", "done", "acme/widgets#12", "yes: confirm?")],
        "Owner thread: owner-1",
      ),
    },
    defers: "backlog ranking needs Python",
  },
  {
    name: "mine qualified ref with priority disabled answers",
    args: ["--mine", "owner-1"],
    assets: "preferences: {priority: {enabled: false}}\n",
    plans: { "q.md": plan([row("q1", "running", "acme/widgets#12")], "Owner thread: owner-1") },
  },
  {
    name: "mine done row with qualified ref answers",
    args: ["--mine", "owner-1"],
    plans: { "q.md": plan([row("q1", "done", "acme/widgets#12")], "Owner thread: owner-1") },
  },
  {
    name: "mine PR URL row answers",
    args: ["--mine", "owner-1"],
    plans: {
      "q.md": plan(
        [row("q1", "running", "https://github.com/acme/widgets/pull/12")],
        "Owner thread: owner-1",
      ),
    },
  },
  {
    name: "mine --ack-version matches installed version",
    args: ["--mine", "owner-1", "--ack-version", CURRENT_VERSION],
    plans: OWNED,
    home: {
      "plans/.skill-versions.json": versions({ "owner-1": "0.144.0" }),
      "plans/.board-nudges.json": nudges({
        "owner-1": {
          '["alpha", "a2"]': {
            fingerprint: fp(["pick a name", "pending"]),
            ts: "2026-03-04T04:00:00+00:00",
          },
        },
      }),
    },
    stdoutIncludes: "version acknowledged, 1 unchanged owner decision(s) already reported",
  },
  {
    name: "mine --ack-version wrong version refuses without write",
    args: ["--mine", "owner-1", "--ack-version", "0.0.1"],
    plans: OWNED,
    expectExit: 1,
    mustNotWrite: true,
    stdoutIncludes: "cannot acknowledge '0.0.1'",
  },
  {
    name: "mine --ack-version empty string acts as no ack",
    args: ["--mine", "owner-1", "--ack-version="],
    plans: OWNED,
  },
  {
    name: "mine compact cap delivers only first 10 due questions",
    args: ["--mine", "owner-1"],
    plans: MANY_DUE,
    home: { "plans/.skill-versions.json": versions({ "owner-1": CURRENT_VERSION }) },
  },
  {
    name: "mine --full delivers all 12 due questions",
    args: ["--mine", "owner-1", "--full"],
    plans: MANY_DUE,
    home: { "plans/.skill-versions.json": versions({ "owner-1": CURRENT_VERSION }) },
  },
  {
    name: "mine with T3CODE_THREAD_ID set matches unset",
    args: ["--mine", "owner-1"],
    plans: OWNED,
    env: { T3CODE_THREAD_ID: "t-env-1" },
  },
  {
    name: "mine sorts due owner question ahead of already reported",
    args: ["--mine", "owner-1"],
    plans: {
      "s.md": plan(
        [row("s1", "pending", "#1", "yes: first"), row("s2", "pending", "#2", "yes: second")],
        "Owner thread: owner-1",
      ),
    },
    home: {
      "plans/.skill-versions.json": versions({ "owner-1": CURRENT_VERSION }),
      "plans/.board-nudges.json": nudges({
        "owner-1": {
          '["s", "s1"]': { fingerprint: fp(["first", "pending"]), ts: "2026-03-04T04:00:00+00:00" },
        },
      }),
    },
    stdoutIncludes: "s: Item s2",
  },
  {
    name: "mine non-ASCII plan slug and question",
    args: ["--mine", "owner-1"],
    plans: {
      "poda.md": plan([row("i1", "pending", "#7", "yes: ¿podar hoy?")], "Owner thread: owner-1"),
    },
  },
];

void test("board owner generated parity cases", async (t) => {
  for (const spec of generated) await t.test(spec.name, () => runPair(spec));
});
