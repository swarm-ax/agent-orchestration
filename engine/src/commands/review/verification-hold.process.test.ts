// Differential test against the Python oracle for review-round's verification hold (A6): the real
// orch_review_verification.hold on each row a round records or replays with unexecuted items, through
// review_round_cmd with the round harness's stubs. Its select and fix commands, the owner waiver for
// a ranged row and the gate's hold are compared whole, and a hold TypeScript cannot render defers.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";

import fc from "fast-check";

import type { Row } from "./entry.ts";
import { body, round, temp } from "./round-harness.process.test.ts";
import type { State, Turn } from "./round-harness.process.test.ts";
import { A, B, compare, python, sample } from "./turn-harness.process.test.ts";
import type { Op } from "./turn-harness.process.test.ts";

const URL = "https://github.com/o/r/pull/7";
const pick = <T>(...values: T[]) => fc.constantFrom(...values);
const RANGE = { base: A, head: B, dirty: false, evidence: ["ci"] };
const argvArb = fc.record({
  harness: pick([], ["--harness", "codex"]),
  ref: pick(["--ref", "PR-1"], ["--ref", URL], ["--ref", "o/r#7"]),
  run: fc.constant(["--run-id", "r1"]),
  role: pick(
    ["--result", "clean"],
    ["--result", "findings", "--finding-class", "security=2"],
    ["--result", "regression", "--finding-class", "other=1"],
    ["--finding-class", "follow-up"],
  ),
  resolves: pick([], [], ["--resolves", "r0", "--resolves", "r0", "--resolves", "r9"]),
  range: pick([], ["--base", A, "--head", B], ["--base", A, "--head", B, "--evidence", "ci"]),
  rest: pick(
    [],
    ["--assets", "a.yaml"],
    ["--assets", "my assets.yaml", "--catalog", "c.yaml"],
    ["--catalog", "c.yaml", "--ledger", join(temp, "l.jsonl")],
  ),
});
/** The recorded row's own fields: its items, its implementer and its range, as a replay may give. */
const ROWS: readonly Row[] = [
  { unexecuted: ["lint"] },
  { unexecuted: ["test pending", "lint", "test pending"] },
  { unexecuted: ["lint"], implementer: "m" },
  { unexecuted: ["lint"], implementer: "" },
  { unexecuted: ["lint"], base: A, head: B },
  { unexecuted: ["lint", "e2e"], base: A, head: B, implementer: "p:m@high" },
  { unexecuted: ["lint"], base: A, head: null },
  { unexecuted: ["lint"], base: "", head: B },
  {
    unexecuted: ["\u00e9t\u00e9", 'say "x"', "tab\there", "del\u007f", "\u{1f600}"],
    base: A,
    head: B,
  },
  { unexecuted: ["lint"], candidate_sha256: "f".repeat(64) },
  { unexecuted: ["lint"], resolves: ["r0"], base: A, head: B },
];
const options = (allow: boolean) => ({
  allow_authorized_exception: allow,
  max_self_passes: 2,
  max_rounds: 3,
  on_cap: "stop",
  post_cap_fix_review: "never",
});
const turnArb = fc.record({
  n: fc.integer({ min: 1, max: 3 }),
  extra: fc.constantFrom(...ROWS),
  written: fc.boolean(),
});
const stateArb = fc.record({
  target: pick(null, { skill: null, reviewable: true, policy: { name: "target" } }),
  checkout_ref: pick(null, "https:-github.com-o-r-pull-7"),
  range: pick(null, RANGE),
  allow: pick<readonly [boolean, boolean]>([false, true], [true, false], [false, false]),
  turn: turnArb,
});

