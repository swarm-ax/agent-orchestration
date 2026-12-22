// The seeded F16 operations ci-report.process.test.ts runs on both sides: CI reports over odd check
// lists, `--forge-state` files that are missing, unreadable or wrong, landing advisories against a
// cache that later operations in the same directory reuse, and GitHub check rollups with a cache.
import type { CiOp } from "./ci-report-harness.process.test.ts";
import { b64, dumps, generator } from "./gh-harness.process.test.ts";
import type { Gen } from "./gh-harness.process.test.ts";
import { PyFloat } from "./py-json.ts";

const SHA = { a: "a".repeat(40), b: "b".repeat(40) };
const REFS = ["github.com/o/r#12", "gitlab.com/g/p#3", "o/it's#4"];
const NAMES = ["lint", "build", "test (3.12)", "a\u2014b", "lint", "build", "deploy"];
const ODD_NAMES = ["", "  ", "x\ty", 5, null, "\u2028"];
const STATUSES = ["success", "failure", "error", "cancelled", "timed_out", "neutral", "passed"];
const MORE_STATUSES = ["failed", "skipped", "pending", "PASSED", "Failure", "queued", ""];
const ODD_STATUSES = [null, 3, new PyFloat(1.5), [1, "a"], { k: "v" }, true];
// Texts Python's Unicode tables decide: a check holds one in about one op in fifty, so they defer.
const UNICODE = [
  ["caf\u00e9", "success"],
  ["lint", "\u017fuccess"],
  ["lint", "\u00e9"],
] as const;
const REQUIRED = [true, false, true, false, null, 1, 0, "yes", new PyFloat(1), [], { a: null }];

type Json = unknown;

function check(gen: Gen): Json {
  const roll = gen.next();
  if (roll < 0.04) return gen.pick(["x", 3, null, []]);
  if (roll < 0.045) {
    const [name, status] = gen.pick(UNICODE);
    return { name, status };
  }
  const entry: Record<string, Json> = {};
  const name = gen.next() < 0.12 ? gen.pick(ODD_NAMES) : gen.pick(NAMES);
  if (gen.next() < 0.97) entry["name"] = name;
  const status =
    gen.next() < 0.6
      ? gen.pick(STATUSES)
      : gen.next() < 0.8
        ? gen.pick(MORE_STATUSES)
        : gen.pick(ODD_STATUSES);
  if (gen.next() < 0.95) entry["status"] = status;
  if (gen.next() < 0.6) entry["required"] = gen.pick(REQUIRED);
  return entry;
}

const checks = (gen: Gen): Json[] =>
  Array.from({ length: Math.floor(gen.next() * 6) }, () => check(gen));

/** A forge state: mostly a dict with a checks list, sometimes not. */
function state(gen: Gen, fields: { head: Json; target: Json }, draft = true): Json {
  const value: Record<string, Json> = {};
  if (gen.next() < 0.97) value["head"] = fields.head;
  if (gen.next() < 0.97) value["target"] = fields.target;
  if (gen.next() < 0.9) value["checks"] = checks(gen);
  else if (gen.next() < 0.8) value["checks"] = gen.pick([{}, "x", null, 3]);
  if (gen.next() < 0.8) value["draft"] = draft ? true : gen.pick([true, false, 1, "true"]);
  return value;
}

function reportOp(gen: Gen, dir: string): CiOp {
  const [draftSkipsOnly, landingAdvisory] = gen.pick([
    [false, false],
    [false, false],
    [true, false],
    [false, true],
    [false, true],
    [true, true],
  ] as const);
  const value = state(gen, { head: gen.pick([SHA.a, SHA.b]), target: REFS[0] }, false);
  return {
    dir,
    kind: "report",
    state: dumps(value),
    draftSkipsOnly,
    landingAdvisory,
  };
}

/** A `--forge-state` file and the reviewed ref and head the review compares it with. */
function reviewOps(gen: Gen, dir: string): CiOp[] {
  const ref = gen.next() < 0.97 ? gen.pick(REFS) : "r\u00e9f#1";
  const head = gen.pick([SHA.a, SHA.a, SHA.a, SHA.a, null, ""]);
  const setup = (...args: string[]): CiOp => ({ dir, kind: "setup", args });
  const fields = {
    head: gen.pick([head ?? SHA.a, head ?? SHA.a, head ?? SHA.a, SHA.b, 5, null]),
    target: gen.pick([ref, ref, ref, ref, REFS[1], 7, new PyFloat(2)]),
  };
  const content = gen.pick([
    dumps(state(gen, fields)),
    dumps(state(gen, fields)),
    dumps(state(gen, fields)),
    dumps(state(gen, fields)),
    dumps(state(gen, fields)),
    dumps(gen.pick([[], 3, "x", null])),
    gen.pick(["{", "[1,]", ""]),
  ]);
  const ops: CiOp[] = [];
  const path = gen.pick([
    "fs.json",
    "fs.json",
    "fs.json",
    "fs.json",
    "~/fs.json",
    "missing.json",
    "d",
    "bad.json",
    "deny.json",
    "",
    null,
  ]);
  const user = gen.next() < 0.03 ? "~nobody/fs.json" : path;
  ops.push(setup("raw", "fs.json", b64(content)));
  if (path === "d") ops.push(setup("mkdir", "d"));
  if (path === "bad.json") ops.push(setup("raw", "bad.json", b64(Buffer.from([0x7b, 0xff]))));
  if (path === "deny.json")
    ops.push(setup("raw", "deny.json", b64("{}")), setup("chmod", path, "0"));
  ops.push({ dir, kind: "review", path: user, ref, head });
  // The tree check reads every file back.
  if (path === "deny.json") ops.push(setup("chmod", path, String(0o600)));
  return ops;
}

