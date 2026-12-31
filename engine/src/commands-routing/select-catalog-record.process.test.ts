// `orch.py select --ref --run-id --catalog`, against Python.
// Answered: one receipt for an implementer or reviewer item, its cap hold, a reused run ID, and a
// catalog that cannot be opened. Inputs changed before the lock are ranked again under it.
// Deferred unchanged, with no output, lock or write: every other recording form, an unsupported
// input, a quota hold and a gate already pending.
// Never: a receipt ranked from a replaced catalog, a defer once the lock is held, a blocking open.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";

import {
  createBox,
  jsonLine,
  provenRound,
  pythonSelect,
  type Box,
} from "../../tooling/parity/select-journal-fixture.ts";
import { gatesLockPath, reviewsLockPath } from "../commands/landing/forge/state-files.ts";
import { LEDGER_LOCK } from "../commands/ledger/store.ts";
import { holdLockDb } from "../commands/shared/lock-db.ts";
import { skillFile } from "../skill-dir.ts";
import { resetWrite } from "../slice-router/wrote.ts";
import { runSelect } from "./entry.ts";

const rated = (id: string, family: string, score: number): string =>
  [
    `  - id: ${id}`,
    `    name: ${id}`,
    `    family: ${family}`,
    "    rating: rated",
    "    source: example",
    "    cost: normal",
    `    scores: {high: ${score}}`,
    "    strengths: [general-coding, code-review]",
    "",
  ].join("\n");
const catalogOf = (a: number, b: number): string =>
  [
    "version: 1",
    "index_versions:",
    '  example: {name: Example, source: "https://example.invalid/r", retrieved: 2026-11-20}',
    "models:",
    rated("engine-a", "family-a", a) + rated("engine-b", "family-b", b),
  ].join("\n");
const catalog = catalogOf(65, 66);

/** An overlay `check` accepts beside the shipped catalog: its index is one of that catalog's. */
const overlay = ("models:\n" + rated("engine-a", "family-a", 1)).replace("example", "aa-v5.0.1");

const NOW = "2026-11-20T21:00:00Z";
const sized = [
  ...["--complexity", "hard", "--risk", "medium"],
  ...["--available", "claude:engine-a,codex:engine-b", "--now", NOW],
];
const roles = {
  implementer: sized,
  reviewer: ["--role", "reviewer", "--implementer", "engine-a", ...sized],
};
const forge = "github.com/acme/orchard#7";
const item = ["--ref", forge, "--run-id", "turn-1"];
const flagged = ["--catalog", "alt.yaml"];
const plain = [...roles.implementer, ...item, ...flagged];
const local = (b: Box) => join(dirname(b.env.assetsPath), "catalog.local.yaml");
const index = (b: Box) => b.ledger + ".gates.json";

function boxed(t: TestContext, rawLedger = ""): Box {
  const b = createBox({ rawLedger });
  t.after(() => rmSync(b.root, { recursive: true, force: true }));
  writeFileSync(join(b.work, "alt.yaml"), catalog);
  return b;
}

/** An independent copy of the state, at its own root. */
function twin(t: TestContext, b: Box): Box {
  const copy = createBox({ rawLedger: "" });
  t.after(() => rmSync(copy.root, { recursive: true, force: true }));
  for (const name of ["home", "work"]) {
    rmSync(join(copy.root, name), { recursive: true });
    cpSync(join(b.root, name), join(copy.root, name), { recursive: true });
  }
  return copy;
}

const VOLATILE = /"(ts|idempotency_key)":"[^"]*"/g;
/** What a call leaves beside the ledger; SQLite locks and derived caches by name only. */
function state(b: Box) {
  const folder = dirname(b.ledger);
  return readdirSync(folder, { recursive: true, encoding: "utf8" })
    .filter(
      (name) =>
        !/^(state|cache|config|plans|assets\.yaml|catalog\.local|ledger\.jsonl\.selection-cache)/.test(
          name,
        ),
    )
    .sort()
    .map((name) => [
      name,
      name.endsWith(".sqlite")
        ? ""
        : readFileSync(join(folder, name), "utf8").replaceAll(VOLATILE, '"$1":""'),
    ]);
}

