// F11 against Python: `queue_with_github`, `queue_with_executable` and `_recover_queue_status`.
// A seeded run of 4,000 operations goes to the real Python functions and to the port, each in its
// own directory of an identical temp tree, with the collaborators scripted the same way on both
// sides; every outcome, printed line, collaborator call and the final tree must match.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

import { Defer } from "../../review/report-text.ts";
import type { LandArgs } from "../command.ts";
import type { ForgeItem } from "../forge-item.ts";
import {
  attemptPath,
  FailedRequiredChecks,
  githubMarkerPath,
  isDict,
  isList,
  JsonDecodeError,
  LandingRetry,
  nodeStateFiles,
  PendingRequiredChecks,
  PyFloat,
  pyJsonLoads,
  PyKeyError,
  PyOSError,
  PyTypeError,
  PyUnicodeError,
  PyValueError,
  QueueOutcomeUnknown,
  queueWithExecutable,
  queueWithGithub,
  recoverQueueStatus,
  UnknownRequiredChecks,
} from "./entry.ts";
import type { PyJson, PyObject, QueuePorts } from "./entry.ts";
import { b64, generator } from "./gh-harness.process.test.ts";
import type { Gen } from "./gh-harness.process.test.ts";
import { release, tree, untemp } from "./markers-harness.process.test.ts";
import { prepare, python } from "./queue-receipt-harness.process.test.ts";
import type { Fake, Prepare, QueueOp, Script, Step } from "./queue-receipt-harness.process.test.ts";

/** Any value as plain JSON, so both sides' records compare structurally. */
function plain(value: unknown): unknown {
  if (value instanceof PyFloat) return value.value;
  if (Array.isArray(value)) return value.map(plain);
  if (value instanceof Map) return Object.fromEntries([...value].map(([k, v]) => [k, plain(v)]));
  if (typeof value === "object" && value !== null)
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, plain(v)]));
  return value ?? null;
}

const py = (value: unknown): PyJson => pyJsonLoads(JSON.stringify(value ?? null));
const dict = (text: string): PyObject => {
  const value = pyJsonLoads(text);
  assert.ok(isDict(value), text);
  return value;
};

class Hold extends Error {}

function thrown([name, text]: readonly [string, string]): Error {
  if (name === "LandingRetry") return new LandingRetry(text);
  if (name === "QueueOutcomeUnknown") return new QueueOutcomeUnknown(text);
  if (name === "UnknownRequiredChecks") return new UnknownRequiredChecks(text);
  if (name === "ValueError") return new PyValueError(text);
  if (name === "OSError") return new PyOSError(text);
  assert.equal(name, "Hold");
  return new Hold(text);
}

const KINDS: readonly (readonly [string, abstract new (...args: never[]) => Error])[] = [
  ["Hold", Hold],
  ["PendingRequiredChecks", PendingRequiredChecks],
  ["FailedRequiredChecks", FailedRequiredChecks],
  ["LandingRetry", LandingRetry],
  ["QueueOutcomeUnknown", QueueOutcomeUnknown],
  ["UnknownRequiredChecks", UnknownRequiredChecks],
  ["OSError", PyOSError],
  ["KeyError", PyKeyError],
  ["TypeError", PyTypeError],
  ["ValueError", PyValueError],
];

function raised(error: unknown): unknown[] {
  const name =
    KINDS.find(([, type]) => error instanceof type)?.[0] ?? `unexpected ${String(error)}`;
  const masked = [JsonDecodeError, PyUnicodeError, PyTypeError].some(
    (type) => error instanceof type,
  );
  return ["raise", name, masked || !(error instanceof Error) ? "*" : untemp(error.message)];
}

const shownItem = (item: ForgeItem | undefined) => (item ? [item.repo, item.itemId] : null);

