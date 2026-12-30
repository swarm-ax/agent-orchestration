// Self-test of the linear-work tripwire: synthetic shapes built from counted reads and searches pass
// while they grow at most like n log n and fail from n^1.5 on, with or without a fixed cost per call.
// The counts are exact, so each verdict is the same on every machine and under any load.
import assert from "node:assert/strict";
import { test } from "node:test";

import { pythonRegex } from "../../parity/regex.ts";
import { checkDivergence, checkFinalReview } from "./entry.ts";
import { Defer } from "./report-text.ts";
import { RATIO, assertLinear, counted, work } from "./work.process.test.ts";
import type { Shape } from "./work.process.test.ts";

const n = 1 << 14;
/** 0 to m - 1, built with `push`, which the counter never wraps, so each shape picks what counts. */
function items(m: number): number[] {
  const list: number[] = [];
  for (let at = 0; at < m; at++) list.push(at);
  return list;
}
/** `count` counted passes over m items. */
function passes(m: number, count: number): number {
  const list = counted(items(m));
  let total = 0;
  for (let pass = 0; pass < count; pass++) for (const item of list) total += item;
  return total;
}
// A fixed cost: one search of a million items, however small m is.
const million = items(1_000_000);
/** A shape whose call at size m runs `cost(m)`, plus the fixed cost when `fixed` is set. */
const shape = (name: string, cost: (m: number) => unknown, fixed = false, floor = 1): Shape => [
  name,
  (m) => () => {
    cost(m);
    if (fixed) million.indexOf(-1);
  },
  n,
  floor,
];
const linear = (m: number) => passes(m, 1);
/** A search of all m items for every item: n^2. */
function quadratic(m: number): void {
  const list = items(m);
  for (const item of counted(list)) list.indexOf(-1 - item);
}
/** n^2 through code that catches every error. */
function stubborn(m: number): void {
  const list = items(m);
  for (let at = 0; at < m; at++)
    try {
      list.indexOf(-1 - at);
    } catch {
      // Go on, as code with a broad catch would.
    }
}
/** A hand search, for every 10th key, of a copy of a map's keys: n^2 through a derived copy. */
const copied = (copy: (keys: MapIterator<number>) => readonly number[]) => (m: number) => {
  const targets = new Map(items(m).map((item) => [item, item]));
  const ids = copy(targets.keys());
  for (let at = 0; at < m; at += 10) {
    let j = 0;
    while (j < ids.length && ids[j] !== at) j++;
    targets.get(ids[j] ?? -1);
  }
};
/** Linear work plus a search up to the item on every k-th item: n^2/(2k) next to linear work. */
const strided = (k: number) => (m: number) => {
  const list = items(m);
  for (const item of counted(list)) if (item % k === 0) list.indexOf(item);
};

void test("the tripwire passes linear and n log n work, with or without a fixed cost", () => {
  for (const passing of [
    shape("linear", linear),
    shape("n log n", (m) => passes(m, Math.log2(m))),
    shape("linear + a fixed search of a million items", linear, true),
    shape("constant", () => undefined, true, 0),
  ])
    assert.doesNotThrow(() => assertLinear([passing]), passing[0]);
});

void test("the tripwire fails n^1.5, n^2 and a search on every 16th or 48th item", () => {
  for (const failing of [
    shape("n^1.5", (m) => passes(m, Math.sqrt(m))),
    shape("n^2", quadratic),
    shape("n^2 on every 16th item", strided(16)),
    shape("n^2 on every 48th item", strided(48)),
    shape("n^2 + a fixed search of a million items", quadratic, true),
    shape("n^2 that catches every error", stubborn),
    shape("n^2 over a copy of the map keys", copied(Array.from)),
    shape("a loop the counters cannot see", (m) => new Uint8Array(m).forEach(() => undefined)),
  ])
    assert.throws(() => assertLinear([failing]), { name: "AssertionError" }, failing[0]);
});