type Shown = { status: number | null; stdout: string; stderr: string };
function native(b: Box, args: string[]): Shown {
  resetWrite();
  const result = runSelect(args, b.env);
  if (result.kind !== "handled") assert.fail(JSON.stringify(result));
  return { status: result.exitCode, stdout: result.stdout, stderr: result.stderr };
}
function python(b: Box, args: string[]): Shown {
  const { status, stdout, stderr } = pythonSelect(b, args);
  return { status, stdout, stderr };
}

/** Python opens each input after the lock, so an event at the lock is one before its call. */
function same(t: TestContext, b: Box, args: string[], atLock?: (b: Box) => void): Shown {
  const other = twin(t, b);
  let locked = 0;
  b.env.selectHooks = {
    beforeLock: () => {
      if (locked++ === 0) atLock?.(b);
    },
  };
  const got = native(b, args);
  if (atLock !== undefined) assert.equal(locked, 1, "one lock");
  atLock?.(other);
  assert.deepEqual(got, python(other, args));
  assert.deepEqual(state(b), state(other));
  return got;
}

function defers(b: Box, args: string[]): string {
  resetWrite();
  b.env.selectHooks = { beforeLock: () => assert.fail("entered lock path") };
  const before = state(b);
  const result = runSelect(args, b.env);
  assert.equal(result.kind, "defer", JSON.stringify(result));
  assert.deepEqual(state(b), before);
  return result.kind === "defer" ? result.reason : "";
}

const rows = (b: Box) =>
  readFileSync(b.ledger, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);

for (const [role, args] of Object.entries(roles))
  for (const ref of [forge, "#7", "api"])
    await test(`--catalog records the ${role} receipt of ${ref}`, (t) => {
      const b = boxed(t);
      const run = ["--ref", ref, "--run-id", "turn-1", ...flagged];
      const got = same(t, b, [...args, ...run]);
      assert.equal(got.status, 0, got.stdout);
      assert.deepEqual(
        rows(b).map((row) => row["rung"]),
        [role === "reviewer" ? "codex:engine-b@high" : "claude:engine-a@high"],
      );
    });

await test("the shipped catalog, a local overlay and an unrelated gate record alike", (t) => {
  const offers = ["--available", "claude:claude-opus-5-5,codex:gpt-6-2-sol"];
  const shipped = `--catalog=${skillFile("catalog.yaml")}`;
  same(t, boxed(t), [...roles.implementer, ...offers, ...item, shipped]);
  const b = boxed(t);
  writeFileSync(local(b), overlay);
  same(t, b, plain);
  assert.equal(rows(b)[0]?.["rung"], "codex:engine-b@high");
  writeFileSync(index(b), gateIndex("item-" + "0".repeat(24)));
  same(t, b, [...plain, "--run-id", "turn-2"]);
});

const lockEvents: Record<string, (b: Box) => void> = {
  "F5 a removed catalog": (b) => rmSync(join(b.work, "alt.yaml")),
  "F5 a catalog replaced by a directory": (b) => {
    rmSync(join(b.work, "alt.yaml"));
    mkdirSync(join(b.work, "alt.yaml"));
  },
  "F5 a local overlay replaced by a directory": (b) => mkdirSync(local(b)),
  "F8 a mutated catalog": (b) => writeFileSync(join(b.work, "alt.yaml"), catalogOf(1, 66)),
  "F8 a replaced catalog": (b) => {
    writeFileSync(join(b.work, "next"), catalogOf(1, 66));
    renameSync(join(b.work, "next"), join(b.work, "alt.yaml"));
  },
  "F8 a new local overlay": (b) => writeFileSync(local(b), overlay),
  "F8 a new plan": (b) =>
    writeFileSync(join(dirname(b.ledger), "plans", "new.md"), "# P\n\n## Current state\n"),
  "a run ID another call used": (b) => {
    writeFileSync(b.ledger, jsonLine({ event: "select-receipt", run_id: "turn-1" }));
  },
  "a removed catalog and a used run ID": (b) => {
    writeFileSync(b.ledger, jsonLine({ event: "select-receipt", run_id: "turn-1" }));
    rmSync(join(b.work, "alt.yaml"));
  },
  "a review cap": (b) =>
    writeFileSync(b.ledger, [0, 1, 2].map((at) => jsonLine(provenRound(at))).join("")),
  "a gate left pending": (b) => writeFileSync(index(b), gateIndex(forge)),
};
for (const [name, event] of Object.entries(lockEvents))
  await test(`${name} at the lock is what Python ranks`, (t) => {
    const got = same(t, boxed(t), plain, event);
    assert.ok(got.stdout.includes("action: "), got.stdout);
  });

