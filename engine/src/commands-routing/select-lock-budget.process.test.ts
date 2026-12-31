// One `select` command against a busy reviews lock, and the ledger rows that make a tracked
// implementer pick read again.
import assert from "node:assert/strict";
import {
  appendFileSync,
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  realpathSync,
  mkdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import test from "node:test";

import {
  fixture,
  jsonLine,
  provenRound,
  pythonSelect,
  type Box,
} from "../../tooling/parity/select-journal-fixture.ts";
import { quoteSingleLine } from "../commands/assets/lock.ts";
import { gatesLockPath, reviewsLockPath } from "../commands/landing/forge/state-files.ts";
import { LEDGER_LOCK } from "../commands/ledger/store.ts";
import { reviewsLockBudget } from "../commands/review/reviews-lock.ts";
import { tryLockDb } from "../commands/shared/lock-db.ts";
import { invocation } from "../slice-router/wire-root.ts";
import { runSelect } from "./entry.ts";

const PULL = "github.com/acme/orchard#7";
const OFFERS = "claude:claude-opus-5-5,codex:gpt-6-2-sol";
const LEVEL = ["--complexity", "standard", "--risk", "low", "--available", OFFERS];
const IMPLEMENTER = ["--role", "implementer", ...LEVEL, "--ref", PULL];
const REVIEWER = [
  "--role",
  "reviewer",
  "--implementer",
  "claude-opus-5-5",
  ...LEVEL,
  "--ref",
  PULL,
];
const BOUND = ["--run-id", "turn-1"];

const lockOf = (b: Box) => reviewsLockPath(realpathSync.native(b.ledger));
function hold(path: string) {
  closeSync(openSync(path, "a", 0o600));
  const held = tryLockDb(path);
  assert.ok(held !== undefined, "the lock is not free");
  return held;
}
function assertBusy(
  result: ReturnType<typeof runSelect>,
  name: string,
  path: string,
  args: readonly string[],
  lead: readonly string[] = [],
) {
  assert.equal(result.kind, "handled", JSON.stringify(result));
  assert.equal(result.exitCode, 1, result.stdout);
  assert.equal(result.stderr, "");
  assert.ok(result.stdout.includes(`action: ${name} lock busy (${path})`), result.stdout);
  assert.ok(result.stdout.includes("shared lock wait budget exhausted (200 ms)"), result.stdout);
  const command = ["orch.py", ...lead, "select", ...args].map(quoteSingleLine).join(" ");
  assert.ok(result.stdout.includes(`rerun ${command}`), result.stdout);
  assert.ok(result.stdout.includes("AO_REVIEWS_LOCK_TIMEOUT_MS"), result.stdout);
  assert.ok(!result.stdout.includes("restore ledger access"), result.stdout);
}
const withLimit = (b: Box) => ({ ...b.env.env, AO_REVIEWS_LOCK_TIMEOUT_MS: "200" });

for (const [name, args, rows] of [
  ["reviewer", REVIEWER, []],
  ["implementer", IMPLEMENTER, []],
  ["capped reviewer", REVIEWER, [0, 1, 2].map((at) => provenRound(at))],
] as const)
  await test(`a reviews lock held past the budget stops a ${name} select with exit 1`, () =>
    fixture((b) => {
      const start = rows.map((row) => jsonLine(row)).join("");
      writeFileSync(b.ledger, start);
      const held = hold(lockOf(b));
      try {
        const env = withLimit(b);
        const lockBudget = reviewsLockBudget(env);
        const lockMeter = { waitMs: 0, attempts: 0 };
        const result = runSelect([...args, ...BOUND], { ...b.env, env, lockBudget, lockMeter });
        assertBusy(result, "reviews", lockOf(b), [...args, ...BOUND]);
        assert.ok(lockBudget.lockWaitMs >= 200, String(lockBudget.lockWaitMs));
        assert.deepEqual(lockMeter, { waitMs: lockBudget.lockWaitMs, attempts: 1 });
        assert.equal(readFileSync(b.ledger, "utf8"), start);
      } finally {
        held.release();
      }
    }));

await test("a gates lock held past the budget stops an unbound implementer select too", () =>
  fixture((b) => {
    const index = realpathSync.native(b.ledger) + ".gates.json";
    const entry = { gate: "select", ref: "orchard/PR-99", reason: "stop-3", inputs: null };
    writeFileSync(
      index,
      JSON.stringify({ "select:orchard/PR-99": { ...entry, grants: {}, followups: [] } }) + "\n",
    );
    const held = hold(gatesLockPath(index));
    try {
      const lockMeter = { waitMs: 0, attempts: 0 };
      const result = runSelect(IMPLEMENTER, { ...b.env, env: withLimit(b), lockMeter });
      assert.ok(lockMeter.waitMs >= 200, String(lockMeter.waitMs));
      assertBusy(result, "gates", gatesLockPath(index), IMPLEMENTER);
      assert.equal(readFileSync(b.ledger, "utf8"), "");
    } finally {
      held.release();
    }
  }));

await test("attempts share one budget, and the lock is free while select reads again", (t) =>
  fixture((b) => {
    const waits: number[][] = [];
    const wait = Atomics.wait.bind(Atomics) as (...args: unknown[]) => "timed-out";
    let held: ReturnType<typeof hold> | undefined;
    t.mock.method(Atomics, "wait", (...args: unknown[]) => {
      const mine = waits.at(-1) ?? [];
      mine.push(Number(args[3]));
      // The first holder lets go after about 75 ms, leaving a round of the same pull request.
      if (waits.length === 1 && mine.length === 4) {
        appendFileSync(b.ledger, jsonLine(provenRound(0)));
        held?.release();
      }
      return wait(...args);
    });
    let reloads = 0;
    const env = withLimit(b);
    const lockBudget = reviewsLockBudget(env);
    const result = runSelect([...IMPLEMENTER, ...BOUND], {
      ...b.env,
      env,
      lockBudget,
      selectHooks: {
        beforeLock: () => {
          waits.push([]);
          held = hold(lockOf(b));
        },
        onReload: () => {
          reloads++;
          hold(lockOf(b)).release();
        },
      },
    });
    held?.release();
    assertBusy(result, "reviews", lockOf(b), [...IMPLEMENTER, ...BOUND]);
    assert.deepEqual([reloads, waits.length], [1, 2]);
    const [first = 0, second = 0] = waits.map((all) => all.reduce((sum, ms) => sum + ms, 0));
    assert.ok(first >= 56 && first + second <= 201, `${first} + ${second}`);
    assert.ok(lockBudget.lockWaitMs >= 200, String(lockBudget.lockWaitMs));
    assert.equal(readFileSync(b.ledger, "utf8"), jsonLine(provenRound(0)));
  }));

await test("the ledger writer spends the reviews lock's remaining budget", (t) =>
  fixture((b) => {
    const path = realpathSync.native(b.ledger) + LEDGER_LOCK;
    const ledger = hold(path);
    const reviews = hold(lockOf(b));
    const wait = Atomics.wait.bind(Atomics);
    let reviewsWait = 0;
    let ledgerWait = 0;
    t.mock.method(
      Atomics,
      "wait",
      (array: Int32Array, index: number, value: number, ms: number) => {
        if (reviewsWait < 45) {
          reviewsWait += ms;
          if (reviewsWait >= 45) reviews.release();
        } else {
          // Fail promptly if the ledger starts a fresh, independent wait.
          ledgerWait += ms;
          assert.ok(reviewsWait + ledgerWait <= 201, `${reviewsWait} + ${ledgerWait}`);
        }
        return wait(array, index, value, ms);
      },
    );
    try {
      const lockMeter = { waitMs: 0, attempts: 0 };
      const result = runSelect([...REVIEWER, ...BOUND], { ...b.env, env: withLimit(b), lockMeter });
      assertBusy(result, "ledger", path, [...REVIEWER, ...BOUND]);
      assert.ok(ledgerWait > 0);
      assert.ok(lockMeter.waitMs >= 200, String(lockMeter.waitMs));
      assert.equal(readFileSync(b.ledger, "utf8"), "");
    } finally {
      reviews.release();
      ledger.release();
    }
  }));

await test("a fresh select creates its ledger in a writable directory", () =>
  fixture((b) => {
    unlinkSync(b.ledger);
    const result = runSelect([...REVIEWER, ...BOUND], b.env);
    assert.equal(result.kind, "handled", JSON.stringify(result));
    assert.equal(result.exitCode, 0, result.stdout);
    assert.ok(readFileSync(b.ledger, "utf8").includes('"event":"select-receipt"'));
  }));

await test("an unsafe ledger lock sidecar defers before opening the reviews lock", () =>
  fixture((b) => {
    mkdirSync(b.ledger + LEDGER_LOCK + "-journal");
    const result = runSelect([...REVIEWER, ...BOUND], b.env);
    assert.deepEqual(result, { kind: "defer", reason: "Python names an unsafe lock sidecar" });
    assert.ok(!existsSync(lockOf(b)));
    assert.ok(!existsSync(b.ledger + LEDGER_LOCK));
  }));

const EXHAUSTED_ASSETS = [
  "version: 1",
  "providers:",
  "  - id: claude",
  "    status: exhausted",
  "  - id: codex",
  "    status: exhausted",
  "",
].join("\n");

for (const [name, lockPath] of [
  ["reviews", lockOf],
  ["gates", (b: Box) => gatesLockPath(realpathSync.native(b.ledger) + ".gates.json")],
  ["ledger", (b: Box) => realpathSync.native(b.ledger) + LEDGER_LOCK],
] as const) {
  await test(`quota holds report a busy ${name} lock before recording a follow-up`, (t) =>
    fixture((b) => {
      writeFileSync(b.env.assetsPath, EXHAUSTED_ASSETS);
      const path = lockPath(b);
      const held = hold(path);
      // Bound the old gate/ledger waits when this test runs against the base branch.
      const wait = Atomics.wait.bind(Atomics);
      let waited = 0;
      t.mock.method(
        Atomics,
        "wait",
        (array: Int32Array, index: number, value: number, ms: number) => {
          waited += ms;
          if (waited > 201) held.release();
          return wait(array, index, value, ms);
        },
      );
      try {
        const args = [...IMPLEMENTER, ...BOUND];
        assertBusy(runSelect(args, { ...b.env, env: withLimit(b) }), name, path, args);
        assert.equal(readFileSync(b.env.assetsPath, "utf8"), EXHAUSTED_ASSETS);
        assert.equal(readFileSync(b.ledger, "utf8"), "");
        assert.ok(!existsSync(b.ledger + ".gates.json"));
      } finally {
        held.release();
      }
    }));
}

for (const extra of [BOUND, []]) {
  await test(`a quota hold records its follow-up and gate when all locks are free (${extra.length ? "bound" : "unbound"})`, () =>
    fixture((b) => {
      writeFileSync(b.env.assetsPath, EXHAUSTED_ASSETS);
      const args = [...IMPLEMENTER, ...extra];
      const result = runSelect(args, { ...b.env, env: withLimit(b) });
      assert.equal(result.kind, "handled", JSON.stringify(result));
      assert.equal(result.exitCode, 4);
      assert.ok(readFileSync(b.env.assetsPath, "utf8").includes("kind: resume"));
      const [line = ""] = readFileSync(b.ledger, "utf8").split("\n");
      assert.equal((JSON.parse(line) as { event: string }).event, "gate");
      assert.ok(existsSync(b.ledger + ".gates.json"));
    }));
}

const stamp = (minutes: number) =>
  new Date(Date.now() + minutes * 60_000).toISOString().replace("Z", "+00:00");
const foreign = { ts: stamp(-1), repo: "grove", ref: "#999" };
const cooldown = {
  event: "capacity",
  ts: stamp(-5),
  until: stamp(60),
  provider: "codex",
  model: "gpt-6-2-sol",
};
const finished = { ...foreign, event: "complete", provider: "codex", model: "gpt-6-2-sol" };
const round = { ...foreign, event: "review-round", round: 1 };
type Row = Record<string, unknown>;
const cells: readonly [string, reloads: 0 | 1, row: Row, before?: Row][] = [
  ["a usage row", 0, { event: "usage", ts: stamp(-1), provider: "codex" }],
  ["a gate row", 0, { event: "gate", ts: stamp(-1), repo: "orchard", ref: "#7" }],
  ["a quota sample", 0, { event: "quota-sample", ts: stamp(-1), provider: "codex" }],
  ["a round of another repository", 0, round],
  ["a round of another pull request", 0, { ...provenRound(0, 8), ref: "#8" }],
  ["a foreign completion without a cooldown", 0, { ...finished, outcome: "ok" }],
  ["a plain foreign failure", 0, { ...foreign, event: "failure" }],
  ["a round of its own pull request", 1, provenRound(0)],
  [
    "a dispatch of its own pull request",
    1,
    { ...foreign, event: "dispatch", repo: "orchard", ref: "#7" },
  ],
  ["the same number in another repository (ref_shadow)", 1, { ...round, ref: "#7" }],
  ["its own run ID on another item", 1, { ...round, run_id: "turn-1" }],
  ["a global event", 1, { event: "identity-correction", ts: stamp(-1) }],
  ["a new cooldown", 1, cooldown],
  ["a foreign completion while a cooldown is active", 1, { ...finished, outcome: "ok" }, cooldown],
  ["capability evidence of a failure", 1, { ...foreign, event: "failure", field: "model" }],
  [
    "capability evidence of a check",
    1,
    { ...foreign, event: "dispatch-check", missing: ["model"] },
  ],
];
for (const [bound, extra] of [
  ["bound", BOUND],
  ["unbound", []],
] as const)
  for (const [name, reloads, row, before] of cells) {
    // Without a run ID the pick has none to match, and no lock marks the point to append at.
    if (bound === "unbound" && "run_id" in row && row["run_id"] === "turn-1") continue;
    await test(`tracked implementer select (${bound}): ${name} reloads ${reloads} times`, () =>
      fixture((b) => {
        const start = before === undefined ? "" : jsonLine(before);
        writeFileSync(b.ledger, start);
        let [seen, appended] = [0, false];
        const change = () => {
          if (appended) return;
          appended = true;
          appendFileSync(b.ledger, jsonLine(row));
        };
        const args = [...IMPLEMENTER, ...extra];
        const result = runSelect(args, {
          ...b.env,
          ...(bound === "bound" ? {} : { env: appendWhenRead(b.env.env, change) }),
          selectHooks: {
            beforeLock: change,
            onReload: () => {
              seen++;
            },
          },
        });
        assert.ok(appended);
        assert.equal(seen, reloads);
        // The answer is the one a fresh call gives on the ledger after the change.
        writeFileSync(b.ledger, start + jsonLine(row));
        assert.deepEqual(result, runSelect(args, b.env));
        if (reloads === 0) assert.equal(result.kind === "handled" && result.exitCode, 0);
      }));
  }

/** An environment whose `TZ`, first read after the ranking, runs `change`. */
function appendWhenRead(env: Box["env"]["env"], change: () => void): Box["env"]["env"] {
  return {
    ...env,
    get TZ() {
      if (new Error("stack").stack?.includes("record-selection.ts") === true) change();
      return process.env.TZ;
    },
  };
}

await test("harness action after a reviews lock timeout retains the caller argv", () =>
  fixture((b) => {
    const args = [...REVIEWER, ...BOUND];
    const lead = ["--harness=demo"];
    const call = invocation([...lead, "select", ...args], withLimit(b));
    const held = hold(lockOf(b));
    try {
      const p = pythonSelect({ ...b, env: { ...b.env, env: withLimit(b) } }, args, false, lead);
      const result = runSelect(args, { ...b.env, ...call });
      assert.equal(result.kind, "handled");
      assert.equal(result.exitCode, p.status);
      assert.equal(result.stderr, p.stderr);
      assert.equal(p.stdout, "action: restore ledger access and rerun select\n");
      assertBusy(result, "reviews", lockOf(b), args, lead);
      assert.equal(readFileSync(b.ledger, "utf8"), "");
    } finally {
      held.release();
    }
  }));
