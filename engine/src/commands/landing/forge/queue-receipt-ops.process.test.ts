// The seeded F11 operations queue-receipt.process.test.ts runs on both sides: GitHub queues with
// and without a previous attempt marker, executable queues with and without an attempt file, and
// the status recovery alone, over receipts beside links, in read-only or missing directories.
import { b64, generator } from "./gh-harness.process.test.ts";
import type { Gen } from "./gh-harness.process.test.ts";
import type { Prepare, QueueOp, Step } from "./queue-receipt-harness.process.test.ts";
import { RARE_NAME } from "./unicode-checks-harness.process.test.ts";

const SHA = { a: "a".repeat(40), b: "b".repeat(40), c: "c".repeat(40) };
const TARGETS = ["github.com/o/r#12", "gitlab.com/g/p#3", "o/r#x"];
const RECEIPTS = [
  "receipt.json",
  "sub/receipt.json",
  "~/r.json",
  "link/receipt.json",
  "ro/r.json",
  "missing/receipt.json",
];
const json = (value: unknown): string => JSON.stringify(value);

/** Checks whose name or status is not ASCII: Latin and Cyrillic names the port reads, a rare name
 * whose printability Python's Unicode version decides, which it defers on, and statuses whose
 * casefold Python never matches. */
const UNICODE_CHECKS: unknown[][] = [
  [{ name: "Compilaci\u00f3n", required: true, status: "pending" }],
  [{ name: "Compilaci\u00f3n", required: true, status: "success" }],
  [{ name: "\u0421\u0431\u043e\u0440\u043a\u0430", required: true, status: "pending" }],
  [{ name: RARE_NAME, required: true, status: "pending" }],
  [{ name: "ci", required: true, status: "P\u00c9NDING" }],
  [{ name: "na\u00efve", required: true, status: "fa\u0131led" }],
];

function range(gen: Gen, target: string): Record<string, unknown> {
  const value = {
    target,
    base_ref: gen.pick(["main", "release/1.0"]),
    head: gen.pick([SHA.a, SHA.b]),
    base: SHA.c,
    checks:
      gen.next() < 0.04
        ? gen.pick(UNICODE_CHECKS)
        : gen.pick<unknown[]>([
            [],
            [],
            [{ name: "ci", required: true, status: "pending" }],
            [{ name: "lint", required: true, status: "failure" }],
            [
              { name: "opt", required: false, status: "pending" },
              { name: "ok", required: true, status: "success" },
            ],
          ]),
  };
  const drop = gen.next() < 0.05 ? gen.pick(["base", "head", "base_ref", "target"]) : "";
  return Object.fromEntries(Object.entries(value).filter(([key]) => key !== drop));
}

function argv(gen: Gen, adapter: string, target: string, receipt: string): string[] {
  const maybe = (odds: number, flag: string) => (gen.next() < odds ? [flag] : []);
  return [
    ...maybe(0.2, "--harness=claude"),
    "land-check",
    `--ref=${gen.pick([target, "github.com/o/r#12"])}`,
    `--risk=${gen.pick(["low", "medium", "high"])}`,
    `--adapter=${adapter}`,
    `--target=${target}`,
    `--receipt=${receipt}`,
    ...maybe(0.4, "--ledger=led/ledger.jsonl"),
    ...maybe(0.3, `--repo=${gen.pick([".", "./"])}`),
    ...maybe(0.4, `--base=${SHA.c}`),
    ...maybe(0.2, `--head=${SHA.a}`),
    ...maybe(0.2, "--operation=merge"),
    ...(adapter === "github"
      ? []
      : maybe(0.25, `--queue-confirmation=${gen.pick(["pending", "not-admitted"])}`)),
  ];
}

const options = (gen: Gen): QueueOp["options"] => ({
  regime: gen.pick(["auto", "auto", "in-queue", "before-enqueue"]),
  merged: gen.pick([null, null, null, true, ""]),
  reviewed: gen.pick([SHA.c, SHA.c, null, ""]),
  repoDir: gen.pick(["/repo", "/repo", null, ""]),
  blob: gen.pick(["blob1", null]),
  before: gen.next() < 0.8,
});

const decision = (gen: Gen, target: string): string =>
  json({
    version: 1,
    decision: "land",
    queue: true,
    target,
    head: SHA.a,
    note: gen.pick(["ok", "café", "☃"]),
  });

