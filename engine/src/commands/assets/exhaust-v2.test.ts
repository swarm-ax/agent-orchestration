import assert from "node:assert/strict";
import { test } from "node:test";

import { finish, guarded, handled } from "../shared/result.ts";
import { parseExhaustArgs } from "./exhaust-args.ts";
import { validateSelection } from "./exhaust-assets.ts";
import { setIndividualLock, withSelection, type FvMap } from "./exhaust-model.ts";
import { parseReset } from "./exhaust-reset.ts";

const decide = (fn: () => void) =>
  guarded(() => {
    fn();
    return handled(0, []);
  });
const rejected = (fn: () => void) => {
  const result = decide(fn);
  assert.deepEqual(result, {
    status: "handled",
    exitCode: 1,
    stdout:
      "error: unsupported exhaust input\naction: correct the exhaust arguments or assets and rerun exhaust; nothing was recorded\n",
    stderr: "",
  });
};

void test("F1 and F2: accepted argument forms defer and rejected forms refuse", () => {
  for (const token of [
    "--",
    "-",
    "-1",
    "-.5",
    "- foo",
    "-hh",
    "--idempotency-key",
    "--idempotency-key=k",
    "--idempotency-key=",
    "--idempotency-k",
    "--help",
    "-h",
    "--comp",
  ]) {
    assert.equal(
      decide(() => {
        parseExhaustArgs(["p", "m", token]);
      }).status,
      "defer",
      token,
    );
  }
  for (const token of ["-1a", "-1e2", "-.5x"])
    assert.equal(
      decide(() => {
        parseExhaustArgs(["p", token]);
      }).status,
      "defer",
      token,
    );
  for (const token of ["-", "-1", "- foo", "-1a", "-1e2", "-.5x"])
    assert.equal(
      decide(() => {
        parseExhaustArgs(["p", "m", "--model", token]);
      }).status,
      "defer",
      token,
    );
  for (const p of ["", " p", "p "])
    assert.equal(
      decide(() => {
        parseExhaustArgs([p, "m"]);
      }).status,
      "defer",
      p,
    );
  for (const args of [
    ["p"],
    ["p", "m", "extra"],
    ["p", "m", "--unknown"],
    ["p", "m", "--assets="],
    ["p", "m", "--ledger="],
  ])
    rejected(() => {
      parseExhaustArgs(args);
    });
});

void test("F3: Python integer spellings defer; invalid coordination refuses", () => {
  for (const coord of [" 1", "1 ", "01", "+1", "-0", "0_1", "１"])
    assert.equal(
      decide(() => {
        validateSelection(new Map([["--coordination", coord]]));
      }).status,
      "defer",
      coord,
    );
  for (const coord of ["9", "abc"])
    rejected(() => {
      validateSelection(new Map([["--coordination", coord]]));
    });
});

void test("F4: invalid offset ISO times take the unparsed fallback", () => {
  const now = { ts: "2026-12-01T00:00:00+00:00", ms: Date.parse("2026-12-01T00:00:00Z"), off: 0 };
  for (const msg of ["2026-12-01T25:00:00Z", "2026-12-01T10:70:00+01:00", "2026-12-01T10:00:75Z"])
    assert.equal(parseReset(msg, now, undefined), undefined, msg);
  rejected(() => {
    parseReset("resets in 999999999999d", now, undefined);
  });
});

void test("F5: Python-falsy exhausted_models is empty; truthy non-maps refuse", () => {
  const info = { rawMid: "m", model: undefined, amb: false, cid: "m" };
  for (const value of [[], "", false, 0]) {
    const target = new Map([["exhausted_models", value]]) as FvMap;
    setIndividualLock(target, info, "later");
    assert.deepEqual(target.get("exhausted_models"), new Map([["m", "later"]]));
  }
  for (const value of ["not-a-map", [1], 123])
    rejected(() => {
      setIndividualLock(new Map([["exhausted_models", value]]), info, "later");
    });
});

void test("F6: duplicate switches stay native", () => {
  for (const flag of ["--self", "--ui", "--full"])
    assert.equal(parseExhaustArgs(["p", "m", flag, flag]).vals.get(flag), "true", flag);
});

void test("selection preserves a finished result", () => {
  const result = decide(() => {
    withSelection(() => finish(handled(1, ["decided"])));
  });
  assert.deepEqual(result, handled(1, ["decided"]));
});
