import assert from "node:assert/strict";
import test from "node:test";

import { inspectNativeIr, rejectNativeIntl } from "./parity/scriptc-map-iter-guard.ts";

const file = import.meta.filename;

function report(body: unknown[]) {
  return { irVersion: 17, functions: [{ name: "%main", body }] };
}

await test("rejects reached Intl calls and identifies each member and site", () => {
  const call = (fn: string) => ({ kind: "libCall", fn, loc: { file, start: 0, end: 1 } });
  const { intl } = inspectNativeIr(
    report([
      call("icu.dateTimeFormatNew"),
      call("icu.numberFormatFormat"),
      call("icu.numberFormatNew"),
    ]),
  );
  assert.throws(() => rejectNativeIntl(intl), {
    message:
      /SC3002.*linux-arm64-gnu.*linux-\*-musl.*no ICU.*\n.*:1:1: Intl\.NumberFormat\n.*:1:1: Intl\.DateTimeFormat/u,
  });
});

await test("accepts clean IR including text mentioning Intl", () => {
  const { intl } = inspectNativeIr(
    report([
      { kind: "stringLit", value: "icu.numberFormatNew" },
      { kind: "libCall", fn: "str.localeCompare" },
    ]),
  );
  assert.doesNotThrow(() => rejectNativeIntl(intl));
});

await test("rejects malformed IR and incomplete runtime calls", () => {
  for (const invalid of [
    null,
    report([]).functions,
    report([{ kind: "libCall" }]),
    report([{ kind: "libCall", fn: "icu.numberFormatNew" }]),
  ]) {
    assert.throws(() => inspectNativeIr(invalid), /scriptc IR.*update tooling/u);
  }
});