/** An array of m holes. */
function holey(m: number): unknown[] {
  const list: unknown[] = [];
  list.length = m;
  return list;
}
/** Calls that return less than they scan: m/10 of them is n^2 work, however little they return. */
const scans: readonly (readonly [name: string, make: (m: number) => () => unknown])[] = [
  [
    "a join of empty strings",
    (m) => {
      const parts = Array.from({ length: m }, () => "");
      return () => parts.join("");
    },
  ],
  [
    "a splice that empties a holey array",
    (m) => {
      const list = holey(0);
      return () => {
        list.length = m;
        return list.splice(0);
      };
    },
  ],
  [
    "some over holes",
    (m) => {
      const holes = holey(m);
      return () => holes.some((hole) => hole !== undefined);
    },
  ],
  [
    "forEach over holes",
    (m) => {
      const holes = holey(m);
      return () => {
        holes.forEach(() => undefined);
      };
    },
  ],
  [
    "map over holes",
    (m) => {
      const holes = holey(m);
      return () => holes.map((hole) => hole);
    },
  ],
  [
    "a flatMap to a holey array",
    (m) => {
      const holes = holey(m);
      return () => [0].flatMap(() => holes);
    },
  ],
  [
    "Object.keys of a holey array",
    (m) => {
      const holes = holey(m);
      return () => Object.keys(holes);
    },
  ],
];
/** A shape that builds the input of size m once and calls on it `times(m)` times. */
const repeated = ([name, make]: (typeof scans)[number], times: (m: number) => number): Shape => [
  name,
  (m) => {
    const call = make(m);
    return () => {
      linear(m);
      for (let at = 0; at < times(m); at++) call();
    };
  },
  n,
];
const byCount = (error: unknown) =>
  error instanceof assert.AssertionError &&
  (error.message.includes(" grew ") || error.message.includes(": over "));

void test("a join of mostly empty strings on every item fails by count", () => {
  // The r3 reviewer's shape: each join scans n items to build one character.
  const join: Shape = [
    "join",
    (m) => {
      const a = Array.from({ length: m }, () => "");
      a[m - 1] = "x";
      return () => {
        for (let j = 0; j < m; j++) a.join("");
      };
    },
    n,
  ];
  assert.throws(() => assertLinear([join]), byCount);
});

void test("each counted primitive is charged what it scans, not only what it returns", () => {
  for (const scan of scans) {
    assert.doesNotThrow(() => assertLinear([repeated(scan, () => 1)]), scan[0]);
    assert.throws(() => assertLinear([repeated(scan, (m) => m / 10)]), byCount, scan[0]);
  }
});

void test("the counted work of a call is exact and repeats on every run", () => {
  const call = () => strided(48)(n);
  const counts = Array.from({ length: 3 }, () => work(call).units);
  assert.deepEqual(counts, [counts[0], counts[0], counts[0]]);
  const growth = (k: number) =>
    (work(() => strided(k)(n)).units - work(() => strided(k)(n / 256)).units) /
    (work(() => strided(k)(n / 4)).units - work(() => strided(k)(n / 256)).units);
  // Both strides grow far past the limit (about 15x), where CPU time saw 11.8x for k = 48.
  for (const k of [16, 48]) assert.ok(growth(k) > 2 * RATIO, `stride ${k}: ${growth(k)}`);
});

void test("a call over its budget stops, even through code that catches every error", () => {
  for (const cost of [quadratic, stubborn]) {
    const { units, stopped } = work(() => cost(n), 10_000);
    assert.ok(stopped && units <= 10_000 + n, `${cost.name}: ${units} units`);
  }
});

void test("only the CPU guard sees backtracking inside one regular expression call", () => {
  // a+b over m letters a backtracks m^2/2 steps inside the engine; the counters see one repeat.
  const pattern = pythonRegex("a+b");
  const backtracking: Shape = [
    "backtracking",
    (m) => {
      const text = "a".repeat(m);
      return () => pattern.test(text);
    },
    1 << 15,
    0,
  ];
  assert.throws(
    () => assertLinear([backtracking], { capMs: 50 }),
    (error: unknown) => error instanceof assert.AssertionError && error.message.includes("of CPU"),
  );
});

void test("a search from past either end never counts negative work", () => {
  const list = counted(items(64));
  const base = work(() => list.indexOf(-1)).units;
  for (const search of [
    () => [1].indexOf(2, 100),
    () => [1].includes(2, 100),
    () => [1, 2, 3].indexOf(9, -100),
    () => [1, 2, 3].indexOf(9, Infinity),
    () => "abc".indexOf("z", 100),
    () => "abc".includes("z", -5),
    () => new Uint8Array(4).indexOf(9, 100),
    () => Buffer.from("abcd").indexOf("z", 100),
    () => Buffer.from("abcd").includes("z", -100),
  ]) {
    assert.ok(work(search).units >= 0, String(search));
    assert.ok(work(() => [list.indexOf(-1), search()]).units >= base, String(search));
  }
});