await test("the review cap repeats --catalog", (t) => {
  const b = boxed(t, [0, 1, 2].map((at) => jsonLine(provenRound(at))).join(""));
  const got = same(t, b, plain);
  assert.equal(got.status, 3, got.stdout);
  assert.ok(got.stdout.includes("--catalog alt.yaml"), got.stdout);
});

await test("F6 an input Python cannot rank natively under the lock stops without a defer", (t) => {
  const alt = (b: Box) => join(b.work, "alt.yaml");
  const changes: [string, (b: Box) => void][] = [
    ["not a regular file", (b) => (rmSync(alt(b)), execFileSync("mkfifo", [alt(b)]))],
    ["unsupported catalog", (b) => writeFileSync(alt(b), "models: [\n")],
    ["dangling input", (b) => symlinkSync("absent", local(b))],
  ];
  for (const [reason, change] of changes) {
    const b = boxed(t);
    b.env.selectHooks = { beforeLock: () => change(b) };
    assert.deepEqual(native(b, plain), {
      status: 1,
      stdout: "action: select inputs changed while waiting for the reviews lock; rerun select\n",
      stderr: "",
    });
    assert.deepEqual(rows(b), []);
    // The rerun it asks for settles the input before the lock.
    assert.equal(defers(b, plain), reason);
  }
});

await test("every unsupported recording defers before it reads, locks or writes", (t) => {
  const b = boxed(t);
  mkdirSync(join(b.work, "boards"));
  const reason = "recording with alternate select inputs";
  const absent = ["--catalog", "absent"];
  const forms = [
    ["--ref", "api", ...absent],
    ["--run-id", "turn-1", ...absent],
    ["--ref", " ", "--run-id", "turn-1", ...absent],
    [...item, "--plans-dir", "boards"],
    [...item, ...absent, "--plans-dir", "boards"],
    [...item, ...absent, "--plan", "p.md"],
    [...item, ...absent, "--base", "HEAD"],
    [...item, ...absent, "--available", "@offers"],
    [...item, ...absent, "--override", "codex:engine-b@high", "--reason", "x"],
  ];
  for (const form of forms) assert.equal(defers(b, [...roles.implementer, ...form]), reason);
  const coordinator = ["--role", "orchestrator", "--coordination", "1", "--available", "a:b"];
  assert.equal(defers(b, [...coordinator, ...item, ...absent]), reason);
  execFileSync("mkfifo", [join(b.work, "fifo")]);
  for (const path of ["absent", "boards", "fifo", "./alt.yaml"])
    defers(b, [...roles.implementer, ...item, "--catalog", path]);
  execFileSync("mkfifo", [local(b)]);
  defers(b, plain);
  rmSync(local(b));
  writeFileSync(index(b), gateIndex(forge));
  assert.equal(defers(b, plain), "a pending select gate would resolve");
});

await test("a quota hold with --catalog defers before the lock", (t) => {
  const b = boxed(t);
  const assets = readFileSync(b.env.assetsPath, "utf8");
  const spent = "status: exhausted\n    resets_at: 2099-01-01T00:00:00Z";
  writeFileSync(b.env.assetsPath, assets.replaceAll("status: ok", spent));
  defers(b, plain);
});

function gateIndex(ref: string): string {
  const [gate, name] = ["select", `orchard/${ref}`];
  const entry = {
    ...{ gate, ref: name, reason: "hold", inputs: "0".repeat(64), grants: {} },
    ...{ retry_after: null, followups: [] },
  };
  return JSON.stringify({ [`${gate}:${name}`]: entry }) + "\n";
}

