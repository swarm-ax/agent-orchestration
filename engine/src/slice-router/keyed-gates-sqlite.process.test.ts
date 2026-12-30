import assert from "node:assert/strict";
import { chmodSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { cleanRow } from "../commands/landing/node-compositor-fixture.test.ts";
import {
  adapted,
  add,
  approve,
  call,
  checked,
  DEFERRED,
  fx,
  keyed,
  ledger,
  live,
  operations,
  pass,
  pick,
  range,
  receipts,
  REF,
  round,
  state,
  store,
} from "./keyed-gates-fixture.test.ts";

// A stored gate result replayed from both receipt stores (#618). Python makes each receipt, because
// only its first runs record a forge range; the same bytes are then read by file-flock and SQLite.
const hook = new URL("../../tooling/tests/receipt-backend-hook.ts", import.meta.url).href;
const SQLITE = { AO_IDEMPOTENCY_BACKEND: "sqlite", NODE_OPTIONS: `--import=${hook}` };
const pr = join(state, "pr.json");
const preflight = [...adapted, "--write-receipt", pr];
const settled = [...adapted, "--receipt", pr, "--operation", "queue"];
const move = () => writeFileSync(live, JSON.stringify(range(fx.base)));
const patch = (text: string) => () => {
  const path = join(store, receipts()[0] ?? "");
  const body = readFileSync(path, "utf8");
  assert.ok(body.includes('"forge_range": {'), body);
  writeFileSync(path, body.replace('"forge_range": {', `"forge_range": {${text}, `));
};

type Case = { args: string[]; setup?: () => void; later?: () => void; status: number };
const queue = { args: settled, setup: () => assert.equal(call(true, preflight).status, 0) };
/** `status` is what file-flock answers: the stored 0, a new hold, or 97 for Python's. */
const CASES: Record<string, Case> = {
  "a settled effect over its recorded range": { ...queue, status: 0 },
  "a settled effect whose range moved": { ...queue, later: move, status: 3 },
  "a settled effect whose range cannot be read": {
    ...queue,
    later: () => writeFileSync(live, "{}"),
    status: 3,
  },
  "a preflight over its approved range": { args: preflight, status: 0 },
  "a preflight whose range moved": { args: preflight, later: move, status: 3 },
  "a recorded range JavaScript would reorder": { ...queue, later: patch('"7": 1'), status: 97 },
  "a recorded range with NaN": { ...queue, later: patch('"extra": NaN'), status: 97 },
  "a decision that still passes": { args: checked, status: 0 },
  "a decision a later review holds": {
    args: checked,
    later: () =>
      add({
        ...cleanRow(REF, fx.base, fx.head, "rev-16"),
        result: "findings",
        ts: "2026-12-26T10:00:00Z",
      }),
    status: 3,
  },
  "a dispatch below its budget": { args: pick, later: () => add(round("r-1")), status: 0 },
  "a dispatch with a spent budget": {
    args: pick,
    later: () => ["r-1", "r-2", "r-3"].forEach((id) => add(round(id))),
    status: 97,
  },
  "a review pass": { args: pass, status: 0 },
  "a review pass after a cap decision": {
    args: pass,
    later: () => add(round("c-1", { event: "review-cap", decision: "final-review" })),
    status: 97,
  },
};

/** Replaces the receipt directory with a SQLite store that holds the same receipt. */
function toSqlite(): string {
  const [file = ""] = receipts();
  const body = readFileSync(join(store, file), "utf8");
  rmSync(store, { recursive: true });
  // A recorded refusal writes no ledger row and creates the store.
  const seed = keyed(["review-round", "--ref", "beds"]).with(-1, "seed");
  assert.equal(call(false, seed, SQLITE).status, 1);
  const db = new DatabaseSync(store);
  db.prepare("INSERT INTO receipts (name, body, finished, written_ms) VALUES (?, ?, 1, ?)").run(
    file.replace(".json", ""),
    body,
    Date.now(),
  );
  db.close();
  chmodSync(store, 0o600);
  return body;
}

for (const [label, { args, setup, later, status }] of Object.entries(CASES))
  void test(`${label}: SQLite answers as file-flock does`, () => {
    approve();
    setup?.();
    const first = call(true, keyed(args));
    assert.equal(first.status, 0, first.stdout + first.stderr);
    later?.();
    const effects = () => operations().filter((op) => op !== "read").length;
    const done = [effects(), readFileSync(ledger, "utf8")];
    const flock = call(false, keyed(args));
    assert.equal(flock.status, status, flock.stdout + flock.stderr);
    if (status === 0) assert.deepEqual(flock, first);
    const body = toSqlite();
    const sqlite = call(false, keyed(args), SQLITE);
    if (status === DEFERRED.status) {
      assert.deepEqual(flock, DEFERRED);
      assert.equal(sqlite.status, 1);
      assert.ok(sqlite.stdout.startsWith("action: inspect the recorded result"), sqlite.stdout);
    } else assert.deepEqual(sqlite, flock);
    assert.deepEqual([effects(), readFileSync(ledger, "utf8")], done);
    const db = new DatabaseSync(store);
    const kept = db.prepare("SELECT body FROM receipts WHERE finished = 1").all();
    db.close();
    assert.ok(kept.some((row) => row["body"] === body));
  });
