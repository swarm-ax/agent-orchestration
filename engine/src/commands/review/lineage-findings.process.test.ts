// The open findings `certifyRound` refuses on (CRA #1329 P1-1) against Python. Each case's rounds go
// into a real ledger with a `complete` row for each implementer run, and `_review_author_runs` reads
// those runs back. Python's open runs are `_review_resolution_rows` with them, then the
// `_unresolved_reviews` that are a `_resolution_target` and `blocks_landing`, the reviews
// `_matching_review_ranges` matches to the last round's range (exactly or by `_text_only_delta`)
// that `_review_decisions` blocks after `_after_final_review` and `_unresolved_reviews`, and the
// rounds `pending_verification` leaves pending under a qualifier that refuses same-family evidence,
// as `check_landing`'s does. The rows run on a real checkout, so a
// delta's resolution of a blocking finding gets Python's git check; the port leaves that finding
// open, so it certifies less than Python resolves, never more. #1716: given a landing range, that
// range stands for the last round's. Over a PR's and its linked issue's rounds the verdict holds what
// Python's land-check holds, the PR's open findings over its own rounds and every blocking issue row
// (`_issue_collect_blockers`), but those an eligible --resolves clears (#1729 r1).
import assert from "node:assert/strict";
import { test } from "node:test";

import { repository } from "../landing/forge/merged-lineage-harness.process.test.ts";
import { linkedFindings, openFindings } from "./entry.ts";
import type { Recorded, ReviewOptions, Row } from "./entry.ts";
import {
  BASE,
  CASES,
  DOCS,
  H1,
  H2,
  independence,
  KEYLESS,
  MALFORMED,
  OPTIONS,
  round,
  runsOf,
  UNEXECUTED,
  UNRECORDED,
} from "./lineage-findings-cases.test.ts";
import type { FindingsCase } from "./lineage-findings-cases.test.ts";
import { python } from "./turn-harness.process.test.ts";

const body = String.raw`
policy = mod("orch_review_policy")
verification = mod("orch_review_verification")
evidence = mod("orch_review_range_evidence")
ranges = mod("orch_review_ranges")
import functools

def authors_of(rows, authors):
    path = os.path.join(tempfile.mkdtemp(), "ledger.jsonl")
    done = [{"event": "complete", "repo": "owner/repo", "ref": "7", "run_id": run,
             "role": "implementer", "status": "done"} for run in authors]
    with open(path, "w") as ledger:
        for n, row in enumerate([*rows, *done]):
            ledger.write(json.dumps({"ts": f"2026-01-01T00:00:{n:02d}+00:00", **row}) + "\n")
    return rounds._review_author_runs(core, path, "7", {"owner/repo"}, {}, strict=True,
                                      roles=("implementer", "orchestrator"))

def open_runs(rows, options, repo_dir, authors, target=None):
    if not rows:
        return [[], []]
    implementers = authors_of(rows, authors)
    checked = rounds._review_resolution_rows(core, rows, options, implementers, repo_dir)
    numbered = list(enumerate(checked, 1))
    blocking = {row["run_id"] for n, row in rounds._unresolved_reviews(core, numbered)
                if rounds._resolution_target(core, row) and policy.blocks_landing(core, row, n, options)}
    target = tuple(target) if target else (checked[-1]["base"], checked[-1]["head"])
    bound = [(n, row) for n, row in numbered if row.get("base")]
    text_only = functools.partial(evidence._text_only_delta, core, repo_dir, options.get("text_only_paths"))
    same = lambda examined, wanted: examined == wanted or text_only(examined, wanted)
    matching = ranges._matching_review_ranges(core, bound, target, {}, same, text_only, (), options)[0]
    matching = evidence._after_final_review(core, matching, target)
    _, blocked = evidence._review_decisions(core, rounds._unresolved_reviews(core, matching), options)
    qualifies = lambda row, reviewed: row.get("relation") != "same-family"
    pending, _ = verification.pending_verification(
        core, repo_dir, (None, None), checked, [], qualifies, lambda *_: None, options, {})
    held = blocking | {row["run_id"] for row in pending}
    on_range = {id(row) for row in blocked}
    return [sorted(implementers), [row.get("run_id") or "unrecorded" for row in checked
                                   if row.get("run_id") in held or id(row) in on_range]]

def ready(row, options):
    return bool(rounds._resolution_source_ready(core, row, 1, options))

def shape(row):
    return bool(rounds._review_row_shape(core, row))

def blockers(rows):
    blocking = mod("orch_identity_scope_io")._is_blocking_row
    return [row.get("run_id") or "unrecorded" for row in rows if blocking(row)]

OPS = {"open": open_runs, "ready": ready, "shape": shape, "blockers": blockers}
`;

