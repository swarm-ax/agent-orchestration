import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import {
  parse,
  fingerprint,
  assets,
  cwd,
  diagnostic,
  effects,
  flags,
  frame,
  hold,
  home,
  key,
  ledger,
  lock,
  log,
  read,
  receipt,
  request,
  result,
  root,
  run,
  state,
} from "../tooling/tests/rpc-key-fixture.ts";
import { tree } from "./slice-router/host-shape/tree.ts";

const item = request(
  "item",
  ["harvest", "item-7", "--state", "in progress", "--note", "otoño"],
  "i",
);
const notice = (call: typeof item) => ({
  jsonrpc: call.jsonrpc,
  method: call.method,
  params: call.params,
});
const deferred = '{"status":"defer"}\n';
const mode = (path: string) => statSync(path).mode & 0o777;
function finalized(k: string, reply: string) {
  const expected = result(reply);
  const saved = parse(read(receipt(k)));
  assert.deepEqual(saved.result, expected);
  fingerprint(saved.fingerprint);
  assert.equal(saved.ledger, ledger);
  assert.deepEqual(saved.streams, k === key ? [ledger] : []);
  assert.deepEqual(
    saved.files,
    k === key ? [] : [{ path: join(state, "plans", "harvest.md"), transient: false }],
  );
  assert.equal(mode(root), 0o700);
  for (const path of [receipt(k), lock(k), join(root, ".sweep")]) assert.equal(mode(path), 0o600);
}
for (const python of [true, false]) {
  const order = python ? "Python then TS" : "TS then Python";
  void test(order + " shares log result across argument ordering and key spelling", () => {
    const first = run(python, frame(log()));

    finalized(key, first);
    assert.equal(effects(), 1);
    const again = log();
    again.params.argv = ["--idempotency-key", key, ...flags.slice(4), ...flags.slice(0, 4)];
    const before = tree(home);
    assert.equal(run(!python, frame(again)), first);
    assert.deepEqual(tree(home), before);
  });
  void test(order + " replays a Unicode item update without rewriting the plan", () => {
    unlinkSync(join(state, "plans", "harvest.md.dispatch.json"));
    const first = run(python, frame(item));
    finalized("i", first);
    const plan = join(state, "plans", "harvest.md");
    assert.ok(read(plan).includes("otoño"));
    const before = tree(home);
    const inode = statSync(plan).ino;
    assert.equal(run(!python, frame(item)), first);
    assert.deepEqual(tree(home), before);
    assert.equal(statSync(plan).ino, inode);
  });
  void test(order + " distinguishes omitted and explicit policy defaults", () => {
    const first = run(python, frame(log()));
    result(first);
    const input = frame(request("log", [...flags, "--category", "unknown", "--severity", "P3"]));
    const conflict = run(!python, input);
    assert.equal(parse(conflict).error?.code, -32000, conflict);
    assert.equal(conflict, run(true, input));
    assert.equal(run(!python, frame(log())), first);
    assert.equal(effects(), 1);
  });
  void test(order + " rejects changed parameters and cwd without replacing the result", () => {
    const first = run(python, frame(log()));

    result(first);
    const before = tree(home);
    const changed = flags.map((v) => (v === "one line" ? "different" : v));
    for (const input of [frame(request("log", changed)), frame(log(), home)]) {
      const expected = run(true, input);
      assert.equal(parse(expected).error?.code, -32000);
      assert.equal(run(false, input), expected);
    }
    assert.equal(run(!python, frame(log())), first);
    assert.equal(effects(), 1);
    assert.deepEqual(tree(home), before);
  });
  void test(order + " replays finalized failure and a single new-key hint", () => {
    const input = frame(request("log", ["--event", "friction"]));
    const first = run(python, input);
    const failure = result(first, 1);
    assert.ok(
      failure.stdout.endsWith("; use a new --idempotency-key after addressing this result\n"),
    );
    assert.deepEqual(parse(read(receipt())).result, failure);
    assert.equal(run(!python, input), first);
    assert.equal(effects(), 0);
  });
}
void test("explicit assets symlink scopes receipts to its resolved parent", () => {
  const dir = join(home, "alternate");
  mkdirSync(dir);
  writeFileSync(join(dir, "assets.yaml"), "");
  symlinkSync(join(dir, "assets.yaml"), join(cwd, "link.yaml"));
  const input = frame(request("log", [...flags, "--assets", "link.yaml"]));
  const first = run(false, input);
  result(first);
  assert.equal(run(true, input), first);
  const saved = parse(read(receipt().replace(state, dir)));
  // Python resolves the symlink for the receipt, but defaults the ledger beside the link.
  assert.equal(saved.ledger, join(cwd, "ledger.jsonl"));
  assert.deepEqual(saved.result, result(first));
  assert.ok(!existsSync(root));
  assert.equal(read(join(cwd, "ledger.jsonl")).trim().split("\n").length, 1);
});
void test("supported notifications suppress replies but still share receipts", () => {
  const mixed = frame([notice(log()), log()]);
  untouched(mixed);
  const input = frame(notice(log())) + frame([log()]);
  const actual = run(false, input);
  assert.equal(effects(), 1);
  assert.equal(actual, run(true, input));
  assert.equal(actual, "\n" + run(true, mixed));
  assert.equal(actual, "\n[" + run(true, frame(log())).trimEnd() + "]\n");
  assert.equal(effects(), 1);
});
void test("invalid keys and keyed query match Python before effects", () => {
  const input =
    ["", "x".repeat(129), "é", "a b", "x/", "x\n"].map((k) => frame(log(k))).join("") +
    frame(request("severity", [], key, "query"));
  const before = tree(home);
  const oracle = run(true, input);
  assert.deepEqual(
    oracle
      .trim()
      .split("\n")
      .map((line) => parse(line).error?.code),
    [...Array<number>(6).fill(-32000), -32602],
  );
  assert.equal(run(false, input), oracle);
  assert.deepEqual(tree(home), before);
});
void test("keyed operator-turn acquire refuses to issue a token", () => {
  const input = frame(
    request("operator-turn", [
      "acquire",
      "--resource",
      "fixture",
      "--owner",
      "worker",
      "--operation",
      "trial",
    ]),
  );
  const before = tree(home);
  const actual = run(false, input);
  assert.equal(actual, run(true, input));
  assert.ok(result(actual, 1).stdout.includes("without --idempotency-key"));
  const current = Object.entries(tree(home)).filter(([name]) => !name.includes(".idempotency"));
  assert.deepEqual(Object.fromEntries(current), before);
});
for (const kind of ["invalid", "unreadable"]) {
  void test(kind + " receipt survives both attempts", () => {
    mkdirSync(root, { mode: 0o700 });
    writeFileSync(
      receipt(),
      kind === "invalid"
        ? '{"fingerprint":"x","result":{"status":true,"stdout":"","stderr":""}}'
        : "{",
      { mode: 0o600 },
    );
    const original = readFileSync(receipt());
    diagnostic("inspect the " + kind + " idempotency receipt");
    const expected = run(true, frame(log()));
    assert.equal(parse(expected).error?.code, -32000);
    assert.equal(run(false, frame(log())), expected);
    assert.deepEqual(readFileSync(receipt()), original);
    assert.equal(effects(), 0);
  });
}
function untouched(input: string, noFlock = false) {
  const before = tree(home);
  const reply = run(false, input, noFlock);
  assert.deepEqual(tree(home), before);
  assert.equal(reply, deferred.repeat(input.trimEnd().split("\n").length));
}
void test("unverified forms and gates defer whole batches including notifications", () => {
  const cases = [
    request("log", ["--help"]),
    request("item", ["harvest", "item-7", "--state", "in progress", "--note", "otoño 🌳"]),
    request("snapshot", ["--from", "t3", "page.json", "--out", "saved"]),
    request("select", [
      "--ref",
      "item-7",
      "--complexity",
      "standard",
      "--risk",
      "low",
      "--no-probe",
    ]),
    request("dispatch-check", ["--ref", "item-7", "--expected", "codex:sorrel@medium"]),
    request("review-round", ["--ref", "item-7"]),
    request("land-check", ["--ref", "item-7", "--risk", "low", "--adapter", join(home, "gh")]),
  ];
  const lines = [];
  for (const call of cases) {
    lines.push(frame(call));
    for (const unsupported of [call, notice(call)]) {
      for (let i = 0; i < 3; i++) {
        const batch: unknown[] = [log(), notice(item)];
        batch.splice(i, 0, unsupported);
        lines.push(frame(batch));
      }
    }
  }
  untouched(lines.join(""));
});
void test("missing flock defers before creating state", () => untouched(frame(log()), true));
void test("durable mode defers before creating state", () => {
  writeFileSync(
    assets,
    read(assets).replace("preferences:", "preferences:\n  daemon:\n    durability: on"),
  );
  untouched(frame(log()));
});
void test("invalid retention refuses before reservation", () => {
  const input = ["0", "-1", "01", "1000000"]
    .map((v) => frame(log(), cwd, { AO_IDEMPOTENCY_RETENTION_DAYS: v }))
    .join("");
  const expected = run(true, input);
  assert.ok(expected.includes('"code":-32000'));
  assert.equal(run(false, input), expected);
  assert.equal(existsSync(receipt()), false);
  assert.equal(effects(), 0);
});
function age(path: string, seconds: number) {
  const then = Date.now() / 1000 - seconds;
  utimesSync(path, then, then);
}
for (const days of [7, 2]) {
  void test(
    "expiry at " + days + " days, throttled sweep skips pending, invalid and busy receipts",
    () => {
      const extra = days === 7 ? {} : { AO_IDEMPOTENCY_RETENTION_DAYS: String(days) };
      const first = run(true, frame(log()));
      result(first);
      const saved = read(receipt());
      const pending = parse(saved);
      delete pending.result;
      const stamp = join(root, ".sweep");
      for (const k of ["old", "busy", "pending", "bad", "young", key]) {
        writeFileSync(
          receipt(k),
          k === "bad" ? "{" : k === "pending" ? JSON.stringify(pending) : saved,
          { mode: 0o600 },
        );
        age(receipt(k), days * 86400 + (k === "young" ? -120 : 120));
      }
      age(stamp, 3500);
      result(run(false, frame(log(), cwd, extra)));
      assert.equal(effects(), 2);
      assert.ok(existsSync(receipt("old")));
      age(stamp, 3700);
      const release = hold(lock("busy"));
      try {
        assert.equal(run(false, frame(log(), cwd, extra)), first);
      } finally {
        release();
      }
      assert.equal(existsSync(receipt("old")), false);
      for (const k of ["busy", "pending", "bad", "young"]) assert.ok(existsSync(receipt(k)), k);
      assert.ok(statSync(stamp).mtimeMs > Date.now() - 60000);
      assert.equal(effects(), 2);
    },
  );
}

