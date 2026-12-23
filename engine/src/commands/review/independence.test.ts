// The independence reader (A1b, Part of #617): which runs of a ref resolve nothing when a round
// certifies, what it keeps when the catalog cannot be read, and when it cannot judge at all.
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { independenceReader } from "./independence.ts";
import { certifyRound, uncertified } from "./lineage-round.ts";
import type { CertifyInput } from "./lineage-round.ts";
import type { Row } from "./projection.ts";

const temp = mkdtempSync(join(tmpdir(), "ao-independence-unit-"));
const sha = (char: string) => char.repeat(40);
const [A, B, C, D] = [sha("a"), sha("b"), sha("c"), sha("d")];
const CATALOG = join(temp, "catalog.yaml");
writeFileSync(
  CATALOG,
  [
    "models:",
    "  - {id: impl-x, family: f1}",
    "  - {id: rev-y, family: f2}",
    "  - {id: rev-z, family: f1}",
    "",
  ].join("\n"),
);
const ASSETS = join(temp, "assets.yaml");
const LEDGER = join(temp, "ledger.jsonl");
const lines = (path: string, ...rows: readonly unknown[]) =>
  writeFileSync(path, rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
lines(
  LEDGER,
  { event: "complete", role: "implementer", run_id: "a1", repo: "elsewhere", ref: "v9" },
  { event: "select", role: "reviewer", run_id: "s1", repo: "r", ref: "v1" },
  { event: "self-review", run_id: "s2", worker_run: "w2", repo: "r", ref: "v1" },
);

const review = (run: string, base: string, head: string, extra: Row = {}): Row => ({
  event: "review-round",
  repo: "r",
  ref: "v1",
  run_id: run,
  base,
  head,
  dirty: false,
  result: "clean",
  ...extra,
});
const identity = (model: string, relation: string): Row => ({
  implementer: "impl-x",
  model,
  family: "f2",
  author_family: "f1",
  relation,
});
const found = review("f1", A, B, { result: "findings", finding_classes: { security: 1 } });
const elsewhere = review("x1", A, C, { resolves: ["f1"] });
const here = review("h1", A, D, { resolves: ["f1"] });
const listsNone = review("e1", A, C, { resolves: [] });
const disqualified = review("d1", A, D, identity("rev-z", "cross-family"));
const recorded = review("r9", A, D, identity("rev-y", "cross-family"));
const input = (rows: readonly Row[]): CertifyInput => ({
  repo: "r",
  prRef: "v1",
  row: rows.at(-1) ?? recorded,
  outcome: "clean",
  replayed: false,
  rows: rows.map((row, index) => [index, row] as const),
  options: { max_rounds: 3, stop_on_regression: false, after_cap_blocking: [] },
});

void test("the runs that resolve nothing: authors, disqualified rounds and other ranges' resolvers (A1b)", () => {
  const read = independenceReader({ ledger: LEDGER, catalog: CATALOG, assets: ASSETS });
  const judged = read(input([found, elsewhere, listsNone, here, disqualified, recorded]));
  assert.ok(judged !== undefined);
  // The ledger's author runs in any repository or ref, the disqualified round, and the resolver of
  // another range than the recorded round's; a review there that lists no run, the resolver of the
  // round's own range and the round itself resolve.
  assert.deepEqual([...judged.authors].toSorted(), ["a1", "d1", "s2", "w2", "x1"]);
  assert.equal(judged.verifies(recorded, [found, elsewhere, here, disqualified]), false);
});

void test("an unreadable catalog keeps the authors and counts no identity's review (a1b-r1 F2)", () => {
  const missing = join(temp, "missing.yaml");
  const read = independenceReader({ ledger: LEDGER, catalog: missing, assets: ASSETS });
  const judged = read(input([found, elsewhere, disqualified, recorded]));
  assert.deepEqual([...(judged?.authors ?? [])].toSorted(), ["a1", "d1", "r9", "s2", "w2", "x1"]);
  // The reviewer's repro: z is an implementer's run, and y's identity needs the catalog.
  const ledger = join(temp, "author-z.jsonl");
  lines(ledger, { event: "complete", role: "implementer", run_id: "z", repo: "r", ref: "v1" });
  const [y, z] = [review("y", A, B, identity("rev-y", "cross-family")), review("z", A, B)];
  const rows = input([y, z]);
  const unread = independenceReader({ ledger, catalog: missing, assets: ASSETS })(rows);
  assert.equal(uncertified(rows, unread), "a disqualified or author's run");
  assert.equal(uncertified({ ...rows, row: y, rows: [[0, y]] }, unread), "a disqualified or author's run");
});

void test("an unreadable ledger, or a resolver without a run key elsewhere, throws (a1b-r1 F2)", () => {
  const torn = join(temp, "torn.jsonl");
  writeFileSync(torn, '{"event":"complete","role":"implementer","run_id":"a1"}\n{"event":');
  const reader = (ledger: string) =>
    independenceReader({ ledger, catalog: CATALOG, assets: ASSETS })(input([found, recorded]));
  assert.throws(() => reader(torn));
  const unkeyed = review("bad id", A, C, { resolves: ["f1"] });
  const read = independenceReader({ ledger: LEDGER, catalog: CATALOG, assets: ASSETS });
  assert.throws(() => read(input([found, unkeyed, recorded])));
  // certifyRound turns the throw into its fixed warning: a round that would certify opens no store.
  let opened = false;
  const ports = {
    writer: () => {
      opened = true;
      return { ok: false, reason: "no-state-store", detail: "" } as const;
    },
    observe: () => [],
    nowMs: () => 0,
    independence: independenceReader({ ledger: torn, assets: ASSETS }),
  };
  const got = certifyRound(input([review("r8", A, D)]), ports);
  const cause = "certified blobs not recorded (the round's reviews could not be read)";
  assert.deepEqual([got.kind, got.kind === "warning" && got.message.startsWith(cause), opened], [
    "warning",
    true,
    false,
  ]);
});

void test("a ledger Python never created names no author (A1b)", () => {
  // The bundled catalog stands in for none given.
  const fresh = independenceReader({ ledger: join(temp, "none.jsonl"), assets: ASSETS });
  const plain = review("r8", A, D);
  assert.deepEqual([...(fresh(input([found, here, plain]))?.authors ?? ["?"])], []);
});