/** Runs one engine as its own process, so that a second writer can hold the locks it needs. */
function launch(b: Box, engine: "native" | "python", args: string[]) {
  const command =
    engine === "native"
      ? [process.execPath, join(import.meta.dirname, "..", "cli.ts")]
      : ["python3", skillFile("scripts/orch.py")];
  const handed = engine === "native" ? { AO_ALLOW_PYTHON: "0" } : { _AO_HANDED_OFF: "1" };
  const [file = "", ...rest] = command;
  const child = spawn(file, [...rest, "select", ...args], {
    cwd: b.work,
    env: { ...b.env.env, ...handed },
  });
  const shown: Shown = { status: null, stdout: "", stderr: "" };
  child.stdout.setEncoding("utf8").on("data", (text: string) => (shown.stdout += text));
  child.stderr.setEncoding("utf8").on("data", (text: string) => (shown.stderr += text));
  return new Promise<Shown>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (status) => resolve({ ...shown, status }));
  });
}
async function until(ready: () => boolean): Promise<void> {
  for (let tries = 0; !ready(); tries++) {
    assert.ok(tries < 1500, "the call never got there");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

// The receipt is out, and the gate step waits for the second writer that changes the state.
const afterReceipt: Record<string, (b: Box) => void> = {
  "a gate": () => undefined,
  "a gate and the split layout": (b) => {
    writeFileSync(b.ledger + ".order", "S");
    writeFileSync(b.ledger + ".usage.jsonl", "");
    const text = readFileSync(b.env.assetsPath, "utf8");
    writeFileSync(b.env.assetsPath, text + "preferences:\n  ledger:\n    layout: split\n");
  },
  "a linked index": (b) => {
    renameSync(index(b), index(b) + ".real");
    execFileSync("ln", ["-s", index(b) + ".real", index(b)]);
  },
};
for (const [name, change] of Object.entries(afterReceipt))
  await test(`${name} left by a second writer after the receipt resolves`, async (t) => {
    const first = boxed(t);
    writeFileSync(index(first), gateIndex("item-" + "0".repeat(24)));
    const second = twin(t, first);
    const shown: Shown[] = [];
    for (const [b, engine] of [
      [first, "native"],
      [second, "python"],
    ] as const) {
      const held = holdLockDb(gatesLockPath(index(b)));
      const call = launch(b, engine, plain);
      try {
        await until(() => readFileSync(b.ledger, "utf8").endsWith("\n"));
        writeFileSync(index(b), gateIndex(forge));
        change(b);
      } finally {
        held.release();
      }
      shown.push(await call);
    }
    assert.deepEqual(shown[0], shown[1]);
    assert.equal(shown[0]?.status, 0, shown[0]?.stdout);
    assert.equal(existsSync(index(first)), existsSync(index(second)));
    assert.deepEqual(state(first), state(second));
    assert.equal(rows(first).at(-1)?.["event"], "gate");
  });

// Each engine waits for a lock another call holds while that call changes the state.
const whileWaiting: Record<string, [(b: Box) => string, (b: Box) => void, string]> = {
  "changes the catalog before the reviews lock": [
    (b) => reviewsLockPath(b.ledger),
    (b) => writeFileSync(join(b.work, "alt.yaml"), catalogOf(1, 66)),
    "action: dispatch codex/engine-b @ high",
  ],
  "uses the run ID before the ledger lock": [
    (b) => b.ledger + LEDGER_LOCK,
    (b) => appendFileSync(b.ledger, jsonLine({ event: "select-receipt", run_id: "turn-1" })),
    "this ID already exists in the ledger",
  ],
};
for (const [name, [lock, change, shows]] of Object.entries(whileWaiting))
  await test(`a second writer that ${name}`, async (t) => {
    const first = boxed(t);
    const second = twin(t, first);
    const shown: Shown[] = [];
    for (const [b, engine] of [
      [first, "native"],
      [second, "python"],
    ] as const) {
      const held = holdLockDb(lock(b));
      const call = launch(b, engine, plain);
      try {
        await new Promise((resolve) => setTimeout(resolve, 2500));
        change(b);
      } finally {
        held.release();
      }
      shown.push(await call);
    }
    assert.deepEqual(shown[0], shown[1]);
    assert.deepEqual(state(first), state(second));
    assert.ok(shown[0]?.stdout.includes(shows), shown[0]?.stdout);
    assert.equal(rows(first).length, 1);
  });
