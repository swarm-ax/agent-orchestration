import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { cleanRow, git } from "../commands/landing/node-compositor-fixture.test.ts";
import {
  adapted,
  add,
  approve,
  ASSETS,
  both,
  checked,
  bound,
  call,
  DEFERRED,
  env,
  FOUR,
  fresh,
  fx,
  keyed,
  ledger,
  live,
  manual,
  operations,
  pass,
  pick,
  range,
  receipt,
  REF,
  reviewer,
  round,
  rows,
  selected,
  state,
  store,
  written,
} from "./keyed-gates-fixture.test.ts";
import { gateCall } from "./keyed-gates.ts";
import { markWrite, recordForgeRange } from "./wrote.ts";

// What a keyed gate records, and when a stored success may be returned again (#618 B2c).
const recorded = "review-round --ref beds --run-id rev-1 --result clean --evidence diff-ok"
  .split(" ")
  .concat("--base", fx.base, "--head", fx.head);
for (const python of [true, false]) {
  const from = python ? "Python" : "Node";
  for (const [label, args] of Object.entries({
    "select implementer": pick,
    "select reviewer": reviewer,
    "review-round": pass,
    "review-round over a range": recorded,
  }))
    void test(`${label}: the other engine replays ${from}'s stored success`, () => {
      assert.equal(both(keyed(args), python, written).status, 0);
      assert.ok(written() > 0);
      assert.deepEqual(receipt().streams, [ledger]);
    });

  void test(`dispatch-check: the other engine replays ${from}'s bound dispatch`, () => {
    const args = selected();
    assert.equal(both(keyed(args), python, written).status, 0);
    const other = args.map((arg) => (arg === "w-1" ? "w-2" : arg));
    const conflict = call(true, keyed(other));
    assert.ok(conflict.stdout.startsWith("action: reuse the original command"));
    assert.deepEqual(call(false, keyed(other)), conflict);
  });

  void test(`a refusal ${from} stored is replayed with one new-key hint`, () => {
    const refused = both(keyed(["review-round", "--ref", "beds"]), python, written);
    assert.equal(refused.status, 1);
    assert.equal(refused.stdout.split("use a new --idempotency-key").length, 2);
  });

  void test(`land-check: ${from}'s manual decision is checked again on replay`, () => {
    approve();
    const args = keyed([...manual, "--base", fx.base, "--head", fx.head]);
    assert.equal(both(args, python, written).status, 0);
    add({
      ...cleanRow(REF, fx.base, fx.head, "rev-16"),
      result: "findings",
      ts: "2026-12-26T10:00:00Z",
    });
    const held = call(true, args);
    assert.equal(held.status, 3);
    assert.deepEqual(call(false, args), held);
  });
}

for (const python of [true, false])
  void test(`land-check --plan: the other engine replays ${python ? "Python" : "Node"}'s stored plan`, () => {
    approve();
    const args = keyed([checked[0] ?? "", "--plan", ...checked.slice(1)]);
    const first = both(args, python, written);
    assert.equal(first.status, 0, first.stdout + first.stderr);
    assert.ok(first.stdout.includes("to verify landing"), first.stdout);
    assert.deepEqual([receipt().streams, receipt().files], [[], []]);
    add({
      ...cleanRow(REF, fx.base, fx.head, "rev-16"),
      result: "findings",
      ts: "2026-12-26T10:00:00Z",
    });
    // A stored plan records nothing, so both engines return it even when recovery is due.
    assert.deepEqual(call(false, args), first);
    assert.deepEqual(call(true, args), first);
  });

const SPENT: Record<string, () => void> = {
  "a spent budget": () => {
    for (const id of ["r-1", "r-2", "r-3"])
      add(round(id, { head: git(fx.repo, ["rev-parse", "HEAD"]) }));
  },
  "a cap decision": () =>
    add({
      ...round("cap-1"),
      event: "review-cap",
      decision: "close-and-redesign",
      ts: "2026-12-26T10:00:00Z",
    }),
};
for (const [label, spend] of Object.entries(SPENT))
  void test(`${label} leaves a stored dispatch to Python, which holds it`, () => {
    const args = keyed(pick);
    assert.equal(call(false, args).status, 0);
    spend();
    const before = readFileSync(ledger, "utf8");
    assert.deepEqual(call(false, args), DEFERRED);
    const held = call(true, args);
    assert.equal(held.status, 3, held.stdout);
    assert.equal(readFileSync(ledger, "utf8"), before);
  });

