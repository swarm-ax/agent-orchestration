// The open findings `certifyRound` refuses on (CRA #1329 P1-1) against Python: each case's open runs
// are `_review_resolution_rows` without implementer runs, then `_unresolved_reviews`, kept when they
// are a `_resolution_target` that `blocks_landing` or lists unexecuted items. The rows run on a real
// checkout, so a delta's resolution of a blocking finding gets Python's git check; the port leaves
// that finding open, so it certifies less than Python resolves, never more.
import assert from "node:assert/strict";
import { test } from "node:test";

import { repository } from "../landing/forge/merged-lineage-harness.process.test.ts";
import { openFindings } from "./entry.ts";
import type { Row } from "./entry.ts";
import { BASE, CASES, H1, H2, OPTIONS, round, UNEXECUTED } from "./lineage-findings-cases.test.ts";
import { python } from "./turn-harness.process.test.ts";

const body = String.raw`
policy = mod("orch_review_policy")

def open_runs(rows, options, repo_dir):
    checked = rounds._review_resolution_rows(core, rows, options, set(), repo_dir)
    return [row["run_id"] for n, row in rounds._unresolved_reviews(core, list(enumerate(checked, 1)))
            if rounds._resolution_target(core, row)
            and (policy.blocks_landing(core, row, n, options) or "unexecuted" in row)]

def ready(row, options):
    return bool(rounds._resolution_source_ready(core, row, 1, options))

OPS = {"open": open_runs, "ready": ready}
`;

/** A linear checkout whose commits stand for BASE, H1 and H2, each with its own tree. */
function checkout() {
  const repo = repository("lineage-findings");
  repo.write("README.md", "# r\n");
  const base = repo.commit("base");
  repo.write("src/auth.ts", "export const check = () => false;\n");
  const first = repo.commit("PR");
  repo.write("src/auth.ts", "export const check = () => true;\n");
  const fixed = repo.commit("fix");
  const shas = new Map([
    [BASE, base],
    [H1, first],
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

void test("the open findings match Python's, but for the delta resolutions Python checks in git (CRA P1-1)", () => {
  const { cwd, real } = checkout();
  const answers = python(
    body,
    CASES.map(({ rows, options = OPTIONS }) => ["open", real(rows), options, cwd] as const),
  );
  for (const [index, { name, rows, open, git = [], options = OPTIONS }] of CASES.entries()) {
    const ported = openFindings(rows, options).map((row) => row.run_id);
    assert.deepEqual(ported, open, name);
    const resolved = open.filter((run) => !git.includes(run));
    assert.deepEqual(answers[index], ["ok", resolved], name);
  }
  assert.ok(CASES.some(({ git }) => git !== undefined && git.length > 0));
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