const LEDGERS = ["led/ledger.jsonl", "led/ledger.jsonl", "link/ledger.jsonl", "ro/ledger.jsonl"];
const LIMITS = [null, null, null, "1", "2", "0", "-3", "x", " 2 ", "1_0", "3"];
const CACHES = [
  null,
  null,
  null,
  "[]",
  '["x", 1, "x"]',
  '{"a": 1}',
  "{",
  "NaN",
  "dir",
  '["deadbeef"]',
];

/** Landing advisories against one cache directory, then more calls that reuse its cache. */
function landingOps(gen: Gen, dir: string): CiOp[] {
  const setup = (...args: string[]): CiOp => ({ dir, kind: "setup", args });
  const ops = [setup("mkdir", "led"), setup("mkdir", "ro"), setup("symlink", "led", "link")];
  const ledger = gen.pick(LEDGERS);
  const cache = gen.pick(CACHES);
  const cachePath = `${ledger.startsWith("ro/") ? "ro" : "led"}/ledger.jsonl.ci-advisories.json`;
  if (cache === "dir") ops.push(setup("mkdir", cachePath));
  else if (cache !== null) ops.push(setup("raw", cachePath, b64(cache)));
  if (ledger.startsWith("ro/")) ops.push(setup("chmod", "ro", String(0o500)));
  const target = gen.pick(REFS);
  const calls = 1 + Math.floor(gen.next() * 3);
  let previous = "";
  for (let index = 0; index < calls; index++) {
    // A repeated state meets its own advisories in the cache: no write, and only `--full` prints.
    const fresh = dumps(state(gen, { head: gen.pick([SHA.a, SHA.a, SHA.b]), target }));
    previous = previous !== "" && gen.next() < 0.5 ? previous : fresh;
    ops.push({
      dir,
      kind: "landing",
      ledger: gen.next() < 0.8 ? ledger : gen.pick(LEDGERS),
      state: previous,
      limit: gen.pick(LIMITS),
      full: gen.next() < 0.3,
      lock: gen.next() < 0.08 ? "lock busy" : null,
    });
  }
  return ops;
}

/** One GitHub rollup: a normalized check list, or no checks and why. */
function evidence(gen: Gen): [Json, string | null] {
  if (gen.next() < 0.25) return [[], gen.pick(["gh exit 1", "stale head " + SHA.b, ""])];
  const names = [
    ...new Set(Array.from({ length: Math.floor(gen.next() * 4) }, () => gen.pick(NAMES))),
  ];
  const rollup = names.sort().map((name) => {
    const entry: Record<string, Json> = {
      name,
      status: gen.pick(["passed", "failed", "skipped", "pending"]),
    };
    if (gen.next() < 0.6) entry["required"] = gen.next() < 0.5;
    return entry;
  });
  return [rollup, null];
}

function githubOp(gen: Gen, dir: string): CiOp {
  const item: [string, string] = gen.pick([
    ["github.com/o/r", "12"],
    ["github.com/o/r", "13"],
  ]);
  const head = gen.pick([SHA.a, SHA.b]);
  const [old] = evidence(gen);
  const cached = gen.pick([
    null,
    null,
    [item, head, old],
    [item, head, null],
    [item, head === SHA.a ? SHA.b : SHA.a, old],
    [["github.com/o/r", item[1] === "12" ? "13" : "12"], head, old],
    [["github.com/o/other", item[1]], head, old],
  ] as const);
  const value: Record<string, Json> = { target: `${item[0]}#${item[1]}`, head };
  if (gen.next() < 0.5) value["checks"] = gen.pick([[], [{ name: "old", status: "passed" }]]);
  return {
    dir,
    kind: "github",
    item,
    state: dumps(value),
    cached,
    evidence: evidence(gen),
    deadline: gen.pick([null, 12.5]),
  };
}

/** `count` operation groups from `seed`, each in its own directory. */
export function operations(seed: number, count: number): CiOp[] {
  const gen = generator(seed);
  const ops: CiOp[] = [];
  for (let index = 0; index < count; index++) {
    const dir = `op${index}`;
    const roll = gen.next();
    if (roll < 0.35) ops.push(reportOp(gen, dir));
    else if (roll < 0.6) ops.push(...reviewOps(gen, dir));
    else if (roll < 0.85) ops.push(...landingOps(gen, dir));
    else ops.push(githubOp(gen, dir));
  }
  return ops;
}
