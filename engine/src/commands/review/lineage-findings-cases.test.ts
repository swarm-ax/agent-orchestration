// The rounds of the CRA #1329 P1-1 cases, shaped as the ledger records them: each case is a PR's
// rounds with the clean one that would certify last, and the earlier runs whose findings stay open.
// lineage-findings.test.ts checks the port on them, lineage-findings.process.test.ts Python.
import type { Independence, ReviewOptions, Row } from "./entry.ts";

const sha = (char: string) => char.repeat(40);
export const [BASE, H1, H2, REBASED, H3] = ["a", "b", "c", "d", "e"].map(sha) as [
  string,
  string,
  string,
  string,
  string,
];
export const OPTIONS: ReviewOptions = {
  max_rounds: 3,
  stop_on_regression: false,
  after_cap_blocking: [],
  block_followups_before_cap: false,
};
/** A commit on top of H1 that only touches `docs/`, and options that read it as a text-only delta. */
export const DOCS = sha("f");
const followups = { ...OPTIONS, block_followups_before_cap: true };
const textOnly = { ...followups, text_only_paths: ["docs/"] };

/** A committed review round as the ledger records it. */
export function round(
  run: string,
  result: string,
  range: readonly [string, string],
  extra: Row = {},
): Row {
  const [base, head] = range;
  const row: Row = {
    event: "review-round",
    repo: "owner/repo",
    ref: "7",
    run_id: run,
    role: "reviewer",
  };
  return { ...row, result, base, head, dirty: false, ...extra };
}

const classes = (counts: Row): Row => ({ finding_classes: counts });
/** How Python's land-check names a round without a run ID. */
export const UNRECORDED = "unrecorded";
/** The round without its run ID. */
const unrecorded = (row: Row): Row =>
  Object.fromEntries(Object.entries(row).filter(([key]) => key !== "run_id"));
const clean = round("r2", "clean", [BASE, H1]);
/** The run IDs of `rows`, as Python's land-check names them. */
export const runsOf = (rows: readonly Row[]): unknown[] =>
  rows.map((row) => row.run_id ?? UNRECORDED);
const r1 = round("r1", "findings", [BASE, H1], classes({ security: 1 }));

export interface FindingsCase {
  readonly name: string;
  /** The PR's rounds in ledger order; the last is the clean round that would certify. */
  readonly rows: readonly Row[];
  /** The earlier runs that keep the round from certifying. */
  readonly open: readonly string[];
  /** Python's open runs where they differ from the port's, which certifies less, never more. */
  readonly python?: readonly string[];
  /** The review options, OPTIONS when absent. */
  readonly options?: ReviewOptions;
  /** The implementer, orchestrator or disqualified runs, which resolve nothing. */
  readonly authors?: readonly string[];
}

/**
 * The independence the cases are judged under: `authors` resolve nothing, and a same-family review
 * verifies no unexecuted item, as `check_landing`'s qualifier rules with `lambda family: False`.
 */
export const independence = (authors: readonly string[] = []): Independence => ({
  authors: new Set(authors),
  verifies: (row) => row.relation !== "same-family",
});