/** The scripted collaborators, recording each call as the oracle's fakes do. */
function fakes(here: string, script: Script, calls: unknown[][], out: (line: string) => void) {
  const steps = new Map<string, Step[]>(Object.entries(script).map(([k, v]) => [k, [...v]]));
  const step = (name: Fake): Step => steps.get(name)?.shift() ?? {};
  const fail = (entry: Step) => {
    if (entry.raise !== undefined) throw thrown(entry.raise);
  };
  const record = (...entry: unknown[]) => calls.push(entry.map(plain));
  const ports: QueuePorts = {
    files: nodeStateFiles(here),
    locks: {
      lock: (path, work) => {
        record("lock", path);
        return work();
      },
      tryLock: () => assert.fail("queue receipts take the blocking lock"),
    },
    context: { env: { HOME: here }, cwd: here },
    out,
    forge: (operation, current, options = {}) => {
      const entry = step("forge");
      record("forge", operation, current, {
        attestation: options.attestation ?? null,
        recover_queue: options.recoverQueue ?? false,
        pending_checks: [...(options.pendingChecks ?? [])],
        merge_queue_checks: options.mergeQueueChecks ?? null,
        verify_base: options.verifyBase !== undefined,
        before_mutate: options.beforeMutate !== undefined,
      });
      if (entry.verify !== undefined)
        options.verifyBase?.(py(entry.verify[0]), py(entry.verify[1]));
      if (entry.mutate === true) options.beforeMutate?.();
      fail(entry);
      return py(entry.return);
    },
    repoDir: (directory) => {
      record("repo", directory);
      return `default:${directory}`;
    },
    isBaseInvariant: (check) => {
      record("invariant", {
        repo_dir: check.repoDir,
        old_tip: check.oldTip,
        new_tip: check.newTip,
        head: check.head,
        reviewed_base: check.reviewedBase,
        expected_policy_blob: check.expectedPolicyBlob,
        live_policy_blob: check.livePolicyBlob,
        item: shownItem(check.item),
        adapter: check.adapter,
      });
      const [ok, reason] = (step("invariant").return ?? [true, ""]) as [boolean, string];
      return [ok, reason];
    },
    verifyLiveRange: (repoDir, current, live, check) => {
      record("range", repoDir, current, live, {
        reviewed_base: check.reviewedBase,
        use_queue: true,
        merged_result_check: check.mergedResultCheck,
        adapter: check.adapter,
        item: shownItem(check.item),
        expected_policy_blob: check.expectedPolicyBlob,
        retry_exc: "LandingRetry",
      });
      const entry = step("range");
      fail(entry);
      const value = entry.return === undefined ? live : py(entry.return);
      assert.ok(isDict(value), "the generator reads only dicts");
      return value;
    },
    validateEffect: (live) => {
      record("validate", live);
      fail(step("validate"));
    },
  };
  const before = () => {
    record("before");
    fail(step("before"));
  };
  return { ports, before };
}

/** One operation on the port: `[outcome, stdout, calls]`, or "deferred". */
function typescript(here: string, op: QueueOp, a: LandArgs): unknown[] | "deferred" {
  const calls: unknown[][] = [];
  let printed = "";
  const { ports, before } = fakes(here, op.script, calls, (line) => (printed += line + "\n"));
  const current = dict(op.current);
  const receipt = String(a["receipt"]);
  prepare(here, op, {
    marker: () => githubMarkerPath(ports.files, a, current, ports.context),
    attempt: () => attemptPath(ports.files, receipt, current, ports.context.env),
  });
  const o = op.options;
  const options = {
    regime: o.regime,
    mergedResultCheck: py(o.merged),
    reviewedBase: py(o.reviewed),
    repoDir: o.repoDir,
    expectedPolicyBlob: py(o.blob),
    beforeMutate: o.before ? before : undefined,
  };
  let outcome: unknown[];
  try {
    const [live, decision, attestation] = [dict(op.live), dict(op.decision), py(op.attestation)];
    const value =
      op.kind === "github"
        ? queueWithGithub(ports, a, current, live, decision, attestation, op.land, options)
        : op.kind === "executable"
          ? queueWithExecutable(
              ports,
              a,
              current,
              pyJsonLoads(op.saved),
              decision,
              attestation,
              options,
            )
          : recoverQueueStatus(ports, a, current, op.confirmation as string | null);
    outcome = ["ok", value];
  } catch (error) {
    if (error instanceof Defer) return "deferred";
    outcome = raised(error);
  }
  return [outcome, printed, calls];
}

const SHA = { a: "a".repeat(40), b: "b".repeat(40), c: "c".repeat(40) };
const TARGETS = ["github.com/o/r#12", "gitlab.com/g/p#3", "o/r#x"];
const RECEIPTS = [
  "receipt.json",
  "sub/receipt.json",
  "~/r.json",
  "link/receipt.json",
  "missing/receipt.json",
];
const json = (value: unknown): string => JSON.stringify(value);