const local = { version: 1, kind: "local", namespace: "demo", local_id: "beds" };
/** What a ledger may say after the first run, and whether Node may answer the replay itself. */
const LATER: Record<string, { row?: Record<string, unknown>; text?: string; node?: boolean }> = {
  "one round": { row: round("r-1"), node: true },
  "another item": {
    row: round("r-1", { ref: "hives", ref_identity: { ...local, local_id: "hives" } }),
    node: true,
  },
  "another project": {
    row: round("r-1", { repo: "other", ref_identity: { ...local, namespace: "other" } }),
  },
  "a project only the label ties to this one": {
    row: {
      event: "review-round",
      repo: "other",
      ref: "beds",
      run_id: "o-1",
      result: "findings",
      ts: "2026-12-26T10:00:00Z",
    },
    node: true,
  },
  "an unidentified project": { row: round("r-1", { repo: "other", ref_identity: undefined }) },
  "a final decision": { row: round("c-1", { event: "review-cap", decision: "final-review" }) },
  "a versioned cap": {
    row: round("c-1", { event: "review-cap", decision: "final-review", cap_v1: { x: 1 } }),
  },
  "a disputed author": { row: round("r-1", { disputed_authorship: true }), node: true },
  "an amendment": { row: round("r-1", { amends: "0" }), node: true },
  "a spent budget under a label of another case": {
    text: ["r-1", "r-2", "r-3", "r-4"]
      .map(
        (id) =>
          JSON.stringify(round(id, { ref: "Beds", ref_identity: { ...local, local_id: "Beds" } })) +
          "\n",
      )
      .join(""),
    node: true,
  },
  "a repeated run": { text: (JSON.stringify(round("r-1")) + "\n").repeat(2) },
  "a malformed line": { text: "{\n" },
};
void test("no replay stands on Node where Python holds it", () => {
  for (const args of [keyed(pick), keyed(pass)]) {
    rmSync(store, { recursive: true, force: true });
    writeFileSync(ledger, "");
    const first = call(true, args);
    assert.equal(first.status, 0);
    const before = readFileSync(ledger, "utf8");
    for (const [label, { row, text, node }] of Object.entries(LATER)) {
      writeFileSync(ledger, before + (text ?? JSON.stringify(row) + "\n"));
      // A deferral leaves the answer to Python, so only Node's own answers need the oracle.
      if (node === true) assert.deepEqual(call(true, args), first, label);
      assert.deepEqual(call(false, args), node === true ? first : DEFERRED, `${args[0]}: ${label}`);
    }
  }
});

void test("a bound dispatch does not stand on Node once another project records its reference", () => {
  const args = keyed(selected());
  const first = call(false, args);
  assert.equal(first.status, 0, first.stdout + first.stderr);
  add(round("r-1"));
  assert.deepEqual(call(false, args), first);
  // A run of its own: a repeated run would defer before admission is asked.
  add(round("r-2", { repo: "other", ref_identity: { ...local, namespace: "other" } }));
  const held = call(true, args);
  assert.equal(held.status, 3, held.stdout);
  assert.deepEqual(call(false, args), DEFERRED);
});

void test("a write while a stored success is checked aborts before it lands", () => {
  approve();
  const late = join(state, "late.txt");
  const stored = { status: 0, stdout: "stored\n", stderr: "" };
  for (const [command = "", ...argv] of Object.values(FOUR)) {
    let writes = false;
    const caller = {
      cwd: fx.repo,
      get env() {
        if (writes) {
          markWrite(late);
          writeFileSync(late, "late");
        }
        return env;
      },
    };
    const gate = gateCall(command, argv, caller, () => assert.fail("a replay runs nothing"));
    assert.ok(gate !== undefined, command);
    assert.deepEqual(gate.revalidate(stored, undefined), stored, command);
    writes = true;
    const message = "a stored result is checked without writing";
    assert.throws(() => gate.revalidate(stored, undefined), { message }, command);
    assert.equal(existsSync(late), false, command);
  }
});

