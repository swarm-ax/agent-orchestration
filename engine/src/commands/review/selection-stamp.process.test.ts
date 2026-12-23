// The receipt timestamps the `--selection` port reads (a2a-r1 F1, Part of #617): `select` writes
// `isoformat(timespec="seconds")` with an offset, and every other form defers to Python's
// `fromisoformat`, which reads more and refuses some text the engine's instant reader takes.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Defer } from "./report-text.ts";
import { BODY, BOUND, ledger, local, NOW, RECEIPT, SEL } from "./selection-harness.process.test.ts";
import { python, type Op } from "./turn-harness.process.test.ts";

void test("a receipt ts in any form but the one select writes defers (a2a-r1 F1)", () => {
  const odd = [
    "2026-12-23T11:00:00 ",
    " 2026-12-23T11:00:00+00:00",
    "2026-12-23T11:00:00+00:00 ",
    "2026-12-23T11:00:00+00:00\n",
    "2026-12-23T11:00:00.+00:00",
    "0000-12-23T11:00:00+00:00",
    "2026-12-23T11:00:00+24:00",
    "2026-12-23T11:00:00+05:30:15",
    "2026-12-23T11:00:00Z",
    "2026-12-23t11:00:00+00:00",
    "2026-12-23",
    "2026-12-23T11:00:00",
    "2026-12-23 11:00:00+00:00",
    "2026-12-23T11:00:00.123456+00:00",
    "2026-12-23T11:00+00:00",
    "2026-02-30T11:00:00+00:00",
    "2026-12-23T24:00:00+00:00",
    "2026-12-23T25:00:00+00:00",
    "2026-12-23T11:60:00+00:00",
    "2026-12-23T11:00:00+00:60",
    "2026-13-23T11:00:00+00:00",
    "2026-12-00T11:00:00+00:00",
    "2026-12-23T11:00:60+00:00",
    "20261223T110000",
    "garbage",
    "",
  ];
  const ops = odd.map((ts): Op => [
    "load",
    { "ledger.jsonl": ledger({ ...RECEIPT, ts }, BOUND) },
    { selection: SEL, now: NOW, ref: "v1" },
  ]);
  const said = python(BODY, ops).map((answer) => JSON.stringify(answer));
  assert.ok(said[0]?.includes("inspect the invalid receipt") === true, said[0]);
  for (const op of ops) assert.throws(() => local.load(op[1], op[2]), Defer, JSON.stringify(op));
});