function range(gen: Gen, target: string): Record<string, unknown> {
  const value = {
    target,
    base_ref: gen.pick(["main", "release/1.0"]),
    head: gen.pick([SHA.a, SHA.b]),
    base: SHA.c,
    checks: gen.pick<unknown[]>([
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
    ...maybe(0.3, `--repo=${gen.pick([".", "repo"])}`),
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
const receiptFile = (receipt: string): string | null =>
  receipt.startsWith("missing/") ? null : receipt.replace("~/", "");

function setup(
  gen: Gen,
  files: Prepare["files"],
  marker: string | null,
  attempt: string | null,
): Prepare {
  const modes: [string, number][] = [];
  if (gen.next() < 0.12) modes.push(["sub", 0o500]);
  if (gen.next() < 0.1) modes.push(["led", 0o500]);
  return { dirs: ["sub", "led"], files, links: [["sub", "link"]], marker, attempt, modes };
}

const before = (gen: Gen): Step => (gen.next() < 0.15 ? { raise: ["Hold", "ledger recheck"] } : {});

const GITHUB_STATUS: readonly Step[] = [
  { return: { status: "pending", enqueued_at: "2026-12-22T00:00:00Z" } },
  { return: { status: "pending", enqueued_at: "", range_changed: false } },
  { return: { status: "pending", range_changed: true } },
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
  const target = gen.pick(TARGETS);
  const receipt = gen.pick(RECEIPTS);
  const current = range(gen, target);
  const saved = json({ version: 1, decision: "land", queue: true, target, head: SHA.a, n: 1 });
  const savedText = gen.pick([saved, saved, saved, '{"version": 1, "n": NaN}']);
  const content = gen.pick([
    savedText,
    savedText,
    savedText,
    savedText.replace('"n": 1', '"n": 1.0'),
    savedText.replace('"n": 1', '"n": true'),
    json({ version: 1, head: SHA.b }),
    "[]",
    "{",
    "\xff",
    "dir",
    "missing",
  ]);
  const file = receiptFile(receipt);
  const bytes = content === "dir" ? "dir" : b64(content === "\xff" ? Buffer.from([0xff]) : content);
  const attempt = gen.pick([null, null, null, b64("queue\n"), b64("queue\n"), "dir"]);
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
        ...(attempt === null ? [] : [gen.pick(EXECUTABLE_STATUS)]),
        gen.next() < 0.1
          ? { raise: ["ValueError", "read failed"] }
          : { return: range(gen, target) },
        raise ?? { return: gen.pick([null, "x"]) },
      ],
      range: [
        gen.pick<Step>([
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
    ...{ dirs: [], files: [], links: [], marker: null, attempt: null, modes: [] },
    script: { forge: [gen.pick([...EXECUTABLE_STATUS, ...GITHUB_STATUS])] },
  };
}

/** The OS error texts the port names; it defers only another platform's errno. */
const KNOWN = [
  "Permission denied",
  "File exists",
  "Is a directory",
  "No such file",
  "Not a directory",
];

void test("4,000 seeded queue receipt operations match Python's outcomes, output, calls and tree (F11)", (t) => {
  const parent = mkdtempSync(join(resolve(tmpdir()), "ao-queue-receipt-"));
  try {
    const root = join(parent, "root");
    const gen = generator(617_97);
    const builders = [githubOp, githubOp, executableOp, executableOp, recoverOp];
    const ops = Array.from({ length: 4000 }, () => gen.pick(builders)(gen));
    const fresh = () => {
      release(root);
      mkdirSync(root);
    };
    fresh();
    const printed = pyJsonLoads(python(ops, root));
    const expected = isList(printed) ? printed.map(plain) : [];
    const pythonTree = tree(root);
    fresh();
    const seen = new Map<string, number>();
    let [deferred, parsed] = [0, 0];
    for (const [index, op] of ops.entries()) {
      const here = join(root, `op${index}`);
      mkdirSync(here);
      const want = expected[index] as unknown[];
      if (want.length === 1) continue;
      parsed += 1;
      const got = typescript(here, op, want[0] as LandArgs);
      const theirs = want.slice(1);
      if (got === "deferred") {
        const known = KNOWN.some((text) => JSON.stringify(theirs[0]).includes(text));
        assert.ok(!known, `op ${index} deferred: ${JSON.stringify(op)}`);
        deferred += 1;
        continue;
      }
      const outcome = theirs[0] as unknown[];
      if (outcome[0] === "raise") outcome[2] = untemp(String(outcome[2]));
      assert.deepEqual(got, theirs, `op ${index}: ${JSON.stringify(op)}`);
      const shown = outcome[0] === "ok" ? String(outcome[1]).split(";")[0] : String(outcome[1]);
      const key = `${op.kind}:${String(outcome[0])}:${shown ?? ""}`;
      seen.set(key, (seen.get(key) ?? 0) + 1);
    }
    assert.deepEqual(tree(root), pythonTree);
    assert.ok(parsed >= 3000, `parsed ${parsed}`);
    assert.ok(deferred < parsed * 0.05, `deferred ${deferred}`);
    t.diagnostic(`deferred ${deferred} of ${parsed}; ${JSON.stringify([...seen].sort())}`);
    for (const key of [
      "github:ok:queued",
      "github:ok:merged",
      "github:raise:ValueError",
      "github:raise:UnknownRequiredChecks",
      "github:raise:LandingRetry",
      "github:raise:PendingRequiredChecks",
      "github:raise:OSError",
      "github:raise:Hold",
      "github:raise:KeyError",
      "executable:ok:queued",
      "executable:ok:merged",
      "executable:raise:LandingRetry",
      "executable:raise:ValueError",
      "executable:raise:OSError",
      "executable:raise:KeyError",
      "executable:raise:FailedRequiredChecks",
      "recover:ok:pending,false",
      "recover:raise:ValueError",
    ])
      assert.ok(seen.has(key), key);
  } finally {
    release(parent);
  }
});
