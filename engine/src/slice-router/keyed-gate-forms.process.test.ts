import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { pythonRegex } from "../parity/regex.ts";
import {
  adapted,
  adapter,
  approve,
  both,
  bound,
  call,
  checked,
  DEFERRED,
  env,
  FOUR,
  fx,
  keyed,
  ledger,
  manual,
  OFFERS,
  pass,
  pick,
  receipt,
  receipts,
  REF,
  state,
  store,
  written,
} from "./keyed-gates-fixture.test.ts";
import { gateCall } from "./keyed-gates.ts";

// The ways to write a keyed gate call, and which of them Node may read itself (#618 B2c).
void test("forms the engine cannot fingerprint or own write no receipt", () => {
  const cases: [readonly string[], Record<string, string>?][] = [
    [pick, { AO_ENGINE: "hybrid" }],
    [pick, { AO_ENGINE: "python" }],
    [[...pick, "--role", "reviewer"]],
  ];
  for (const [args, extra] of cases) {
    const reply = call(false, keyed(args), extra);
    assert.equal(reply.status, 97, args.join(" ") + reply.stdout);
  }
  const offers = join(state, "offers.txt");
  writeFileSync(offers, `${OFFERS[1]}\n`);
  const file = keyed(pick.with(2, `@${offers}`));
  assert.equal(call(false, file, { T3CODE_THREAD_ID: "", CLAUDECODE: "1" }).status, 97);
  assert.deepEqual(receipts(), []);
});

const url = (suffix = "", login = "") => [
  "review-round",
  "--self",
  "--ref",
  `https://${login}github.com/org/demo/pull/15${suffix}`,
  "--run-id",
  "pass-1",
];
/** Python cleans these before it fingerprints the call, and says so on stderr. */
const UNCLEAN = {
  "a query": url("?w=1"),
  "a fragment": url("#discussion_r1"),
  credentials: url("", "user:secret@"),
};
for (const [label, args] of Object.entries(UNCLEAN))
  void test(`a review-round --ref URL with ${label} is Python's, first run and replay`, () => {
    assert.deepEqual(call(false, keyed(args)), DEFERRED);
    assert.deepEqual([receipts(), written()], [[], 0]);
    const first = call(true, keyed(args));
    assert.equal(first.status, 0, first.stdout + first.stderr);
    assert.ok(first.stderr.includes("advisory: removed URL credentials"), first.stderr);
    const seen = JSON.stringify(receipt());
    assert.deepEqual(call(false, keyed(args)), DEFERRED);
    assert.deepEqual(call(true, keyed(args)), first);
    assert.equal(JSON.stringify(receipt()), seen);
  });

for (const python of [true, false])
  void test(`a plain review-round URL ${python ? "Python" : "Node"} recorded has one fingerprint`, () => {
    const first = both(keyed(url()), python, written);
    assert.equal(first.status, 0, first.stdout + first.stderr);
    // Python cleans the other spelling to the same reference, so one key covers both.
    const spelled = call(true, keyed(url("?w=1")));
    assert.deepEqual([spelled.status, spelled.stdout], [0, first.stdout]);
    assert.deepEqual(call(false, keyed(url("?w=1"))), DEFERRED);
  });

const withKeys = (args: readonly string[], ...keys: string[]) => [
  ...args,
  ...keys.flatMap((key) => ["--idempotency-key", key]),
];
for (const [label, args] of Object.entries(FOUR))
  void test(`${label}: a repeated --idempotency-key is Python's, which reads the last`, () => {
    approve();
    const first = call(true, withKeys(args, "k1"));
    assert.equal(first.status, 0, first.stdout + first.stderr);
    const forms = [
      withKeys(args, "k1", "k2"),
      withKeys(args, "k2", "k1"),
      withKeys([...args, "--idempotency-key=k1"], "k2"),
      [...withKeys(args, "k1"), "--idempotency-key=k2"],
    ];
    const before = readFileSync(ledger, "utf8");
    for (const form of forms) assert.deepEqual(call(false, form), DEFERRED, form.join(" "));
    assert.deepEqual([receipts().length, readFileSync(ledger, "utf8")], [1, before]);
    // The last key is new here, so Python runs the command again and does not call it a conflict.
    assert.equal(call(true, forms[0] ?? []).status, 0);
    assert.equal(receipts().length, 2);
    assert.deepEqual(call(true, forms[1] ?? []), first);
  });

