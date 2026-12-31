import {
  c,
  filing,
  later,
  live,
  rows,
  start,
  tracked,
  via,
  BOUND,
  NOW,
  TARGET,
  TRACKER,
  T0,
  timed,
  retro,
  register,
  seedRetroLock,
  type Case,
} from "./harness.process.test.ts";

const cases: Case[] = [
  // the retro window and the claim
  c(
    "claim of another retro",
    retro(
      "--repo",
      "demo-app",
      "--claim",
      "c9",
      "--upstream",
      TRACKER,
      "--target-repo",
      TARGET,
      ...NOW,
    ),
    tracked(BOUND, live),
  ),
  c("older than six hours", via("--now", "2026-12-21T17:00:00+00:00"), tracked(BOUND, live)),
  c("just inside six hours", via("--now", "2026-12-21T15:59:59+00:00"), tracked(BOUND, live)),
  c("exactly six hours", via("--now", "2026-12-21T16:00:00+00:00"), tracked(BOUND, live)),
  c("started in the future", via("--now", "2026-12-20T00:00:00+00:00"), tracked(BOUND, live)),
  c("now with an offset", via("--now", "2026-12-21T12:00:00+01:00"), tracked(BOUND, live)),
  c("now with a Z", via("--now", "2026-12-21T11:00:00Z"), tracked(BOUND, live)),
  c(
    "stamp with an offset",
    timed(),
    tracked(rows(start({ ts: "2026-12-21T15:30:00+05:30" }), filing()), live),
  ),
  c(
    "stamp with a Z",
    timed(),
    tracked(rows(start({ ts: "2026-12-21T10:00:00Z" }), filing()), live),
  ),
  c(
    "stamp without an offset",
    timed(),
    tracked(rows(start({ ts: "2026-12-21T10:00:00" }), filing()), live),
  ),
  c("stamp missing", timed(), tracked(rows(start({ ts: undefined }), filing()), live)),
  c("stamp null", timed(), tracked(rows(start({ ts: null }), filing()), live)),
  c("stamp true", timed(), tracked(rows(start({ ts: true }), filing()), live)),
  c("stamp a list", timed(), tracked(rows(start({ ts: [T0] }), filing()), live)),
  c("stamp an object", timed(), tracked(rows(start({ ts: { a: 1 } }), filing()), live)),
  c("stamp a word", timed(), tracked(rows(start({ ts: "later" }), filing()), live)),
  c("stamp with a leading space", timed(), tracked(rows(start({ ts: " " + T0 }), filing()), live)),
  c(
    "retro closed",
    timed(),
    tracked(
      rows(start(), filing(), { event: "retro", repo: "demo-app", claim: "c1", phase: "end" }),
      live,
    ),
  ),
  c(
    "close of another claim",
    timed(),
    tracked(
      rows(start(), filing(), { event: "retro", repo: "demo-app", claim: "c2", phase: "end" }),
      live,
    ),
  ),
  c(
    "close of another repo",
    timed(),
    tracked(
      rows(start(), filing(), { event: "retro", repo: "other", claim: "c1", phase: "end" }),
      live,
    ),
  ),
  c(
    "close without a claim",
    timed(),
    tracked(rows(start(), filing(), { event: "retro", repo: "demo-app", phase: "end" }), live),
  ),
  c(
    "close with a null claim",
    timed(),
    tracked(
      rows(start({ claim: null }), filing(), {
        event: "retro",
        repo: "demo-app",
        phase: "end",
        claim: null,
      }),
      live,
    ),
  ),
  c(
    "close with a phase of another kind",
    timed(),
    tracked(
      rows(start(), filing(), { event: "retro", repo: "demo-app", claim: "c1", phase: 4 }),
      live,
    ),
  ),
  c(
    "close with deferred rows",
    timed(),
    tracked(
      rows(start(), filing(), {
        event: "retro",
        repo: "demo-app",
        claim: "c1",
        phase: "end",
        deferred: [1, "a", null, true],
      }),
      live,
    ),
  ),
  c(
    "close with a deferred string",
    timed(),
    tracked(
      rows(start(), filing(), {
        event: "retro",
        repo: "demo-app",
        claim: "c1",
        phase: "end",
        deferred: "abc",
      }),
      live,
    ),
  ),
  c(
    "close with a deferred object",
    timed(),
    tracked(
      rows(start(), filing(), {
        event: "retro",
        repo: "demo-app",
        claim: "c1",
        phase: "end",
        deferred: { a: 1 },
      }),
      live,
    ),
  ),
  c(
    "close with a deferred number",
    timed(),
    tracked(
      rows(start(), filing(), {
        event: "retro",
        repo: "demo-app",
        claim: "c1",
        phase: "end",
        deferred: 5,
      }),
      { ...live, ...later },
    ),
  ),
  c(
    "close with a nested deferred list",
    timed(),
    tracked(
      rows(start(), filing(), {
        event: "retro",
        repo: "demo-app",
        claim: "c1",
        phase: "end",
        deferred: [[1]],
      }),
      { ...live, ...later },
    ),
  ),
  c(
    "close with a numeric claim",
    timed(),
    tracked(
      rows(start({ claim: 5 }), filing(), {
        event: "retro",
        repo: "demo-app",
        claim: 5,
        phase: "end",
      }),
      live,
    ),
  ),
  c("numeric claim stays open", timed(), tracked(rows(start({ claim: 5 }), filing()), live)),
  c(
    "close then start again",
    timed(),
    tracked(
      rows(
        start(),
        { event: "retro", repo: "demo-app", claim: "c1", phase: "end" },
        start({ ts: "2026-12-21T10:30:00+00:00" }),
        filing(),
      ),
      live,
    ),
  ),
  c(
    "second start replaces the first",
    timed(),
    tracked(rows(start({ claim: "c0" }), start(), filing()), live),
  ),
  c("other repo's retro", timed(), tracked(rows(start({ repo: "other" }), filing()), live)),
  c(
    "retro without a phase",
    timed(),
    tracked(rows({ event: "retro", repo: "demo-app", claim: "c1", ts: T0 }, filing()), live),
  ),
];

await register(cases.map((spec) => ({ ...spec, prepare: seedRetroLock })));