/** A linear checkout for BASE, H1, DOCS (docs only) and H2, each commit with its own tree. */
function checkout(name: string) {
  const repo = repository(name);
  repo.write("README.md", "# r\n");
  const base = repo.commit("base");
  repo.write("src/auth.ts", "export const check = () => false;\n");
  const first = repo.commit("PR");
  repo.write("docs/x.md", "# x\n");
  const docs = repo.commit("docs");
  repo.write("src/auth.ts", "export const check = () => true;\n");
  const fixed = repo.commit("fix");
  const shas = new Map([
    [BASE, base],
    [H1, first],
    [DOCS, docs],
    [H2, fixed],
  ]);
  const real = (rows: readonly Row[]): Row[] =>
    rows.map((row) =>
      Object.fromEntries(
        Object.entries(row).map(([key, value]) => [key, shas.get(value as string) ?? value]),
      ),
    );
  return { cwd: repo.cwd, real };
}

void test("the open findings match Python's, but where the port certifies less (CRA P1-1)", () => {
  const { cwd, real } = checkout("lineage-findings");
  const answers = python(
    body,
    CASES.map(({ rows, options = OPTIONS, authors = [] }) => [
      "open",
      real(rows),
      options,
      cwd,
      authors,
    ]),
  );
  for (const [index, entry] of CASES.entries()) {
    const { name, rows, open, python: held = open, options = OPTIONS, authors = [] } = entry;
    const ported = openFindings(rows, options, independence(authors));
    assert.deepEqual(runsOf(ported), open, name);
    assert.deepEqual(answers[index], ["ok", [[...authors].sort(), held]], name);
    assert.ok(
      held.every((run) => open.includes(run)),
      name,
    );
  }
  assert.ok(CASES.some(({ python: held }) => held !== undefined));
  assert.ok(CASES.some(({ authors }) => authors !== undefined && authors.length > 0));
});

void test("Python takes no resolution from a round that lists unexecuted items, whatever the value (CRA P1-1)", () => {
  const plain = round("r1", "clean", [BASE, H1]);
  const rows = [plain, ...UNEXECUTED.map((unexecuted) => ({ ...plain, unexecuted }))];
  const answers = python(
    body,
    rows.map((row) => ["ready", row, OPTIONS] as const),
  );
  assert.deepEqual(answers, [["ok", true], ...UNEXECUTED.map(() => ["ok", false])]);
});

void test("Python refuses to judge each malformed round (CRA P1-1 F3)", () => {
  const { cwd, real } = checkout("lineage-findings-refused");
  const refused = [...MALFORMED, KEYLESS];
  const later = round("r2", "clean", [BASE, H2]);
  const answers = python(body, [
    ...MALFORMED.map((row) => ["shape", row] as const),
    ...refused.map((row) => ["open", real([row, later]), OPTIONS, cwd, []] as const),
  ]);
  assert.deepEqual(answers, [
    ...MALFORMED.map(() => ["ok", false]),
    ...refused.map(() => ["crash", "ValueError"]),
  ]);
});

const PR = "7";
const ISSUE = "issue-5";
/** The rows in ledger order, each under its ref, split into the PR's and the issue's. */
function split(rows: readonly Row[]) {
  const all: Recorded[] = rows.map((row, at) => ({ at, ref: String(row.ref), row }));
  return { pr: all.filter(({ ref }) => ref === PR), issues: all.filter(({ ref }) => ref !== PR) };
}
const rangeOf = (row: Row | undefined) => ({ base: row?.base, head: row?.head });
/** A ledger judged on its landing range. */
interface Landing {
  readonly name: string;
  readonly rows: readonly Row[];
  readonly options?: ReviewOptions;
  readonly authors?: readonly string[];
  readonly landing: Row;
}