void test("the key is not part of a gate's fingerprint", () => {
  const caller = { cwd: fx.repo, env };
  const never = () => assert.fail("only the arguments are read");
  for (const [command = "", ...argv] of Object.values(FOUR)) {
    const plain = gateCall(command, argv, caller, never)?.ns;
    assert.equal(plain?.ref, command === "land-check" ? REF : "beds");
    assert.deepEqual(gateCall(command, withKeys(argv, "k1"), caller, never)?.ns, plain);
  }
});

/** A boolean flag just before the key, for each gate. */
const FLAGS: Record<string, readonly string[]> = {
  "select --ui": [...pick, "--ui"],
  "dispatch-check --resumed": [...bound, "--resumed"],
  "review-round --self": ["review-round", "--ref", "beds", "--run-id", "pass-1", "--self"],
  "land-check --wait-checks": [...checked, "--wait-checks"],
  "land-check --status": [...manual, "--receipt", "pr.json", "--status"],
  "land-check --queue-confirmation": [
    ...manual,
    "--queue-confirmation",
    "pending",
    "--wait-checks",
  ],
};
for (const [label, args] of Object.entries(FLAGS))
  void test(`${label} before the key neither hides a conflict nor skips the receipt`, () => {
    assert.deepEqual(call(false, keyed(args)), DEFERRED);
    assert.deepEqual([receipts(), written()], [[], 0]);
    const stored = call(true, keyed(["review-round", "--ref", "beds"]));
    assert.equal(stored.status, 1);
    const conflict = call(true, keyed(args));
    assert.equal(conflict.status, 1);
    assert.ok(conflict.stdout.startsWith("action: reuse the original command"), conflict.stdout);
    assert.deepEqual(call(false, keyed(args)), DEFERRED);
    // With the key first, Node reads the same receipt and gives Python's answer.
    const leading = [args[0] ?? "", "--idempotency-key", "k", ...args.slice(1)];
    assert.deepEqual(call(false, leading), conflict);
  });

void test("land-check --status over a queued pull cannot answer past a key conflict", () => {
  approve();
  const pr = join(state, "pr.json");
  assert.equal(call(true, [...adapted, "--write-receipt", pr]).status, 0);
  const queue = [...adapted, "--receipt", pr, "--operation", "queue"];
  assert.equal(call(true, keyed(queue)).status, 0);
  const args = ["land-check", "--ref", REF, "--risk", "low", "--target", REF, "--adapter", adapter];
  args.push("--receipt", pr, "--status");
  const plain = call(false, args);
  assert.equal(plain.status, 0, plain.stdout + plain.stderr);
  assert.deepEqual(plain, call(true, args));
  assert.deepEqual(call(false, keyed(args)), DEFERRED);
  const conflict = call(true, keyed(args));
  assert.equal(conflict.status, 1);
  assert.ok(conflict.stdout.startsWith("action: reuse the original command"), conflict.stdout);
});

void test("land-check answers --status and --queue-confirmation as before without a key", () => {
  for (const name of ["land-check --status", "land-check --queue-confirmation"]) {
    const args = FLAGS[name] ?? [];
    const plain = call(false, args);
    assert.notDeepEqual(plain, DEFERRED, name);
    assert.deepEqual(plain, call(true, args), name);
    assert.equal(plain.stdout.includes("--idempotency-key"), false);
    // An empty key is still a key, which Python refuses.
    assert.deepEqual(call(false, [...args, "--idempotency-key="]), DEFERRED, name);
    const leading = [args[0] ?? "", "--idempotency-key", "k", ...args.slice(1)];
    if (args.includes("--status")) assert.deepEqual(call(false, leading), DEFERRED);
    else assert.deepEqual(both(leading, false, written), call(true, leading));
    rmSync(store, { recursive: true, force: true });
  }
});