for (const pythonFirst of [true, false]) {
  void test("symlink parent assets share one ledger, Python first=" + String(pythonFirst), () => {
    mkdirSync(join(state, "nested"));
    symlinkSync(join(state, "nested"), join(cwd, "current"));
    writeFileSync(join(cwd, "assets.yaml"), "");
    const input = frame(request("log", [...flags, "--assets", "current/../assets.yaml"]));
    const original = pythonFirst ? run(true, input) : undefined;
    const before = tree(home);
    const actual = run(false, input);
    const after = tree(home);
    const fallback = run(true, input);
    result(fallback);
    if (original !== undefined) assert.equal(fallback, original);
    assert.equal(read(join(cwd, "ledger.jsonl")).trim().split("\n").length, 1);
    assert.equal(parse(read(receipt())).ledger, join(cwd, "ledger.jsonl"));
    assert.equal(actual, deferred);
    assert.deepEqual(after, before);
    assert.equal(effects(), 0);
  });
}
void test("open dispatch defers closing a keyed item before any reservation", () => {
  const dispatch = read(join(state, "plans", "harvest.md.dispatch.json"));
  assert.ok(dispatch.includes('"item": "item-7"'));
  const close = request("item", ["harvest", "item-7", "--state", "hecho"], "close");
  untouched(frame(close) + frame([close]) + frame([notice(close)]) + frame(item));
});
void test("individually supported keyed mutations defer together before their first reservation", () => {
  unlinkSync(join(state, "plans", "harvest.md.dispatch.json"));
  untouched(
    frame([notice(item), log()]) + frame([notice(log()), item]) + frame([log(), log("other")]),
  );
});
void test("open dispatch defers early, middle and late closures before companion writes", () => {
  const close = request("item", ["harvest", "item-7", "--state", "hecho"], "close");
  const inputs = [];
  for (const call of [close, notice(close)]) {
    for (let index = 0; index < 3; index++) {
      const batch: unknown[] = [log(), notice(log("other"))];
      batch.splice(index, 0, call);
      inputs.push(frame(batch));
    }
  }
  untouched(inputs.join(""));
});
void test("keyed query with harness retains Python parameter error", () => {
  const query = request("severity", [], "k", "query");
  const params = { ...query.params, harness: "t3" };
  const input = frame({ ...query, params });
  const before = tree(home);
  const oracle = run(true, input);
  assert.equal(parse(oracle).error?.code, -32602);
  assert.equal(run(false, input), oracle);
  const split = { ...query, params: { ...params, argv: ["--idempotency-key", "k"] } };
  const batch = frame([split, notice(split)]);
  const expected = run(true, batch);
  assert.equal(expected, "[" + oracle.trimEnd() + "]\n");
  assert.equal(run(false, batch), expected);
  untouched(frame({ ...log(), params: { ...log().params, harness: "t3" } }));
  assert.deepEqual(tree(home), before);
});
void test("raw assets override with parent segments defers before any batch effects", () => {
  const env = { AGENT_ORCHESTRATION_ASSETS: "current/../assets.yaml" };
  untouched(frame(log(), cwd, env) + frame([log(), notice(log("other"))], cwd, env));
});
void test("a keyed close still defers without a dispatch file", () => {
  unlinkSync(join(state, "plans", "harvest.md.dispatch.json"));
  untouched(frame(request("item", ["harvest", "item-7", "--state", "hecho"])));
});