/**
 * Each case's rounds mixed between the PR and its issue, then a clean issue round of another range
 * last: the case's last round is the landing range, which is no longer the ledger's last round.
 */
function mixedCase({ rows }: FindingsCase): { rows: Row[]; landing: Row } {
  const mixed = rows.map((row, index) => (index % 2 === 0 ? row : { ...row, ref: ISSUE }));
  const later = round("z9", "clean", [H1, H2], { ref: ISSUE });
  return { rows: [...mixed, later], landing: rangeOf(rows.at(-1)) };
}

/** mulberry32: the same mixed ledgers on every run. */
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const RANGES: readonly (readonly [string, string])[] = [
  [BASE, H1],
  [BASE, DOCS],
  [BASE, H2],
  [H1, H2],
];
const CLASSES: readonly Row[] = [
  { security: 1 },
  { "follow-up": 1 },
  { "accepted-risk": 1 },
  { other: 1 },
];

/**
 * Generated ledgers of a PR's and its issue's rounds in ledger order: findings, regressions and clean
 * rounds of four ranges, --resolves of earlier runs (mostly of findings), dirty trees, implementer
 * rounds and author runs, and often issue rounds after the PR's last. The landing range is the PR's
 * last round's. No delta: Python checks a delta's resolutions in git.
 */
function generated(count: number): Landing[] {
  const next = seeded(1716);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)] as T;
  return Array.from({ length: count }, (_, ledger) => {
    const rows: Row[] = [];
    const length = 3 + Math.floor(next() * 6);
    for (let at = 0; at < length; at++) {
      const extra: Record<string, unknown> = { ref: next() < 0.5 ? PR : ISSUE };
      const found = rows.filter((row) => row.result !== "clean");
      if (found.length > 0 && next() < 0.5)
        extra.resolves = [pick(next() < 0.8 ? found : rows).run_id];
      // A resolving round is mostly clean, as a resolution needs.
      const results =
        extra.resolves === undefined
          ? ["clean", "findings", "findings", "regression"]
          : ["clean", "clean", "clean", "findings"];
      const result = pick(results);
      if (result !== "clean") extra.finding_classes = pick(CLASSES);
      if (next() < 0.1) extra.dirty = true;
      if (next() < 0.1) extra.role = "implementer";
      rows.push(round(`g${ledger}r${at}`, result, pick(RANGES), extra));
    }
    const later = Math.floor(next() * 3);
    for (let at = 0; at < later; at++)
      rows.push(round(`g${ledger}i${at}`, "clean", pick(RANGES), { ref: ISSUE }));
    const authors = rows.filter(() => next() < 0.15).map((row) => String(row.run_id));
    const landing = rangeOf(rows.filter((row) => row.ref === PR).at(-1) ?? rows.at(-1));
    return { name: `generated ${ledger}`, rows, authors, landing };
  });
}

void test("given a landing range, the findings open on it match Python's, over rounds of a PR and its issue (#1716)", () => {
  const { cwd, real } = checkout("linked-findings");
  const mixed = CASES.map((entry) => ({ entry, ...mixedCase(entry) }));
  const made = generated(100);
  const ledgers: Landing[] = [
    ...mixed.map(({ entry, rows, landing }) => ({ ...entry, rows, landing })),
    ...made,
  ];
  const answers = python(
    body,
    ledgers.map(({ rows, options = OPTIONS, authors = [], landing }) => [
      "open",
      real(rows),
      options,
      cwd,
      authors,
      [real([landing])[0]?.base, real([landing])[0]?.head],
    ]),
  );
  let [apart, moved] = [0, 0];
  for (const [index, ledger] of ledgers.entries()) {
    const { name, rows, options = OPTIONS, authors = [], landing } = ledger;
    const ported = runsOf(openFindings(rows, options, independence(authors), { landing }));
    const held = (answers[index] as [string, [string[], string[]]])[1][1];
    if (index < mixed.length) {
      const entry = mixed[index]?.entry;
      assert.deepEqual(ported, entry?.open, name);
      assert.deepEqual(held, entry?.python ?? entry?.open, name);
    } else assert.deepEqual(held, ported, name);
    const own = rows.at(-1);
    if (own?.base !== landing.base || own?.head !== landing.head) apart++;
    const last = runsOf(openFindings(rows, options, independence(authors)));
    if (JSON.stringify(last) !== JSON.stringify(ported)) moved++;
  }
  // Over 300 rows, in many ledgers the landing range is not the last round's, and in some the
  // verdict on it differs from the verdict on the last round's.
  assert.ok(ledgers.reduce((total, { rows }) => total + rows.length, 0) >= 300);
  assert.ok(apart >= 50 && moved >= 5, `${apart} ledgers land apart, ${moved} verdicts move`);
});

