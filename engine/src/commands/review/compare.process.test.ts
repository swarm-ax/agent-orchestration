// The shared differential comparator against a Python raise: a port raise must name the class
// Python raises (a Defer carries it as its cause), and a bare Defer or a native error never matches.
import assert, { AssertionError } from "node:assert/strict";
import { test } from "node:test";

import { PyOSError } from "../landing/forge/errors.ts";
import { PythonRaises } from "./entry.ts";
import { Defer } from "./report-text.ts";
import { compare } from "./turn-harness.process.test.ts";
import type { Op } from "./turn-harness.process.test.ts";

const body = String.raw`
def missing(key):
    return {}[key]

def unreadable(path):
    raise FileNotFoundError(path)

OPS = {"missing": missing, "unreadable": unreadable, "same": lambda value: value}
`;

// One raising op among enough returning ones that a single defer stays under the 2% defer budget.
const OPS: Op[] = [...Array.from({ length: 59 }, (_, at): Op => ["same", at]), ["missing", "x"]];

function missing(raise: () => never): void {
  compare(OPS, { missing: raise, same: (value) => value }, body, []);
}

void test("a port raise matches only the Python class it names", () => {
  missing(() => {
    throw new PythonRaises("missing x", "KeyError");
  });
  missing(() => {
    throw new Defer("missing x", { cause: new PythonRaises("missing x", "KeyError") });
  });
  assert.throws(
    () =>
      missing(() => {
        throw new PythonRaises("missing x");
      }),
    AssertionError,
  );
});

void test("a Defer without a cause or a native error never matches a Python raise", () => {
  for (const error of [new Defer("not ported"), new TypeError("x is undefined")])
    assert.throws(
      () =>
        missing(() => {
          throw error;
        }),
      AssertionError,
    );
});

void test("a ledger read error matches the OSError subclass Python raises", () => {
  const unreadable = () => {
    throw new PyOSError("denied");
  };
  compare([["unreadable", "/p"]], { unreadable }, body, []);
});