void test("the forge range of one call is not in the next call's receipt", () => {
  const ranges = [{ head: "a" }, undefined];
  const seen = ranges.map((read) => {
    const gate = gateCall("scope", ["--base", fx.base], { cwd: fx.repo, env }, () => {
      if (read !== undefined) recordForgeRange(read);
      return { status: "handled", exitCode: 0, stdout: "", stderr: "" };
    });
    return gate?.run("ledger")?.forge_range;
  });
  assert.deepEqual(seen, ranges);
});

void test("a review-round replay stands below the cap and defers on a cap decision", () => {
  const args = keyed(pass);
  const first = call(false, args);
  add(round("r-1"));
  assert.deepEqual(call(false, args), first);
  assert.deepEqual(call(true, args), first);
  SPENT["a cap decision"]?.();
  assert.deepEqual(call(false, args), DEFERRED);
});

void test("a stale or missing selection receipt leaves the dispatch replay to Python", () => {
  assert.equal(call(true, keyed(bound)).status, 0);
  const lost = keyed([
    "dispatch-check",
    "--ref",
    "beds",
    "--selection",
    "gone",
    "--worker-run",
    "w",
  ]).with(-1, "k2");
  const refused = call(true, lost);
  assert.equal(refused.status, 1);
  assert.deepEqual(call(false, lost), refused);
});

void test("land-check: a settled effect stands only for its recorded forge range", () => {
  approve();
  const pr = join(state, "pr.json");
  assert.equal(call(true, [...adapted, "--write-receipt", pr]).status, 0);
  const args = keyed([...adapted, "--receipt", pr, "--operation", "queue"]);
  const first = call(true, args);
  assert.equal(first.status, 0, first.stdout);
  assert.ok(receipt().forge_range !== undefined);
  const effects = () => operations().filter((op) => op !== "read").length;
  const done = effects();
  assert.deepEqual(call(false, args), first);
  writeFileSync(live, JSON.stringify(range(fx.base)));
  const held = call(true, args);
  assert.equal(held.status, 3);
  assert.ok(held.stdout.includes("forge range changed since the recorded operation"), held.stdout);
  assert.deepEqual(call(false, args), held);
  writeFileSync(live, "{}");
  assert.deepEqual(call(false, args), call(true, args));
  assert.equal(effects(), done);
});

void test("land-check: an adapter preflight replays only over its approved range", () => {
  approve();
  const args = keyed([...adapted, "--write-receipt", join(state, "pr.json")]);
  const first = call(true, args);
  assert.equal(first.status, 0, first.stdout);
  assert.deepEqual(call(false, args), first);
  writeFileSync(live, JSON.stringify(range(fx.base)));
  const held = call(true, args);
  assert.notEqual(held.status, 0);
  assert.deepEqual(call(false, args), held);
});

void test("land-check: a keyed plan transfer is always left to Python", () => {
  const reviewed = { ...cleanRow("beds", fx.base, fx.head, "rev-1"), ref_identity: local };
  const { repo, ref, base, head, ts, ref_identity } = reviewed as Record<string, unknown>;
  const by = { model: "gpt-5.4", role: "implementer" };
  add({ event: "implementation", repo, ref, base, head, ts, ref_identity, ...by });
  add(reviewed);
  const args = keyed([...adapted, "--write-receipt", join(state, "pr.json"), "--plan-ref=beds"]);
  assert.deepEqual(call(false, args), DEFERRED);
  assert.deepEqual(operations(), []);
  const first = call(true, args);
  assert.equal(first.status, 0, first.stdout + first.stderr);
  assert.deepEqual(call(false, args), DEFERRED);
  assert.deepEqual(operations(), ["read"]);
  assert.deepEqual(call(true, args), first);
});

void test("both engines record the same outputs for a round over a range and for a plan", () => {
  const plan = [checked[0] ?? "", "--plan", ...checked.slice(1)];
  for (const args of [recorded, plan]) {
    const seen = [true, false].map((python) => {
      rmSync(store, { recursive: true, force: true });
      writeFileSync(ledger, "");
      approve();
      const { status, stdout } = call(python, keyed(args));
      const { streams, files } = receipt();
      return {
        status,
        stdout,
        streams,
        files: files?.filter(({ path }) => !path.endsWith("-cache.json")),
        events: rows().map(({ event }) => event),
      };
    });
    assert.equal(seen[0]?.status, 0);
    assert.deepEqual(seen[1], seen[0]);
  }
});