/** `review-round` with a boolean flag last, so an empty key follows a flag that takes no value. */
const EMPTY = {
  "--self": ["review-round", "--ref", "beds", "--run-id", "pass-1", "--self"],
  "--full": [...pass, "--full"],
  "--wait-checks": [...pass, "--wait-checks"],
  "--cap": ["review-round", "--ref", "beds", "--cap"],
  "--close-and-redesign": ["review-round", "--ref", "beds", "--cap", "--close-and-redesign"],
};
for (const [flag, args] of Object.entries(EMPTY))
  void test(`review-round ${flag} before an empty key is Python's, which refuses the key`, () => {
    for (const empty of [["--idempotency-key="], ["--idempotency-key", ""]]) {
      assert.deepEqual(call(false, [...args, ...empty]), DEFERRED, empty.join(" "));
      const refused = call(true, [...args, ...empty]);
      assert.equal(refused.status, 1);
      assert.match(
        refused.stdout,
        pythonRegex("^action: pass a 1.128 character --idempotency-key"),
      );
      // After an option with a value Node reads the key itself, and refuses it in the same words.
      const leading = [args[0] ?? "", ...empty, ...args.slice(1)];
      assert.deepEqual(call(false, leading), refused);
    }
    assert.deepEqual([receipts(), written()], [[], 0]);
  });

void test("a value after the key does not join the option before the key", () => {
  const paths = keyed([...pick, "--paths", "a.ts"]);
  const split = [...paths, "b.ts"];
  assert.deepEqual(call(false, split), DEFERRED);
  assert.deepEqual(receipts(), []);
  const first = call(true, keyed([...pick, "--paths", "a.ts", "b.ts"]));
  assert.equal(first.status, 0, first.stdout + first.stderr);
  assert.deepEqual(call(false, split), DEFERRED);
  assert.deepEqual(call(false, [...split.slice(0, -3), "--idempotency-key=k", "b.ts"]), DEFERRED);
  const refused = call(true, split);
  assert.equal(refused.status, 2);
  assert.ok(refused.stderr.includes("unrecognized arguments: b.ts"), refused.stderr);
  assert.equal(receipts().length, 1);
});

/** Calls both engines refuse before they look at the key. */
const REFUSED: Record<string, readonly string[]> = {
  "an unknown --surface-rule": [...pick, "--surface-rule", "BOGUS"],
  "a --coordination out of range": [...pick, "--coordination", "9"],
  "no --selection or --expected": ["dispatch-check", "--ref", "beds"],
};
for (const [label, args] of Object.entries(REFUSED))
  void test(`${label} is a usage error on both engines, whatever the key`, () => {
    const refuse = (form: readonly string[]) => {
      const node = call(false, form);
      const listed = existsSync(store) ? readdirSync(store).sort() : undefined;
      const python = call(true, form);
      assert.equal(python.status, 2, python.stdout);
      assert.match(python.stderr, pythonRegex("^usage: orch.py "));
      if (args[0] === "dispatch-check")
        assert.deepEqual(python, {
          status: 2,
          stdout: "",
          stderr:
            "usage: orch.py dispatch-check [options] [--repo-dir DIR]\n" +
            "orch.py dispatch-check: error: one of the arguments --selection --expected is required\n",
        });
      assert.deepEqual(node, python, form.join(" "));
      return listed;
    };
    assert.equal(refuse([...args, "--idempotency-key="]), undefined, "no folder, lock or receipt");
    assert.equal(refuse(keyed(args)), undefined, "no folder, lock or receipt");
    assert.equal(call(true, keyed(pick)).status, 0);
    const before = readdirSync(store).sort();
    assert.deepEqual(refuse(keyed(args)), before);
  });

void test("select: a --coordination in range keeps one fingerprint on both engines", () => {
  const args = keyed([...pick, "--coordination", "2", "--surface-rule", "harness"]);
  assert.equal(both(args, true, written).status, 0);
});
