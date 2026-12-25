import test from "node:test";

import {
  CURRENT_VERSION,
  fp,
  nudges,
  plan,
  row,
  runPair,
  versions,
  type Spec,
} from "./owner-harness.process.test.ts";

// Regression tests for #2027 r1 findings F1 (child health), F2 (question fingerprint missing
// columns), F7 (owner_question_reminder_hours int/bounds), and F8 (repo policy Priority field).

const DECISIONS_HEAD =
  "| ID | Item | State | PR / issue | Needs owner | Updated | Decisions |\n|---|---|---|---|---|---|---|\n";
const ASKED_HEAD =
  "| ID | Item | State | PR / issue | Needs owner | Updated | Asked at |\n|---|---|---|---|---|---|---|\n";
const THREADS_HEAD =
  "| ID | Item | State | PR / issue | Needs owner | Threads | Updated |\n|---|---|---|---|---|---|---|\n";

const cases: Spec[] = [
  {
    name: "F1: child plan with Reports to header defers",
    args: ["--mine", "owner-1"],
    plans: {
      "parent.md": plan([row("p1", "pending", "#1")], "Owner thread: owner-1"),
      "kid.md": plan([row("k1", "pending", "#2")], "Owner thread: owner-2\nReports to: owner-1"),
    },
    defers: "child health needs Python",
  },
  {
    name: "F1: child plan delegated in unfinished row Threads column defers",
    args: ["--mine", "owner-1"],
    plans: {
      "parent.md": plan(
        ["| p1 | Item p1 | running | #1 | no | owner-2 | |"],
        "Owner thread: owner-1",
        THREADS_HEAD,
      ),
      "kid.md": plan([row("k1", "pending", "#2")], "Owner thread: owner-2"),
    },
    defers: "child health needs Python",
  },
  {
    name: "F1: plan of another owner listed only on done row does not defer",
    args: ["--mine", "owner-1"],
    plans: {
      "parent.md": plan(
        ["| p1 | Item p1 | done | #1 | no | owner-2 | |"],
        "Owner thread: owner-1",
        THREADS_HEAD,
      ),
      "other.md": plan([row("k1", "pending", "#2")], "Owner thread: owner-2"),
    },
  },
  {
    name: "F2: Decisions column without Asked at fingerprints asked_at as null",
    args: ["--mine", "owner-1"],
    plans: {
      "d.md": plan(
        ["| d1 | Item d1 | pending | #1 | yes: pick | | [] |"],
        "Owner thread: owner-1",
        DECISIONS_HEAD,
      ),
    },
  },
  {
    name: "F2: Asked at column without Decisions fingerprints decisions as null",
    args: ["--mine", "owner-1"],
    plans: {
      "a.md": plan(
        ["| a1 | Item a1 | pending | #1 | yes: pick | | 2026-03-01T00:00:00Z |"],
        "Owner thread: owner-1",
        ASKED_HEAD,
      ),
    },
  },
  {
    name: "F7: float reminder_hours 48.0 defers to Python (uses 24h)",
    args: ["--mine", "owner-1"],
    assets: "preferences: {board: {owner_question_reminder_hours: 48.0}}\n",
    plans: {
      "alpha.md": plan([row("a2", "pending", "#13", "yes: pick a name")], "Owner thread: owner-1"),
    },
    home: {
      "plans/.skill-versions.json": versions({ "owner-1": CURRENT_VERSION }),
      "plans/.board-nudges.json": nudges({
        "owner-1": {
          '["alpha", "a2"]': {
            fingerprint: fp(["pick a name", "pending"]),
            ts: "2026-03-03T00:06:07+00:00",
          },
        },
      }),
    },
    defers: "owner_question_reminder_hours needs Python",
  },
  {
    name: "F7: out-of-range reminder_hours 3000000000 falls back to 24h",
    args: ["--mine", "owner-1"],
    assets: "preferences: {board: {owner_question_reminder_hours: 3000000000}}\n",
    plans: {
      "alpha.md": plan([row("a2", "pending", "#13", "yes: pick a name")], "Owner thread: owner-1"),
    },
    home: {
      "plans/.skill-versions.json": versions({ "owner-1": CURRENT_VERSION }),
      "plans/.board-nudges.json": nudges({
        "owner-1": {
          '["alpha", "a2"]': {
            fingerprint: fp(["pick a name", "pending"]),
            ts: "2026-03-03T00:06:07+00:00",
          },
        },
      }),
    },
    stdoutIncludes: "bring the 1 owner decision(s)",
  },
  {
    name: "F8: repo policy Priority field defers",
    args: ["--mine", "owner-1"],
    assets: "preferences: {priority: {enabled: false}}\n",
    plans: {
      "q.md": plan([row("q1", "running", "o/r#12")], "Owner thread: owner-1"),
    },
    home: {
      "../work/.agents/orchestration.md": "# Policy\n\n- Priority: {enabled: true}\n",
    },
    defers: "repository policy overrides Priority options",
  },
  {
    name: "B1: closed plan of mine delegating to owner-2 with open kid plan defers",
    args: ["--mine", "owner-1"],
    plans: {
      "closed-parent.md": plan(
        ["| p1 | Item p1 | running | #1 | no | owner-2 | |"],
        "<!-- orch:closed 2026-03-01 -->\nOwner thread: owner-1",
        THREADS_HEAD,
      ),
      "kid.md": plan([row("k1", "pending", "#2")], "Owner thread: owner-2"),
    },
    defers: "child health needs Python",
  },
  {
    name: "B2: plain board without --mine in repo with Priority policy is handled",
    args: [],
    assets: "preferences: {priority: {enabled: false}}\n",
    plans: {
      "q.md": plan([row("q1", "running", "o/r#12")], "Owner thread: owner-1"),
    },
    home: {
      "../work/.agents/orchestration.md": "# Policy\n\n- Priority: {enabled: true}\n",
    },
  },
];

void test("board-1c guard and fingerprint counterexamples", async (t) => {
  for (const spec of cases) await t.test(spec.name, () => runPair(spec));
});