/** The receipt file a path names, relative to the operation's directory (HOME is that directory). */
// `ro/r.json` links to `sub/receipt.json` from a read-only directory: the receipt reads, and the
// attempt beside its real path writes, but saving the receipt (a replace in `ro`) fails.
const receiptFile = (receipt: string): string | null =>
  receipt.startsWith("missing/")
    ? null
    : receipt === "ro/r.json"
      ? "sub/receipt.json"
      : receipt.replace("~/", "");

function setup(
  gen: Gen,
  files: Prepare["files"],
  marker: string | null,
  attempt: string | null,
): Prepare {
  const modes: [string, number][] = [["ro", 0o500]];
  if (gen.next() < 0.12) modes.push(["sub", 0o500]);
  if (gen.next() < 0.1) modes.push(["led", 0o500]);
  const links: [string, string][] = [
    ["sub", "link"],
    ["../sub/receipt.json", "ro/r.json"],
  ];
  return { dirs: ["sub", "led", "ro"], files, links, marker, attempt, modes };
}

const before = (gen: Gen): Step => (gen.next() < 0.15 ? { raise: ["Hold", "ledger recheck"] } : {});

const GITHUB_STATUS: readonly Step[] = [
  { return: { status: "pending", enqueued_at: "2026-12-22T00:00:00Z" } },
  { return: { status: "pending", enqueued_at: "", range_changed: false } },
  { return: { status: "pending", range_changed: true } },
  { return: { status: "pending", range_changed: true, sha: SHA.a } },
  { return: { status: "pending", range_changed: 1 } },
  { return: { status: "merged", sha: SHA.a } },
  { return: { status: "merged", sha: "A".repeat(40) } },
  { return: { status: "merged" } },
  { return: { status: "removed", reason: "gone" } },
  { return: null },
  { return: [] },
  { raise: ["ValueError", "status down"] },
  { raise: ["QueueOutcomeUnknown", "lost"] },
  { raise: ["OSError", "io"] },
];

const EXECUTABLE_STATUS: readonly Step[] = [
  { return: { status: "pending" } },
  { return: { status: "merged", sha: SHA.a } },
  { return: { status: "merged", sha: "short" } },
  { return: { status: "removed", reason: "gone" } },
  { return: { status: "removed", reason: " " } },
  { return: { status: "not admitted" } },
  { return: { status: "pending", head: SHA.b } },
  { return: { status: "pending", base_ref: "other" } },
  { return: { status: "weird" } },
  { raise: ["ValueError", "status down"] },
];

const failing = <T extends readonly [string, string]>(gen: Gen, odds: number, errors: T[]) =>
  gen.next() < odds ? { raise: gen.pick(errors) } : undefined;

function githubQueue(gen: Gen): Step {
  const raise = failing(gen, 0.35, [
    ["UnknownRequiredChecks", "checks unknown"],
    ["QueueOutcomeUnknown", "lost response"],
    ["ValueError", "rejected"],
    ["LandingRetry", "moved"],
    ["Hold", "adapter hold"],
    ["OSError", "io"],
  ] as const);
  return {
    ...(gen.next() < 0.6 ? { verify: [gen.pick([SHA.c, SHA.a]), gen.pick(["blob1", null])] } : {}),
    mutate: gen.next() < 0.85,
    ...(raise ?? { return: gen.pick(["2026-12-22T00:00:00Z", null, "", 0]) }),
  };
}

function githubOp(gen: Gen): QueueOp {
  const target = gen.pick(TARGETS);
  const receipt = gen.pick(RECEIPTS);
  const current = range(gen, target);
  const state = gen.pick([
    null,
    null,
    null,
    null,
    "pending",
    "pending",
    "admitted",
    "done",
    "{",
    "dir",
  ]);
  const marker =
    state === null || state === "dir" ? state : b64(state === "{" ? state : json({ state }));
  const known = state === "pending" || state === "admitted";
  return {
    kind: "github",
    argv: argv(gen, "github", target, receipt),
    current: json(current),
    live: json(gen.next() < 0.7 ? current : range(gen, target)),
    saved: "null",
    decision: decision(gen, target),
    attestation: gen.pick([null, { sig: "s" }]),
    land: gen.pick(["make land", "", null, "  a\tb "]),
    confirmation: null,
    options: options(gen),
    ...setup(gen, [], marker, null),
    script: {
      forge: [known ? gen.pick(GITHUB_STATUS) : githubQueue(gen)],
      invariant: [
        {
          return: gen.pick([
            [true, ""],
            [false, "base moved"],
          ]),
        },
      ],
      before: [before(gen)],
    },
  };
}

