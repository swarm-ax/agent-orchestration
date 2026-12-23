// Python ints past 2**53 from an exact read (B6m): str, repr and json.dumps print their digits,
// truthiness and `==` follow Python's int, a TypeError names the type, and the core's range,
// which holds JS numbers, defers on one.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Defer } from "../../review/report-text.ts";
import {
  keyRepr,
  PyFloat,
  PyInt,
  pyDumps,
  pyEq,
  pyJsonLoads,
  pyStr,
  pyTruthy,
  PyTypeError,
  rangeOf,
  removedFromQueue,
  reprJson,
  sameItem,
  seenIn,
  sortedDumps,
} from "./entry.ts";
import type { PyJson, PyObject } from "./entry.ts";

const BIG = "12345678901234567890";
const exact = (text: string): PyJson => pyJsonLoads(text, false, true);
const big = (text = BIG): PyInt => {
  const value = exact(text);
  assert.ok(value instanceof PyInt, text);
  return value;
};

void test("str, repr and json.dumps print a big int's digits (B6m)", () => {
  assert.equal(pyStr(big()), BIG);
  assert.equal(pyStr(big(`-${BIG}`)), `-${BIG}`);
  assert.equal(keyRepr(big()), BIG);
  assert.equal(reprJson(exact(`[${BIG}, {"a": -${BIG}}]`)), `[${BIG}, {'a': -${BIG}}]`);
  const dict = exact(`{"b": ${BIG}, "a": [${BIG}, 1]}`);
  assert.equal(pyDumps(dict), `{"b": ${BIG}, "a": [${BIG}, 1]}`);
  assert.equal(sortedDumps(dict), `{"a": [${BIG}, 1], "b": ${BIG}}`);
});

void test("a big int is truthy and equals only the same int or an equal float (B6m)", () => {
  assert.equal(pyTruthy(big()), true);
  assert.ok(pyEq(big(), big()));
  assert.ok(!pyEq(big(), big("12345678901234567891")));
  assert.ok(!pyEq(big(), big(`-${BIG}`)));
  // Python compares an int with a float exactly.
  const power = big(String(2n ** 60n));
  assert.ok(pyEq(power, new PyFloat(2 ** 60)) && pyEq(new PyFloat(2 ** 60), power));
  assert.ok(!pyEq(big("9007199254740993"), new PyFloat(2 ** 53)));
  assert.ok(pyEq(big("9007199254740992"), new PyFloat(2 ** 53)));
  const others: (PyJson | undefined)[] = [
    9007199254740991,
    -9007199254740991,
    true,
    BIG,
    null,
    undefined,
    new PyFloat(Number.NaN),
    new PyFloat(Number.POSITIVE_INFINITY),
    new PyFloat(1.5),
  ];
  for (const [index, other] of others.entries()) {
    assert.equal(pyEq(big(), other), false, `other ${index}`);
    assert.equal(pyEq(other, big()), false, `other ${index}`);
  }
  assert.ok(sameItem(exact(`[${BIG}]`), exact(`[${BIG}]`)));
  assert.ok(!sameItem(exact(`[${BIG}]`), exact(`[1${BIG}]`)));
  assert.ok(seenIn(big(), ["x", big()]));
  assert.ok(!seenIn(big(), [BIG]));
});

void test("a big int removal reason names its type as Python's TypeError does (B6m)", () => {
  const typeError = (action: () => unknown, message: string) =>
    assert.throws(
      action,
      (error: unknown) => error instanceof PyTypeError && error.message === message,
    );
  typeError(
    () => removedFromQueue({ adapter: "github" }, big(), null),
    'can only concatenate str (not "int") to str',
  );
  typeError(
    () => removedFromQueue({ adapter: "/opt/adapter" }, big(), null),
    "unsupported operand type(s) for +=: 'int' and 'str'",
  );
});

void test("the core's range cannot hold a big int, so its read defers (B6m)", () => {
  const fields = '"repo": "r", "target": "o/r#1", "base": "b", "base_ref": "main", "head": "h"';
  for (const extra of [
    `"draft": ${BIG}`,
    `"checks": [{"name": "ci", "id": ${BIG}}]`,
    `"linked_issues": [${BIG}]`,
  ]) {
    const read = exact(`{${fields}, ${extra}}`) as PyObject;
    assert.throws(() => rangeOf(read), Defer, extra);
  }
  const small = exact(`{${fields}, "checks": [{"name": "ci", "id": 7}]}`) as PyObject;
  assert.deepEqual(rangeOf(small)["checks"], [{ name: "ci", id: 7 }]);
});