/**
 * The reviewer's histories (#1729 r1 F1): two or three clean issue rounds, then a PR finding, then
 * clean PR rounds without --resolves, and sometimes an issue round after. Counted over both refs, the
 * PR finding would reach the cap, where only a cap-blocking class still blocks.
 */
function counted(count: number): Landing[] {
  const next = seeded(1729);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)] as T;
  return Array.from({ length: count }, (_, ledger) => {
    const id = (at: string) => `c${ledger}${at}`;
    const issue = (at: number) => round(id(`i${at}`), "clean", pick(RANGES), { ref: ISSUE });
    const rows: Row[] = Array.from({ length: 2 + Math.floor(next() * 2) }, (_row, at) => issue(at));
    const classes = next() < 0.6 ? { other: 1 } : pick(CLASSES);
    rows.push(round(id("p0"), "findings", pick(RANGES), { finding_classes: classes }));
    for (let at = 1; at <= 1 + Math.floor(next() * 2); at++)
      rows.push(round(id(`p${at}`), "clean", pick(RANGES)));
    if (next() < 0.5) rows.push(issue(9));
    const landing = rangeOf(rows.filter((row) => row.ref === PR).at(-1));
    return { name: `counted ${ledger}`, rows, landing };
  });
}

const runsOn = (holds: readonly { ref: string; run: unknown }[], ref: string) =>
  holds
    .filter((hold) => hold.ref === ref)
    .map(({ run }) => (typeof run === "string" ? run : UNRECORDED));
/** The runs the --resolves of `rows` name. */
const named = (rows: readonly Recorded[]) =>
  new Set<unknown>(
    rows.flatMap(({ row }): unknown[] => (Array.isArray(row.resolves) ? row.resolves : [])),
  );

void test("over a PR's and its issue's rounds the verdict holds Python's land-check holds: the PR's findings over its own rounds and the issue's blocking rows, but those an eligible --resolves clears (#1729 r1)", () => {
  const { cwd, real } = checkout("linked-verdict");
  const reviewer = counted(200);
  const ledgers: Landing[] = [...generated(100), ...reviewer];
  const answers = python(
    body,
    ledgers.flatMap(({ rows, options = OPTIONS, authors = [], landing }) => {
      const { pr, issues } = split(rows);
      const range = [real([landing])[0]?.base, real([landing])[0]?.head];
      return [
        ["open", real(pr.map(({ row }) => row)), options, cwd, authors, range],
        ["blockers", issues.map(({ row }) => row)],
      ];
    }),
  );
  let [divergent, cleared, merged] = [0, 0, 0];
  for (const [index, ledger] of ledgers.entries()) {
    const { name, rows, options = OPTIONS, authors = [], landing } = ledger;
    const { pr, issues } = split(rows);
    const py = {
      pr: (answers[2 * index] as [string, [string[], string[]]])[1][1],
      issue: (answers[2 * index + 1] as [string, string[]])[1],
    };
    const verdict = linkedFindings({
      pr,
      issues,
      landing,
      options,
      independence: independence(authors),
    });
    const ported = { pr: runsOn(verdict.holds, PR), issue: runsOn(verdict.holds, ISSUE) };
    // Python's runs the port lets land: each one a --resolves names, from the issue for the PR's.
    const [byIssue, byAny] = [named(issues), named([...pr, ...issues])];
    const laxer = [
      ...py.pr.filter((run) => !ported.pr.includes(run) && !byIssue.has(run)),
      ...py.issue.filter((run) => !ported.issue.includes(run) && !byAny.has(run)),
    ];
    // And nothing Python lets land: neither a PR round's nor an issue round's.
    const stricter = ported.pr.filter((run) => !py.pr.includes(run));
    stricter.push(...ported.issue.filter((run) => !py.issue.includes(run)));
    if (laxer.length > 0 || stricter.length > 0) divergent++;
    assert.deepEqual([laxer, stricter], [[], []], name);
    if (ported.pr.length + ported.issue.length < py.pr.length + py.issue.length) cleared++;
    if (index >= ledgers.length - reviewer.length) {
      assert.deepEqual(ported, py, name);
      const once = runsOf(openFindings(rows, options, independence(authors), { landing }));
      if (JSON.stringify(once) !== JSON.stringify(py.pr)) merged++;
    }
  }
  assert.equal(divergent, 0);
  // The reviewer's histories hold a PR finding that rounds counted over both refs would let land.
  assert.ok(
    merged >= 50,
    `${merged} of ${reviewer.length} verdicts move when rounds count both refs`,
  );
  assert.ok(cleared >= 5, `${cleared} ledgers land on a resolution`);
});