const TURN: Omit<Turn, "n" | "extra" | "written"> = {
  raise: null,
  message: "",
  mutate: {},
  ci: [[], [], []],
  snapshot: null,
  total: 0,
  rung: null,
  fix_round: false,
  retries: [],
};
/** The round harness's state for one sample: the checkout options and the target's differ. */
function stateOf(sampled: {
  target: State["target"];
  checkout_ref: string | null;
  range: Row | null;
  allow: readonly [boolean, boolean];
  turn: { n: number; extra: Row; written: boolean };
}): State {
  const [checkout, target] = sampled.allow;
  return {
    warning: null,
    compat: null,
    assets: "",
    assets_error: false,
    target: sampled.target,
    range: sampled.range,
    repo: "o-r",
    checkout_repo: "o-r",
    admission: null,
    project_error: null,
    options: { checkout: options(checkout), target: options(target), none: options(false) },
    checkout_ref: sampled.checkout_ref,
    turn: { ...TURN, ...sampled.turn },
    rc: 0,
  };
}

const flatten = (parts: Readonly<Record<string, readonly string[]>>) => {
  const { harness = [], ...rest } = parts;
  return [...harness, "review-round", ...Object.values(rest).flat()];
};

/** `text` as it appears inside the oracle's JSON, where each answer's stdout is a string. */
const printed = (text: string): string => JSON.stringify(text).slice(1, -1);

void test("review-round's verification hold matches the Python oracle", () => {
  const rounds = sample(fc.tuple(argvArb, stateArb), 420, 617_66).map(
    ([argv, state]) => [flatten(argv), stateOf(state)] as const,
  );
  const answers = python(
    body,
    rounds.map(([argv]): Op => ["parse", argv]),
  );
  const ops = answers.flatMap((answer, at): Op[] => {
    const ns = (answer as unknown[])[1] as Row | null;
    return ns === null ? [] : [["round", ns, rounds[at]?.[1], temp]];
  });
  assert.equal(ops.length, rounds.length);
  let holds = 0;
  const counted = (...args: unknown[]): unknown => {
    const answer = round(args[0], args[1], args[2]) as [number, string, unknown[][]];
    if (answer[2].some(([name]) => name === "hold")) holds++;
    return answer;
  };
  compare(ops, { round: counted }, body, [
    '["hold","required-verification",[],true,null,null]',
    printed(
      "action: hold required verification (lint); set CROSS_FAMILY_OFFERS to current offers " +
        "outside the implementer's family and run orch.py select --role reviewer --repo-dir " +
        '/default --ref PR-1 --implementer "$IMPLEMENTER" --risk "$REVIEW_RISK" --available ' +
        '"$CROSS_FAMILY_OFFERS"; dispatch a full review covering the items and record with <fix#',
    ),
    "(test pending, lint)",
    "--implementer m --risk",
    `--base ${A} --head ${B} --implementer p:m@high --risk`,
    "orch.py --harness codex select",
    `--ref ${URL} `,
    "--ref https:-github.com-o-r-pull-7 ",
    "--assets 'my assets.yaml' --catalog c.yaml --risk",
    `--catalog c.yaml --ledger ${join(temp, "l.jsonl")} --risk`,
    printed('; or have the owner run "${EDITOR:-vi}" /assets.yaml and append {"repo": "o-r", '),
    printed("\"${EDITOR:-vi}\" 'my assets.yaml' and append"),
    printed(
      `{"repo": "o-r", "ref": "PR-1", "base": "${A}", "head": "${B}", ` +
        '"approval": "OWNER_WAIVER_REF", "verification": ["lint"]}',
    ),
    printed(
      String.raw`"verification": ["\u00e9t\u00e9", "say \"x\"", "tab\there", "del\u007f", "\ud83d\ude00"]}`,
    ),
    printed('(\u00e9t\u00e9, say "x", tab\there, del\u007f, \u{1f600})'),
    printed("to preferences.review.authorized_exceptions using the waiver link\n"),
    printed(
      "using the waiver link after the owner enables Review-options.allow_authorized_exception " +
        "on the target\n",
    ),
    '"fixCommand","/default","o-r","PR-1",null,null,null,null,[]]',
    `"fixCommand","/default","o-r","PR-1","${A}",null,null,null,[]]`,
    `"fixCommand","/default","o-r","PR-1","","${B}",null,null,[]]`,
  ]);
  assert.ok(holds >= 300, `${holds} of ${ops.length} rounds held`);
});
