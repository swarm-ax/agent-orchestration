// The shared differential comparator against a Python raise: a port raise must name the class
// Python raises (a Defer carries it as its cause), and a bare Defer or a native error never matches.
import assert, { AssertionError } from "node:assert/strict";
import { tmpdir } from "node:os";
import { test } from "node:test";

import { PyOSError } from "../landing/forge/errors.ts";
import { PythonRaises } from "./entry.ts";
import { Defer } from "./report-text.ts";
import { compare, root } from "./turn-harness.process.test.ts";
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

const raising = 'OPS = {"x": lambda value: {}["key"], "same": lambda value: value}\n';
const bare = () => {
  throw new Defer("bare");
};

void test("a bare Defer never matches a Python raise, even on inexact arguments (#1620 r1 F1)", () => {
  for (const value of [1.5, 2 ** 53, 1, "x"])
    assert.throws(() => compare([["x", value]], { x: bare }, raising, []), AssertionError);
  const keyed = () => {
    throw new Defer("missing key", { cause: new PythonRaises("missing key", "KeyError") });
  };
  for (const value of [1.5, 2 ** 53]) compare([["x", value]], { x: keyed }, raising, []);
  // Where Python returns, inexact arguments still let the port defer, uncounted.
  compare([["same", 1.5]], { same: bare }, raising, []);
});

void test("a native error reads as its class and first line, without a getter or a local path (#1620 r1 F4)", () => {
  const getter = Object.defineProperty(new Error("x"), "message", {
    get: () => {
      throw new Error("read");
    },
  });
  const located = new TypeError(`cannot open ${root}/ledger.jsonl\n    at a stack frame`);
  const scratch = new TypeError(`cannot open ${tmpdir()}/ledger.jsonl`);
  for (const error of [getter, located, scratch])
    assert.throws(
      () =>
        missing(() => {
          throw error;
        }),
      (raised: unknown) =>
        raised instanceof AssertionError &&
        !raised.message.includes(root) &&
        !raised.message.includes(tmpdir()) &&
        !raised.message.includes("stack frame"),
    );
});

void test("a native error whose constructor or descriptor read throws still mismatches (#1620 r2 F6)", () => {
  const constructed = Object.defineProperty(new TypeError("x"), "constructor", {
    get: () => {
      throw new Error("constructor");
    },
  });
  const described = new Proxy(new TypeError("x"), {
    getOwnPropertyDescriptor: () => {
      throw new Error("descriptor");
    },
  });
  for (const error of [constructed, described])
    assert.throws(
      () =>
        missing(() => {
          throw error;
        }),
      AssertionError,
    );
});