void test("without a landing range the open findings are today's: absent, or the last round's own (#1716)", () => {
  const ledgers: readonly Omit<Landing, "landing">[] = [...CASES, ...generated(100)];
  for (const { name, rows, options = OPTIONS, authors = [] } of ledgers) {
    const today = openFindings(rows, options, independence(authors));
    assert.deepEqual(openFindings(rows, options, independence(authors), undefined), today, name);
    const landing = rangeOf(rows.at(-1));
    assert.deepEqual(openFindings(rows, options, independence(authors), { landing }), today, name);
  }
});

/**
 * The issue rows Python's land-check lets land and the PR rule holds (#1729 r1): Python's linked-issue
 * check keeps only `_is_blocking_row`, so on the issue each holds nothing, and on the PR it holds. Each
 * sits on the landing range, where Python's PR rule judges any round as the port does; the unexecuted
 * items sit off it, so that no later review of their range verifies them.
 */
const KINDS: readonly (readonly [string, Row])[] = [
  ["regression", round("x1", "regression", [BASE, H2], { finding_classes: { other: 1 } })],
  ["design gap", round("x2", "design-gap", [BASE, H2])],
  [
    "clean round with a blocking class",
    round("x3", "clean", [BASE, H2], { finding_classes: { security: 1 } }),
  ],
  ["round with unexecuted items", round("x4", "clean", [BASE, H1], { unexecuted: ["tests"] })],
  ["round with an unknown result", round("x5", "error", [BASE, H2])],
];
for (const [kind, row] of KINDS)
  void test(`an issue's ${kind} holds nothing, as Python's land-check lets it land; the PR's holds (#1729 r1)`, () => {
    const { cwd, real } = checkout(`linked-kind-${String(row.run_id)}`);
    const later = round("r9", "clean", [BASE, H2]);
    const landing = { base: BASE, head: H2 };
    const issue = { ...row, ref: ISSUE };
    const [blockers, open] = python(body, [
      ["blockers", [issue]],
      [
        "open",
        real([row, later]),
        OPTIONS,
        cwd,
        [],
        [real([landing])[0]?.base, real([landing])[0]?.head],
      ],
    ]);
    const judged = (rows: readonly Row[]) => {
      const { pr, issues } = split(rows);
      const input = { pr, issues, landing, options: OPTIONS, independence: independence() };
      return runsOf(linkedFindings(input).holds.map(({ run }) => ({ run_id: run })));
    };
    assert.deepEqual([blockers, judged([issue, later])], [["ok", []], []]);
    assert.deepEqual(
      [(open as [string, [string[], string[]]])[1][1], judged([row, later])],
      [[row.run_id], [row.run_id]],
    );
  });
