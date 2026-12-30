// Differential test against the Python oracle for `review-round --from-report`. The evidence store is
// retired: Python's harness stubs `_store_imported_report` and notes it for a written row, and the
// engine's round matches Python's without that note, whatever the host's PATH or settings hold.
import assert from "node:assert/strict";
import { test } from "node:test";

import { runReviewRound } from "./entry.ts";
import type { Row } from "./entry.ts";
import { body, report, roundPorts, temp } from "./round-harness.process.test.ts";
import type { State } from "./round-harness.process.test.ts";
import { python } from "./turn-harness.process.test.ts";
import type { Op } from "./turn-harness.process.test.ts";

const options = {
  allow_authorized_exception: true,
  max_self_passes: 2,
  max_rounds: 3,
  on_cap: "final-review",
  post_cap_fix_review: "never",
};
const TURN: State["turn"] = {
  n: 1,
  raise: null,
  message: "pass a new reviewer turn ID",
  mutate: {},
  extra: {},
  ci: [[], [], []],
  snapshot: null,
  total: 0,
  rung: null,
  written: true,
  fix_round: false,
  retries: [],
};
const STATE: State = {
  warning: null,
  compat: null,
  assets: "",
  assets_error: false,
  target: { skill: null, reviewable: true, policy: { name: "target" } },
  repo: "o-r",
  checkout_repo: "o-r",
  admission: null,
  project_error: null,
  checkout_ref: null,
  rc: 0,
  options: { checkout: options, target: options, none: options },
  turn: TURN,
};

function storeRound(ns: unknown, state: unknown, home: unknown): unknown {
  const [out, calls]: [string[], unknown[][]] = [[], []];
  const rc = runReviewRound(
    ns as Row,
    roundPorts(ns as Row, state as State, home as string, out, calls),
  );
  return [rc, out.map((line) => line + "\n").join(""), calls];
}

/** `text` with each `<fix#id>` past `after` one lower: the harness numbers a fix by its call's index. */
function shifted(text: string, after: number): string {
  const [head = "", ...parts] = text.split("<fix#");
  const ids = parts.map((part) => {
    const end = part.indexOf(">");
    const id = Number(part.slice(0, end));
    return String(id > after ? id - 1 : id) + part.slice(end);
  });
  return [head, ...ids].join("<fix#");
}

/** Python's round without its store note, as the retired store leaves it. */
function unstored([rc, out, calls]: [number, string, unknown[][]]): string {
  const at = calls.findIndex(([name]) => name === "store");
  if (at === -1) return JSON.stringify([rc, out, calls]);
  return shifted(JSON.stringify([rc, out, calls.toSpliced(at, 1)]), at);
}

const start = ["review-round", "--ref", "PR-1", "--run-id", "r1"];
const parse = (argv: readonly string[]) =>
  (python(body, [["parse", argv]])[0] as unknown[])[1] as Row;

void test("--from-report runs in the engine as Python's round does without its store", () => {
  const replay = { ...TURN, written: false };
  const cases: (readonly [readonly string[], State])[] = [
    [[...start, ...report("clean.md")], STATE],
    [[...start, ...report("advised.md")], STATE],
    [[...start, ...report("clean.md")], { ...STATE, turn: replay }],
    [
      [...start, ...report("clean.md")],
      { ...STATE, turn: { ...replay, extra: { candidate_sha256: "c" } } },
    ],
    [[...start, ...report("clean.md")], { ...STATE, checkout_ref: "PR-1-checkout" }],
    [[...start, ...report("clean.md")], { ...STATE, rc: 2 }],
    [[...start, ...report("bad.md")], STATE],
    [[...start, ...report("absent.md")], STATE],
    [[...start, "--result", "clean"], STATE],
  ];
  const ops = cases.map(([argv, state]): Op => ["round", parse(argv), state, temp]);
  assert.ok(ops.every(([, ns]) => ns !== null && ns !== undefined));
  const want = python(body, ops);
  let stored = 0;
  for (const [at, op] of ops.entries()) {
    const [status, value] = want[at] as [string, [number, string, unknown[][]]];
    assert.equal(status, "ok", JSON.stringify(op));
    stored += value[2].filter(([name]) => name === "store").length;
    const got = storeRound(op[1], op[2], op[3]);
    assert.equal(JSON.stringify(got), unstored(value), JSON.stringify(op));
  }
  // Python's round reached its store for each written row: the clean, advised, checkout and rc 2 cases.
  assert.equal(stored, 4);
});