export const CASES: readonly FindingsCase[] = [
  {
    name: "r1's security finding stays open under a clean delta without --resolves",
    rows: [r1, round("r2", "clean", [BASE, H2], { delta_from: H1 })],
    open: ["r1"],
  },
  {
    name: "r1's security finding stays open under a clean review of the same head",
    rows: [r1, round("r2", "clean", [BASE, H1])],
    open: ["r1"],
  },
  {
    name: "a full clean review that resolves r1 closes it",
    rows: [r1, round("r2", "clean", [BASE, H2], { resolves: ["r1"] })],
    open: [],
  },
  {
    name: "a delta that resolves a blocking finding leaves it open, since Python checks it in git",
    rows: [r1, round("r2", "clean", [BASE, H2], { delta_from: H1, resolves: ["r1"] })],
    open: ["r1"],
    python: [],
  },
  {
    name: "an implementer run resolves nothing",
    rows: [
      r1,
      round("r2", "clean", [BASE, H2], { resolves: ["r1"] }),
      round("r3", "clean", [BASE, H2]),
    ],
    open: ["r1"],
    authors: ["r2"],
  },
  {
    name: "follow-up findings block nothing",
    rows: [
      round("r1", "findings", [BASE, H1], classes({ "follow-up": 2 })),
      round("r2", "clean", [BASE, H2], { delta_from: H1 }),
    ],
    open: [],
  },
  {
    name: "accepted-risk findings block nothing",
    rows: [
      round("r1", "findings", [BASE, H1], classes({ "accepted-risk": 1 })),
      round("r2", "clean", [BASE, H2], { delta_from: H1 }),
    ],
    open: [],
  },
  {
    name: "follow-up findings block under block_followups_before_cap",
    rows: [
      round("r1", "findings", [BASE, H1], classes({ "follow-up": 2 })),
      round("r2", "clean", [BASE, H2], { delta_from: H1 }),
    ],
    open: ["r1"],
    options: { ...OPTIONS, block_followups_before_cap: true },
  },
  {
    name: "a clean round's follow-ups on the round's range block under block_followups_before_cap",
    rows: [
      round("r1", "clean", [BASE, H1], classes({ "follow-up": 1 })),
      round("r2", "clean", [BASE, H1]),
    ],
    open: ["r1"],
    options: { ...OPTIONS, block_followups_before_cap: true },
  },
  {
    name: "a clean round's follow-ups on a text-only earlier range block under block_followups_before_cap",
    rows: [
      round("r1", "clean", [BASE, H1], classes({ "follow-up": 1 })),
      round("r2", "clean", [BASE, DOCS]),
    ],
    open: ["r1"],
    options: textOnly,
  },
  {
    name: "a clean round's follow-ups on another range hold, though only git shows that range apart",
    rows: [
      round("r1", "clean", [BASE, H1], classes({ "follow-up": 1 })),
      round("r2", "clean", [BASE, H2]),
    ],
    open: ["r1"],
    python: [],
    options: followups,
  },
  {
    name: "a finding without a range is no landing evidence",
    rows: [
      round("r1", "findings", [BASE, H1], { ...classes({ security: 1 }), base: null, head: null }),
      round("r2", "clean", [BASE, H1]),
    ],
    open: [],
  },
  {
    name: "a review of the round's range that resolves a finding there closes it",
    rows: [
      round("r1", "findings", [BASE, H1], classes({ security: 1 })),
      round("r2", "clean", [BASE, H1], { resolves: ["r1"] }),
    ],
    open: [],
  },
  {
    name: "a finding without a run ID on the round's range stays open",
    rows: [unrecorded(round("r1", "findings", [BASE, H1], classes({ security: 1 }))), clean],
    open: [UNRECORDED],
  },
  {
    name: "a dirty review of the round's range is no landing evidence",
    rows: [
      round("r1", "findings", [BASE, H1], { ...classes({ security: 1 }), dirty: true }),
      round("r2", "clean", [BASE, H1]),
    ],
    open: [],
  },
  {
    name: "a review of the round's base on another head resolves a finding there",
    rows: [
      round("r1", "findings", [BASE, H1], classes({ security: 1 })),
      round("r2", "clean", [REBASED, H3], { resolves: ["r1"] }),
      round("r3", "clean", [BASE, H2]),
    ],
    open: [],
  },
  {
    name: "a review of the round's head on another base resolves a finding there",
    rows: [
      round("r1", "findings", [REBASED, H2], classes({ security: 1 })),
      round("r2", "clean", [BASE, H3], { resolves: ["r1"] }),
      round("r3", "clean", [BASE, H2]),
    ],
    open: [],
  },
  {
    name: "a review of another range resolves no finding on the round's range",
    rows: [
      round("r1", "findings", [BASE, H2], classes({ security: 1 })),
      round("r2", "clean", [REBASED, H3], { resolves: ["r1"] }),
      round("r3", "clean", [BASE, H2]),
    ],
    open: ["r1"],
  },
  {
    name: "an `other` finding blocks",
    rows: [
      round("r1", "findings", [BASE, H1], classes({ other: 1 })),
      round("r2", "clean", [BASE, H2], { delta_from: H1 }),
    ],
    open: ["r1"],
  },
  {
    name: "a non-blocking review of the rebased range resolves r1",
    rows: [
      r1,
      round("r2", "findings", [REBASED, H2], { ...classes({ "follow-up": 1 }), resolves: ["r1"] }),
      round("r3", "clean", [REBASED, H3], { delta_from: H2 }),
    ],
    open: [],
  },
  {
    name: "a review with a security finding of its own resolves nothing",
    rows: [
      r1,
      round("r2", "findings", [REBASED, H2], { ...classes({ security: 1 }), resolves: ["r1"] }),
      round("r3", "clean", [REBASED, H3], { resolves: ["r2"] }),
    ],
    open: ["r1"],
  },
  {
    name: "a non-blocking review cannot resolve a regression, which needs a clean one",
    rows: [
      round("r1", "regression", [BASE, H1], classes({ "regression-vs-base": 1 })),
      round("r2", "findings", [BASE, H2], { ...classes({ "follow-up": 1 }), resolves: ["r1"] }),
      round("r3", "clean", [BASE, H3], { delta_from: H2 }),
    ],
    open: ["r1"],
  },
  {
    name: "a review of a dirty tree resolves nothing",
    rows: [
      r1,
      round("r2", "clean", [BASE, H2], { dirty: true, resolves: ["r1"] }),
      round("r3", "clean", [BASE, H2]),
    ],
    open: ["r1"],
  },
  {
    name: "--resolves naming no earlier run resolves nothing",
    rows: [r1, round("r2", "clean", [BASE, H2], { resolves: ["r7"] })],
    open: ["r1"],
  },
  {
    name: "a range-diff without --delta-from resolves nothing",
    rows: [
      r1,
      round("r2", "clean", [REBASED, H2], {
        scope: "range-diff",
        old_base: BASE,
        old_head: H1,
        resolves: ["r1"],
      }),
      round("r3", "clean", [REBASED, H3]),
    ],
    open: ["r1"],
  },
  {
    name: "a dirty review is no landing evidence, so its finding is not open",
    rows: [
      round("r1", "findings", [BASE, H1], { ...classes({ security: 1 }), dirty: true }),
      round("r2", "clean", [BASE, H2]),
    ],
    open: [],
  },
  {
    name: "an earlier round's unexecuted items stay open until a review resolves them",
    rows: [
      round("r1", "clean", [BASE, H1], { unexecuted: ["tests"] }),
      round("r2", "clean", [BASE, H2], { delta_from: H1 }),
    ],
    open: ["r1"],
  },
  {
    name: "a review of the same range that resolves an earlier round's unexecuted items closes them",
    rows: [
      round("r1", "clean", [BASE, H1], { unexecuted: ["tests"] }),
      round("r2", "clean", [BASE, H1], { resolves: ["r1"] }),
    ],
    open: [],
  },
  {
    name: "a same-family review cannot verify an earlier round's unexecuted items",
    rows: [
      round("r1", "clean", [BASE, H1], { unexecuted: ["tests"] }),
      round("r2", "clean", [BASE, H1], { resolves: ["r1"], relation: "same-family" }),
    ],
    open: ["r1"],
  },
  {
    name: "a review of another range that resolves unexecuted items leaves them pending",
    rows: [
      round("r1", "clean", [BASE, H1], { unexecuted: ["tests"] }),
      round("r2", "clean", [BASE, H2], { resolves: ["r1"] }),
    ],
    open: ["r1"],
  },
  {
    name: "a clean full review of the same range verifies unexecuted items without --resolves",
    rows: [
      round("r1", "clean", [BASE, H1], { unexecuted: ["tests"] }),
      round("r2", "clean", [BASE, H1]),
    ],
    open: [],
  },
  {
    name: "an implementer's clean review of the same range verifies no unexecuted item",
    rows: [
      round("r1", "clean", [BASE, H1], { unexecuted: ["tests"] }),
      round("r2", "clean", [BASE, H1]),
    ],
    open: ["r1"],
    authors: ["r2"],
  },
  {
    name: "a clean review of the same head on another base verifies no unexecuted item",
    rows: [
      round("r1", "clean", [BASE, H1], { unexecuted: ["tests"] }),
      round("r2", "clean", [REBASED, H1], { resolves: ["r1"] }),
    ],
    open: ["r1"],
  },
  {
    name: "a review of a dirty tree verifies no unexecuted item",
    rows: [
      round("r1", "clean", [BASE, H1], { unexecuted: ["tests"] }),
      round("r2", "clean", [BASE, H1], { resolves: ["r1"], dirty: true }),
      round("r3", "clean", [BASE, H2]),
    ],
    open: ["r1"],
  },
  {
    name: "a findings review of the same range verifies no unexecuted item without --resolves",
    rows: [
      round("r1", "clean", [BASE, H1], { unexecuted: ["tests"] }),
      round("r2", "findings", [BASE, H1], classes({ "follow-up": 1 })),
      round("r3", "clean", [BASE, H2]),
    ],
    open: ["r1"],
  },
];

/** Earlier findings rounds whose shape Python's strict ledger read refuses to judge. */
export const MALFORMED: readonly Row[] = [[], null].map((unexecuted) =>
  round("r1", "findings", [BASE, H1], { ...classes({ security: 1 }), unexecuted }),
);

/** An earlier round with unexecuted items but no run ID, which `pending_verification` refuses. */
export const KEYLESS: Row = unrecorded(round("r1", "clean", [BASE, H1], { unexecuted: ["tests"] }));

/** Every spelling of `unexecuted` a row may carry: Python's land-check reads only that the key is there. */
export const UNEXECUTED: readonly unknown[] = [["tests"], true, 1, "x", [], {}, null, false, 0, ""];
