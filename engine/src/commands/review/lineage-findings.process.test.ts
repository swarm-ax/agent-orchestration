// The open findings `certifyRound` refuses on (CRA #1329 P1-1) against Python. Each case's rounds go
// into a real ledger with a `complete` row for each implementer run, and `_review_author_runs` reads
// those runs back. Python's open runs are `_review_resolution_rows` with them, then the
// `_unresolved_reviews` that are a `_resolution_target` and `blocks_landing`, the reviews
// `_matching_review_ranges` matches to the last round's range (exactly or by `_text_only_delta`)
// that `_review_decisions` blocks after `_after_final_review` and `_unresolved_reviews`, and the
// rounds `pending_verification` leaves pending under a qualifier that refuses same-family evidence,
// as `check_landing`'s does. The rows run on a real checkout, so a
// delta's resolution of a blocking finding gets Python's git check; the port leaves that finding
// open, so it certifies less than Python resolves, never more.
import assert from "node:assert/strict";
import { test } from "node:test";

import { repository } from "../landing/forge/merged-lineage-harness.process.test.ts";
import { openFindings } from "./entry.ts";
import type { Row } from "./entry.ts";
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
} from "./lineage-findings-cases.test.ts";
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

def open_runs(rows, options, repo_dir, authors):
    implementers = authors_of(rows, authors)
    checked = rounds._review_resolution_rows(core, rows, options, implementers, repo_dir)
    numbered = list(enumerate(checked, 1))
    blocking = {row["run_id"] for n, row in rounds._unresolved_reviews(core, numbered)
                if rounds._resolution_target(core, row) and policy.blocks_landing(core, row, n, options)}
    target = checked[-1]["base"], checked[-1]["head"]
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

OPS = {"open": open_runs, "ready": ready, "shape": shape}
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
