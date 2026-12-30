import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync,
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
  bridge,
  options,
  cwd,
  diagnostic,
  effects,
  flags,
  frame,
  hold,
  home,
  key,
  ledger,
  limitedWrite,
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
import { fileFlock } from "./idempotency-store.ts";
import { tree } from "./slice-router/host-shape/tree.ts";
import { markWrite, resetWrite } from "./slice-router/wrote.ts";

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
  assert.deepEqual(saved.streams, [ledger]);
  assert.deepEqual(saved.files, []);
  assert.equal(mode(root), 0o700);
  for (const path of [receipt(k), lock(k), join(root, ".sweep")]) assert.equal(mode(path), 0o600);
}
function followInstruction(reply: string) {
  const action = result(reply).stdout.split("and run orch.py item ")[1];
  assert.ok(action !== undefined);
  const args = action.replace("<id>", "next-worker").replace("<harness>", "t3");
  const script =
    "import os,shlex,sys; os.execv(sys.executable,[sys.executable,'-IB',sys.argv[1],'--cli','item',*shlex.split(sys.argv[2])])";
  const child = spawnSync("python3", ["-IB", "-c", script, bridge, args], {
    ...options,
    encoding: "utf8",
  });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stdout + child.stderr);
}

for (const alternate of [true, false]) {
  for (const python of [true, false]) {
    void test(
      "follow-up targets the selected plan, alternate=" +
        String(alternate) +
        ", Python first=" +
        String(python),
      () => {
        const other = join(home, "second team's plans");
        const main = join(state, "plans", "harvest.md");
        unlinkSync(main + ".dispatch.json");
        writeFileSync(main, read(main).replace("| t-1     |", "|         |"));
        cpSync(state, other, { recursive: true });
        const copy = join(other, "plans", "harvest.md");
        const target = alternate ? copy : main;
        const untouchedPlan = alternate ? main : copy;
        const original = read(untouchedPlan);
        const before = tree(home);
        const input = frame(
          request("item", [
            "harvest",
            "item-7",
            "--state",
            "in progress",
            "--assets",
            alternate ? join(other, "assets.yaml") : assets,
          ]),
        );
        const first = run(python, input);
        if (first === deferred) assert.deepEqual(tree(home), before);
        const initial = first === deferred ? run(true, input) : first;
        const inode = statSync(target).ino;
        const saved = tree(home);
        const retry = run(!python, input);
        assert.equal(retry === deferred ? run(true, input) : retry, initial);
        assert.deepEqual(tree(home), saved);
        assert.equal(statSync(target).ino, inode);
        assert.equal(read(untouchedPlan), original);
        assert.ok(read(target).includes("in progress"));
        followInstruction(initial);
        assert.equal(result(initial).stdout.includes(" --assets "), alternate);
        assert.equal(read(untouchedPlan), original, result(initial).stdout);
        assert.ok(read(target).includes("next-worker"), result(initial).stdout);
        assert.equal(first === deferred || retry === deferred, alternate);
      },
    );
  }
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
    const plan = join(state, "plans", "harvest.md");
    unlinkSync(plan + ".dispatch.json");
    const first = run(python, frame(item));
    const saved = parse(read(receipt("i")));
    assert.deepEqual(saved.result, result(first));
    assert.deepEqual(saved.files, [{ path: plan, transient: false }]);
    assert.deepEqual(saved.streams, []);
    assert.ok(read(plan).includes("in progress"));
    const before = tree(home);
    const inode = statSync(plan).ino;
    assert.equal(run(!python, frame(item)), first);
    const changed = request(
      "item",
      ["harvest", "item-7", "--note", "otra", "--state=in progress"],
      "i",
    );
    assert.equal(parse(run(!python, frame(changed))).error?.code, -32000);
    assert.deepEqual(tree(home), before);
    assert.equal(statSync(plan).ino, inode);
  });
  void test(order + " validates keyed acquire before refusing token disclosure", () => {
    const args = ["acquire", "--resource", "fixture", "--owner", "worker", "--operation", "trial"];
    const cases = [
      args,
      ["acquire", "--resource", "review fixture"],
      args.with(2, "review fixture"),
      args.with(2, "bad..path"),
      args.with(4, " "),
      args.with(6, "bad\nline"),
      args.slice(0, 3),
      args.slice(0, 5),
      [...args, "--ttl-seconds", "0"],
      [...args, "--fingerprint", "a".repeat(201), "--ttl-seconds", "0"],
    ];
    const input = cases
      .map((argv, i) => frame(request("operator-turn", argv, "turn-" + i)))
      .join("");
    const before = tree(home);
    const first = run(python, input);
    const other = run(!python, input);
    assert.equal(other, first);
    // Independent oracle keys prevent replay from hiding a wrong first diagnostic.
    assert.equal(first, run(true, input.replaceAll("turn-", "oracle-")));
    for (const line of first.trimEnd().split("\n")) result(line, 1);
    assert.ok(first.includes("without --idempotency-key"));
    assert.deepEqual(
      Object.fromEntries(
        Object.entries(tree(home)).filter(([name]) => !name.includes(".idempotency")),
      ),
      before,
    );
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
void test("supported notifications suppress replies and share receipts across batches", () => {
  const mixed = frame([notice(log()), log()]);
  const mixedOut = run(false, mixed);
  assert.equal(effects(), 1);
  assert.equal(mixedOut, run(true, mixed));
  assert.equal(mixedOut, "[" + run(true, frame(log())).trimEnd() + "]\n");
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
void test("a deferred review probe leaves even cacheable archives untouched", async (t) => {
  const { executeRpc } = await import("./rpc-executor.ts");
  const [caller, raw] = frame(
    request("review-round", ["--ref", "item-7", "--repo", "other"]),
  ).split("\t");
  assert.ok(caller !== undefined && raw !== undefined);
  // A freshly copied archive is too recent to cache for the first two seconds.
  const now = Date.now() + 10_000;
  t.mock.method(Date, "now", () => now);
  const before = tree(home);
  assert.equal(executeRpc(Buffer.from(raw), JSON.parse(caller) as unknown), undefined);
  assert.deepEqual(tree(home), before);
});
void test("unverified forms and gates defer whole batches including notifications", () => {
  const cases = [
    request("log", ["--help"]),
    request("log", ["--event", "revert"]),
    request("operator-turn", ["renew", "--resource", "fixture"]),
    request("operator-turn", ["acquire", "--owner", "nobody"]),
    request("operator-turn", ["acquire", "--resource", "fixture", "--ttl-seconds", "bad"]),
    request("item", ["harvest", "item-7", "--bogus"]),
    request("item", ["harvest", "item-7", "--state", "hecho"]),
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
    request("review-round", ["--ref", "item-7", "--dirty"]),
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
void test("a key cannot supply a missing item or acquire argument", () => {
  const inputs = [item, request("operator-turn", ["acquire", "--resource", "fixture"])].map(
    (call) => {
      const argv = [...call.params.argv];
      const keyFlag = argv.pop();
      assert.ok(keyFlag !== undefined && keyFlag !== "");
      argv.splice(argv.length - 1, 0, keyFlag);
      return frame({ ...call, params: { ...call.params, argv } });
    },
  );
  untouched(inputs.join(""));
});
void test("missing flock defers before creating state", () => untouched(frame(log()), true));
void test("durable RPC worker commits and replays without deferral", () => {
  writeFileSync(
    assets,
    read(assets).replace("preferences:", "preferences:\n  daemon:\n    durability: on"),
  );
  const answer = run(false, frame(log()));
  finalized(key, answer);
  assert.equal(run(false, frame(log())), answer);
  assert.equal(effects(), 1);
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
      const beforeSweep = Date.now();
      const release = hold(lock("busy"));
      try {
        assert.equal(run(false, frame(log(), cwd, extra)), first);
      } finally {
        release();
      }
      assert.equal(existsSync(receipt("old")), false);
      for (const k of ["busy", "pending", "bad", "young"]) assert.ok(existsSync(receipt(k)), k);
      const sweepStamp = statSync(stamp).mtimeMs;
      assert.ok(sweepStamp >= Math.floor(beforeSweep / 1000) * 1000 && sweepStamp <= Date.now());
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
void test("mixed batches with a deferred step defer before effects; all-ported batches run in TS", () => {
  const deferredQuery = request("surface", ["--unknown"], key, "query");
  const deferredCheck = request("check", ["--available", "x:y"], key, "mutate");
  const invalid = { ...log(), params: false };
  untouched(
    frame([deferredQuery, notice(log())]) +
      frame([log(), deferredQuery]) +
      frame([notice(item), deferredCheck]) +
      frame([log(), deferredCheck]),
  );
  const query = request("severity", [], key, "query");
  const badBatch = run(false, frame([query, invalid]));
  const parsed = JSON.parse(badBatch) as { error?: { code: number } }[];
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0]?.error?.code, -32602);
  assert.equal(parsed[1]?.error?.code, -32602);
  assert.equal(effects(), 0);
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
void test("physical cwd determines the fingerprint through a link and parent segment", () => {
  mkdirSync(join(cwd, "nested"));
  symlinkSync(join(cwd, "nested"), join(home, "alias"));
  const first = run(false, frame(log(), join(home, "alias") + "/.."));
  result(first);
  assert.equal(run(true, frame(log())), first);
  assert.equal(effects(), 1);
});

for (const phase of ["defer", "throw"]) {
  void test(
    "a post-marker " + phase + " is terminal and Python refuses the pending receipt",
    () => {
      const input = frame(log());
      const first = run(true, input);
      result(first);
      const bytes = read(receipt());
      const saved = parse(bytes);
      assert.ok(typeof saved.fingerprint === "string" && saved.fingerprint.length > 0);
      const reservation = { fingerprint: saved.fingerprint, ledger };
      unlinkSync(receipt());
      unlinkSync(join(root, ".sweep"));
      const outcome = fileFlock(root, key, 7, reservation, () => {
        resetWrite();
        markWrite(ledger);
        resetWrite();
        if (phase === "throw") throw new Error("interrupted");
        return undefined;
      });
      assert.deepEqual(outcome, {
        code: -32603,
        message:
          "inspect the interrupted mutation and its receipt before retrying with a fresh key",
      });
      assert.equal(read(receipt()), bytes.slice(0, bytes.indexOf(', "result":')) + "}");
      assert.equal(existsSync(join(root, ".sweep")), false);
      const refused = run(true, input);
      assert.equal(parse(refused).error?.code, -32000);
      assert.equal(run(false, input), refused);
      assert.equal(effects(), 1);
    },
  );
}

void test("a key cannot bridge a missing log option value", () => {
  const before = tree(home);
  const inputs: { input: string; flag: string }[] = [];
  for (const option of [["--idempotency-key=K"], ["--idempotency-key", "K"]]) {
    const argv = flags.toSpliced(5, 0, ...option);
    for (const [flag, args] of [
      ["--note", argv],
      ["--ref", argv.toSpliced(3, 1)],
      ["--event", argv.toSpliced(1, 1, "invalid")],
    ] as const) {
      const call = log("K");
      call.params.argv = args;
      inputs.push({ input: frame(call), flag });
    }
  }
  const stream = inputs.map(({ input }) => input).join("");
  const oracle = run(true, stream).trimEnd().split("\n");
  assert.deepEqual(tree(home), before);
  const actual = run(false, stream).trimEnd().split("\n");
  assert.deepEqual(tree(home), before);
  assert.equal(existsSync(receipt("K")), false);
  assert.equal(oracle.length, inputs.length);
  assert.equal(actual.length, inputs.length);
  const resolved = inputs.map(({ input, flag }, i) => {
    const expected = oracle[i] ?? "";
    assert.equal(parse(expected).error?.code, -32602);
    assert.ok(expected.includes("argument " + flag));
    if (flag !== "--note" && actual[i] === deferred.trimEnd()) return run(true, input).trimEnd();
    return actual[i];
  });
  assert.deepEqual(resolved, oracle);
  assert.deepEqual(tree(home), before);
  const call = log("K");
  call.params.argv = flags.toSpliced(4, 0, "--idempotency-key=K");
  const first = run(false, frame(call));
  finalized("K", first);
  const saved = tree(home);
  call.params.argv = flags.toSpliced(6, 0, "--idempotency-key", "K");
  assert.equal(run(true, frame(call)), first);
  assert.equal(run(false, frame(call)), first);
  assert.deepEqual(tree(home), saved);
  assert.equal(effects(), 1);
});

for (const python of [true, false]) {
  void test("partial ledger append keeps a pending receipt, Python=" + String(python), () => {
    // Allow SQLite to initialize its lock, but only twelve bytes of the new ledger row.
    writeFileSync(ledger, read(ledger).repeat(8));
    const limit = statSync(ledger).size + 12;
    const input = frame(log());
    const answer = limitedWrite(python, input, limit);
    assert.equal(statSync(ledger).size, limit);
    const partial = readFileSync(ledger);
    const pending = read(receipt());
    assert.equal(parse(answer).error?.code, python ? -32000 : -32603, answer);
    assert.equal(parse(pending).result, undefined);
    assert.equal(parse(run(true, input)).error?.code, -32000);
    assert.equal(parse(run(false, input)).error?.code, -32000);
    assert.equal(read(receipt()), pending);
    assert.deepEqual(readFileSync(ledger), partial);
  });
}
void test("unkeyed partial ledger append keeps its diagnostic", () => {
  writeFileSync(ledger, read(ledger).repeat(8));
  const call = log();
  call.params.argv = flags;
  const answer = limitedWrite(false, frame(call), statSync(ledger).size + 12);
  assert.ok(result(answer, 1).stderr.includes("writing the row failed"));
  assert.equal(existsSync(root), false);
});