function executableOp(gen: Gen): QueueOp {
  // A removed attempt beside a valid receipt whose live read names checks that are not ASCII:
  // Python removes the attempt before that read, the port once the read and its checks end
  // without a Defer.
  const removed = gen.next() < 0.12;
  const target = gen.pick(TARGETS);
  const receipt = removed ? gen.pick(["receipt.json", "sub/receipt.json"]) : gen.pick(RECEIPTS);
  const current = range(gen, target);
  const saved = json({ version: 1, decision: "land", queue: true, target, head: SHA.a, n: 1 });
  const savedText = removed
    ? saved
    : gen.pick([saved, saved, saved, '{"version": 1, "n": NaN}', "[]"]);
  // A receipt Python cannot decode defers (its version words the error), so one kind per op.
  const undecodable = gen.pick(["{", "\xff"]);
  const content = removed
    ? saved
    : gen.pick([
        savedText,
        savedText,
        savedText,
        savedText.replace('"n": 1', '"n": 1.0'),
        savedText.replace('"n": 1', '"n": true'),
        json({ version: 1, head: SHA.b }),
        "[]",
        undecodable,
        "dir",
        "missing",
      ]);
  const file = receiptFile(receipt);
  const bytes = content === "dir" ? "dir" : b64(content === "\xff" ? Buffer.from([0xff]) : content);
  const attempt = removed
    ? gen.pick([b64("queue\n"), b64("queue\n"), "dir"])
    : gen.pick([null, null, null, b64("queue\n"), b64("queue\n"), "dir"]);
  const raise = failing(gen, 0.35, [
    ["QueueOutcomeUnknown", "lost response"],
    ["LandingRetry", "moved"],
    ["ValueError", "rejected"],
    ["OSError", "io"],
    ["Hold", "adapter hold"],
  ] as const);
  return {
    kind: "executable",
    argv: argv(gen, gen.pick(["/opt/adapter", "./adapter"]), target, receipt),
    current: json(current),
    live: json(range(gen, target)),
    saved: savedText,
    decision: decision(gen, target),
    attestation: gen.pick([null, { sig: "s" }]),
    land: null,
    confirmation: null,
    options: options(gen),
    ...setup(gen, file === null || content === "missing" ? [] : [[file, bytes]], null, attempt),
    script: {
      forge: [
        ...(attempt === null
          ? []
          : [
              removed
                ? { return: { status: "removed", reason: "gone" } }
                : gen.pick(EXECUTABLE_STATUS),
            ]),
        removed
          ? { return: { ...range(gen, target), checks: gen.pick(UNICODE_CHECKS) } }
          : gen.next() < 0.1
            ? { raise: ["ValueError", "read failed"] }
            : { return: range(gen, target) },
        raise ?? { return: gen.pick([null, "x"]) },
      ],
      range: [
        removed
          ? {}
          : gen.pick<Step>([
              {},
              {},
              { return: range(gen, target) },
              { raise: ["LandingRetry", "range moved"] },
            ]),
      ],
      validate: [gen.next() < 0.1 ? { raise: ["ValueError", "effect denied"] } : {}],
      before: [before(gen)],
    },
  };
}

function recoverOp(gen: Gen): QueueOp {
  const target = gen.pick(TARGETS);
  const adapter = gen.pick(["github", "/opt/adapter"]);
  return {
    kind: "recover",
    argv: argv(gen, adapter, target, "receipt.json"),
    current: json(range(gen, target)),
    live: "{}",
    saved: "null",
    decision: "{}",
    attestation: null,
    land: null,
    confirmation: gen.pick(["pending", "not-admitted", "", null, "a-b-c"]),
    options: options(gen),
    dirs: [],
    files: [],
    links: [],
    marker: null,
    attempt: null,
    modes: [],
    script: { forge: [gen.pick([...EXECUTABLE_STATUS, ...GITHUB_STATUS])] },
  };
}

/** `count` operations from `seed`: two GitHub and two executable queues to each recovery. */
export function operations(seed: number, count: number): QueueOp[] {
  const gen = generator(seed);
  const builders = [githubOp, githubOp, executableOp, executableOp, recoverOp];
  return Array.from({ length: count }, () => gen.pick(builders)(gen));
}