/** A proxy over `target` that counts every trap it runs. */
function watched(target: object): { readonly proxy: object; readonly traps: () => number } {
  let traps = 0;
  const count = <T>(value: T): T => {
    traps++;
    return value;
  };
  const proxy = new Proxy(target, {
    get: (inner, key, receiver) => count(Reflect.get(inner, key, receiver) as unknown),
    has: (inner, key) => count(Reflect.has(inner, key)),
    ownKeys: (inner) => count(Reflect.ownKeys(inner)),
    getOwnPropertyDescriptor: (inner, key) => count(Reflect.getOwnPropertyDescriptor(inner, key)),
  });
  return { proxy, traps: () => traps };
}

void test("a counted call runs the traps of what it reads once, as an uncounted call does", () => {
  // r3e F12: working out a charge must not run the receiver's code again.
  const calls: readonly (readonly [name: string, call: (proxy: object) => unknown])[] = [
    ["Object.keys", (proxy) => Object.keys(proxy)],
    ["Object.entries", (proxy) => Object.entries(proxy)],
    ["includes", (proxy) => Array.prototype.includes.call(proxy, -1)],
    ["indexOf", (proxy) => Array.prototype.indexOf.call(proxy, -1)],
    ["lastIndexOf", (proxy) => Array.prototype.lastIndexOf.call(proxy, -1)],
    ["join", (proxy) => Array.prototype.join.call(proxy, ",")],
    ["map", (proxy) => Array.prototype.map.call(proxy, (item: unknown) => item)],
    ["some", (proxy) => Array.prototype.some.call(proxy, (item: unknown) => item === -1)],
  ];
  for (const [name, call] of calls) {
    const [outside, inside] = [watched(items(8)), watched(items(8))];
    call(outside.proxy);
    work(() => call(inside.proxy));
    assert.equal(inside.traps(), outside.traps(), name);
  }
  // The r3e reviewer's case: a key list that fails the second time it is read.
  let listed = 0;
  const once = new Proxy(
    { a: 1 },
    {
      ownKeys(inner) {
        listed++;
        if (listed > 1) throw new Error("listed twice");
        return Reflect.ownKeys(inner);
      },
    },
  );
  assert.doesNotThrow(() => work(() => Object.keys(once)));
});

void test("a call over a bounded range is charged the range it visits", () => {
  // r3e F14: each of these visits a few items of a long array or string.
  const m = 1 << 16;
  const list = items(m);
  const nan = [Number.NaN, ...list];
  const text = "a".repeat(m);
  const csv = "a,".repeat(m);
  for (const [name, call] of [
    ["a splice of one item", () => list.splice(m / 2, 1, 0)],
    ["a lastIndexOf from the start", () => list.lastIndexOf(-1, 0)],
    ["an includes of NaN at the start", () => nan.includes(Number.NaN)],
    ["a split with a limit of one", () => csv.split(",", 1)],
    ["a replace of the first character", () => text.replace("a", "b")],
    ["a slice of a long string", () => text.slice(1)],
    ["an indexOf that hits the first item", () => list.indexOf(0)],
    ["a string includes that hits the first character", () => text.includes("a")],
    ["a some that stops at the first item", () => list.some((item) => item === 0)],
  ] as const) {
    const { units } = work(call);
    assert.ok(units <= 16, `${name}: ${units} units`);
  }
});

void test("a call that throws is charged what it visited first", () => {
  // r3e F11: each call scans m items or holes before its callback or conversion throws.
  const m = 1 << 16;
  const text = `${"a".repeat(m - 1)}z`;
  const parts: unknown[] = Array.from({ length: m }, () => "");
  parts[m - 1] = {
    toString: () => {
      throw new Error("no text");
    },
  };
  const holes = holey(m);
  holes[m - 1] = 1;
  for (const [name, call] of [
    ["a replace whose callback throws", () => text.replace("z", () => assert.fail("replaced"))],
    ["a join whose last item throws", () => parts.join("")],
    ["a forEach that throws after its holes", () => holes.forEach(() => assert.fail("visited"))],
  ] as const) {
    const { units } = work(() => {
      try {
        call();
      } catch {
        // Charged before the error left the call.
      }
    });
    assert.ok(units >= m - 1, `${name}: ${units} units`);
  }
});