void test("a receipt written over the ledger is an output file on both engines", () => {
  const seen = [true, false].map((python) => {
    fresh();
    approve();
    const first = call(python, keyed([...adapted, "--write-receipt", ledger]));
    const { streams, files } = receipt();
    return { first, streams, files };
  });
  assert.deepEqual(seen[0]?.files, [{ path: ledger, transient: true }]);
  assert.deepEqual(seen[1], seen[0]);
});

void test("a round that rotates the ledger names the ledger alone on both engines", () => {
  const seen = [true, false].map((python) => {
    fresh();
    writeFileSync(
      fx.assets,
      ASSETS.replace("preferences:", "preferences:\n  ledger: {rotate_bytes: 10}"),
    );
    add({ ts: "2026-12-01T00:00:00Z", event: "friction", note: "old" });
    const first = call(python, keyed(recorded));
    assert.equal(first.status, 0, first.stdout + first.stderr);
    assert.ok(existsSync(`${ledger}.archive-0000000000000001`));
    const { streams, files } = receipt();
    return { first, streams, files: files?.filter(({ path }) => !path.endsWith("-cache.json")) };
  });
  assert.deepEqual(seen[0]?.streams, [ledger]);
  assert.deepEqual(seen[1], seen[0]);
});

void test("land-check: a held first run completes its receipt with the gate index", () => {
  const args = keyed([...manual, "--base", fx.base, "--head", fx.head]);
  const first = call(false, args);
  assert.equal(first.status, 3, first.stdout + first.stderr);
  const { streams, files } = receipt();
  rmSync(state, { recursive: true });
  mkdirSync(state);
  writeFileSync(fx.assets, ASSETS);
  writeFileSync(ledger, "");
  assert.deepEqual(call(true, args), first);
  const cached = (path: string) => path.endsWith("-cache.json");
  assert.deepEqual(streams, receipt().streams);
  assert.deepEqual(
    files,
    receipt().files?.filter(({ path }) => !cached(path)),
  );
});

void test("a dispatch on a fresh host records the host-id it creates", () => {
  const xdg = join(state, "xdg");
  const files = [true, false].map((python) => {
    for (const dir of [xdg, store]) rmSync(dir, { recursive: true, force: true });
    assert.equal(call(python, keyed(pick), { XDG_STATE_HOME: xdg, AO_HOST_ID: "" }).status, 0);
    return receipt().files?.filter(({ path }) => !path.endsWith("-cache.json"));
  });
  const path = join(xdg, "agent-orchestration", "host-id");
  assert.deepEqual(files[0], [{ path, transient: false }]);
  assert.deepEqual(files[1], files[0]);
});

void test("an override leaves a keyed gate and its stored success to Python", () => {
  for (const [args, value] of [
    [pick, "python"],
    [pick, "typo"],
    [pass, "python"],
  ] as const) {
    rmSync(store, { recursive: true, force: true });
    const runtime = `runtime: {slice_overrides: {${args[0]}: ${value}}}`;
    writeFileSync(fx.assets, ASSETS.replace("preferences:", `preferences:\n  ${runtime}`));
    assert.deepEqual(call(false, keyed(args)), DEFERRED);
    assert.equal(existsSync(store), false);
    assert.equal(written(), 0);
  }
  writeFileSync(fx.assets, ASSETS);
  assert.equal(call(false, keyed(pick)).status, 0);
  const runtime = "runtime: {slice_overrides: {select: python}}";
  writeFileSync(fx.assets, ASSETS.replace("preferences:", `preferences:\n  ${runtime}`));
  assert.deepEqual(call(false, keyed(pick)), DEFERRED);
});

void test("keyed review revalidation accepts CRLF without writing", () => {
  writeFileSync(ledger, '{"event":"note","ref":"elsewhere"}\r\n');
  const args = keyed(pass);
  const first = call(true, args);
  assert.equal(first.status, 0, first.stderr);
  const before = readFileSync(ledger);
  assert.deepEqual(call(false, args, { AO_ALLOW_PYTHON: "0" }), first);
  assert.deepEqual(readFileSync(ledger), before);
});

void test("keyed review leaves matching padded history to Python without writing", () => {
  const args = keyed(pass.map((arg) => (arg === "beds" ? "  beds  " : arg)));
  const first = call(true, args);
  assert.equal(first.status, 0, first.stderr);
  const before = readFileSync(ledger);
  assert.deepEqual(call(false, args), DEFERRED);
  assert.deepEqual(readFileSync(ledger), before);
});