void test("work refuses to nest", () => {
  // r3e F15: an inner call would reset the outer count.
  assert.throws(
    () => work(() => work(() => undefined)),
    (error: unknown) => error instanceof Error && error.message.includes("nest"),
  );
});

void test("a string lastIndexOf from NaN is charged the whole string", () => {
  // r3 final F17: from NaN, a string lastIndexOf starts at the end.
  const fromNaN: Shape = [
    "a lastIndexOf from NaN on every 16th item",
    (m) => {
      const text = "ab".repeat(m);
      return () => {
        linear(m);
        for (let at = 0; at < m; at += 16) text.lastIndexOf("!", Number.NaN);
      };
    },
    n,
  ];
  assert.throws(() => assertLinear([fromNaN]), byCount);
});

void test("an Array.from that throws is charged the callbacks it ran", () => {
  // r3 final F18: the map callback runs m times before the last one throws.
  const throwing: Shape = [
    "an Array.from that throws on its last item, on every 512th item",
    (m) => () => {
      linear(m);
      for (let at = 0; at < m; at += 512)
        try {
          Array.from({ length: m }, (_, k) => {
            if (k === m - 1) throw new RangeError("last");
            return k;
          });
        } catch {
          // Go on, as the mutant did.
        }
    },
    n,
  ];
  assert.throws(() => assertLinear([throwing]), byCount);
});

void test("a prefix or suffix longer than the string costs one unit", () => {
  // r3 final F19: startsWith and endsWith reject a needle that cannot fit by its length.
  const unfit: Shape = [
    "startsWith and endsWith with a needle of m characters on a string of one",
    (m) => {
      const long = "a".repeat(m);
      return () => {
        linear(m);
        for (let at = 0; at < m; at++) assert.ok(!" ".startsWith(long) && !" ".endsWith(long));
      };
    },
    n,
  ];
  assert.doesNotThrow(() => assertLinear([unfit]));
});

void test("a findLast is charged each callback it runs", () => {
  // B4d: recordPatch finds the last uncapped round with findLast.
  const searched: Shape = [
    "a findLast down to every 16th item",
    (m) => {
      const list = items(m);
      return () => {
        linear(m);
        for (let at = 0; at < m; at += 16) list.findLast((item) => item === at);
      };
    },
    n,
  ];
  assert.throws(() => assertLinear([searched]), byCount);
});

void test("the counter's own proxies pass the JSON guard while it counts only (#1521 r3 DN8)", () => {
  // asPython rejects a proxy; within `work` it walks a counted one as the values it forwards to.
  const row = { run_id: "r3", result: "findings", finding_classes: { security: 2 } };
  const answer = work(() => assert.deepEqual(checkDivergence(row, counted([row]), {}), {}));
  assert.equal(answer.stopped, false);
  assert.throws(() => work(() => checkDivergence(row, new Proxy([row], {}), {})), TypeError);
  assert.throws(() => checkDivergence(row, counted([row]), {}), TypeError);
});

void test("a shared value is walked once, and a cycle defers in 100 levels (#1521 final review)", () => {
  // Each level holds the one below twice: walked once each, 40 levels cost 40 walks, not 2**40.
  let shared: unknown = [];
  for (let level = 0; level < 40; level++) shared = [shared, { held: shared }];
  const row = counted({ result: "findings", note: shared, resolves: shared });
  assert.equal(work(() => checkDivergence(row, [], {}), 100_000).stopped, false);
  // A range the row and the decision hold is equal to itself without a walk of its items.
  const [final, decision] = [
    { run_id: "w1", base: shared },
    { worker_run: "w1", base: shared },
  ];
  const pinned = counted({ ...decision, decision: "final-review", head: "h" });
  const call = () => checkFinalReview(counted(final), pinned, null, String, String);
  assert.equal(work(call, 100_000).stopped, false);
  // A list that holds itself twice defers once it nests past 100 levels, not after 2**100 walks.
  const ring: unknown[] = [];
  ring.push(ring, ring);
  assert.throws(() => work(() => checkDivergence(counted({ note: ring }), [], {}), 100_000), Defer);
});

void test("a find is charged each callback it runs", () => {
  // B4e1: recordedRef finds the first transferred round with find.
  const searched: Shape = [
    "a find up to every 16th item",
    (m) => {
      const list = items(m);
      return () => {
        linear(m);
        for (let at = 0; at < m; at += 16) list.find((item) => item === at);
      };
    },
    n,
  ];
  assert.throws(() => assertLinear([searched]), byCount);
});
