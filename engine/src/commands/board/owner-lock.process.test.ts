import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { guarded, handled } from "../selection/types.ts";
import { runBoard, runSnapshot } from "./entry.ts";
import {
  casCommit,
  casWrite,
  checkLockFile,
  LOCK_SUFFIX,
  pyJson,
  pyRepr,
  touchLock,
} from "./owner-lock.ts";
import { parseJson, readState } from "./read.ts";

// Parity and lock tests for board-1a: AO_BUILD_* build stamps against the checkout's Python,
// and the SQLite CAS helper (`owner-lock.ts`).
const root = new URL("../../../../", import.meta.url).pathname;
const orch = join(root, "skills/agent-orchestration/scripts/orch.py");
const MTIME = new Date("2026-03-04T00:00:00.5Z");
const NOW = "2026-03-04T05:06:07+00:00";
const WIDE_HEAD =
  "| ID | Item | State | PR / issue | Needs owner | Updated | Decisions | Asked at | Rejected decisions |\n|---|---|---|---|---|---|---|---|---|\n";
const planText = (rows: string[], fields = ""): string =>
  `# Plan\n\n## Current state (rewrite in place)\n\n${fields}\n\n${WIDE_HEAD}${rows.join("\n")}\n`;

function writeAt(path: string, body: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body, "utf8");
  utimesSync(path, MTIME, MTIME);
}

type StampSpec = {
  name: string;
  cmd: "board" | "snapshot";
  args: string[];
  assets?: string | null;
  files?: Record<string, string>;
  plans?: Record<string, string>;
  env: Record<string, string>;
};

function checkStamp(spec: StampSpec): void {
  const box = mkdtempSync(join(tmpdir(), "board-1a-stamp-"));
  try {
    const home = join(box, "home");
    const work = join(box, "work");
    mkdirSync(home, { recursive: true });
    mkdirSync(work, { recursive: true });
    const assetsPath = join(home, "assets.yaml");
    if (spec.assets !== null) writeAt(assetsPath, spec.assets ?? "providers: []\n");
    for (const [name, body] of Object.entries(spec.plans ?? {}))
      writeAt(join(home, "plans", name), body);
    for (const [name, body] of Object.entries(spec.files ?? {})) writeAt(join(work, name), body);
    const env = { PATH: process.env.PATH ?? "", HOME: home, LANG: "C.UTF-8", ...spec.env };
    const args = spec.cmd === "board" ? [...spec.args, "--now", NOW] : spec.args;
    const actual = (spec.cmd === "board" ? runBoard : runSnapshot)(args, {
      cwd: work,
      assetsPath,
      home,
      env,
    });
    const expected = spawnSync("python3", ["-I", orch, spec.cmd, ...args], {
      cwd: work,
      encoding: "utf8",
      env: {
        ...env,
        AGENT_ORCHESTRATION_ASSETS: assetsPath,
        PYTHONDONTWRITEBYTECODE: "1",
        _AO_HANDED_OFF: "1",
      },
    });
    assert.equal(actual.status, "handled", JSON.stringify(actual));
    assert.equal(actual.exitCode, expected.status);
    assert.equal(actual.stdout, expected.stdout);
    assert.equal(actual.stderr, expected.stderr);
  } finally {
    rmSync(box, { recursive: true, force: true });
  }
}

const generatedStamps: StampSpec[] = [
  {
    name: "board with AO_BUILD_* and assets",
    cmd: "board",
    args: [],
    plans: {
      "a.md": planText(["| a1 | One | pending | #1 | no | | | | |"], "Owner thread: owner-1"),
    },
    env: { AO_BUILD_ENGINE_VERSION: "0.145.0", AO_BUILD_SOURCE_TREE: "a".repeat(64) },
  },
  {
    name: "board with AO_BUILD_* without assets",
    cmd: "board",
    args: [],
    assets: null,
    plans: {
      "a.md": planText(["| a1 | One | pending | #1 | no | | | | |"]),
    },
    env: { AO_BUILD_ENGINE_VERSION: "0.145.0", AO_BUILD_SOURCE_TREE: "b".repeat(64) },
  },
  {
    name: "board with empty AO_BUILD_*",
    cmd: "board",
    args: [],
    env: { AO_BUILD_ENGINE_VERSION: "", AO_BUILD_SOURCE_TREE: "" },
  },
  {
    name: "snapshot --from t3 with AO_BUILD_*",
    cmd: "snapshot",
    args: ["--from", "t3", "page.json"],
    files: { "page.json": '{"total": 0, "threads": [], "nextCursor": null}\n' },
    env: { AO_BUILD_ENGINE_VERSION: "0.145.0", AO_BUILD_SOURCE_TREE: "c".repeat(64) },
  },
];

const realShapeStamps: StampSpec[] = [
  {
    name: "real-shape board --ack-version refusal with AO_BUILD_*",
    cmd: "board",
    args: ["--ack-version", "0.144.1"],
    assets: "version: 1\nproviders: []\n",
    plans: {
      "harvest.md": planText(
        ["| item-7 | Podar | pending | #7 | no | | | | |"],
        "Owner thread: t-1",
      ),
    },
    env: {
      T3CODE_THREAD_ID: "t-1",
      AO_BUILD_ENGINE_VERSION: "0.145.0",
      AO_BUILD_SOURCE_TREE: "d".repeat(64),
    },
  },
  {
    name: "real-shape snapshot --from t3 --out with AO_BUILD_*",
    cmd: "snapshot",
    args: ["--from", "t3", "page.json", "--out", "out.json"],
    assets: "version: 1\nproviders: []\n",
    files: { "page.json": '{"total": 0, "threads": [], "nextCursor": null}\n' },
    env: {
      T3CODE_THREAD_ID: "t-1",
      AO_BUILD_ENGINE_VERSION: "0.145.0",
      AO_BUILD_SOURCE_TREE: "e".repeat(64),
    },
  },
];

void test("board-1a generated AO_BUILD_* parity cases", async (t) => {
  for (const spec of generatedStamps) await t.test(spec.name, () => checkStamp(spec));
});

void test("board-1a real-shape AO_BUILD_* parity cases", async (t) => {
  for (const spec of realShapeStamps) await t.test(spec.name, () => checkStamp(spec));
});

void test("owner-lock pyJson, pyRepr, readState, and parseJson", () => {
  const defers = (fn: () => unknown) =>
    guarded(() => {
      fn();
      return handled(0, []);
    }).kind;
  assert.equal(
    pyJson({ b: "sí", a: [1, true, null] }, true),
    '{"a": [1, true, null], "b": "s\\u00ed"}',
  );
  assert.equal(pyJson({ b: 1, a: 2 }, false), '{"b": 1, "a": 2}');
  assert.equal(pyRepr(null), "None");
  assert.equal(pyRepr(true), "True");
  assert.equal(pyRepr(false), "False");
  assert.equal(pyRepr(42), "42");
  assert.equal(pyRepr("bad"), "'bad'");
  assert.equal(pyRepr("it's"), '"it\'s"');
  assert.equal(pyRepr(["a", { k: 1 }]), "['a', {'k': 1}]");
  assert.equal(
    defers(() => pyRepr("a'b\"c")),
    "defer",
  );
  assert.equal(
    defers(() => pyRepr("café")),
    "defer",
  );
  assert.equal(
    defers(() => pyJson(undefined)),
    "defer",
  );
  const box = mkdtempSync(join(tmpdir(), "board-1a-json-"));
  try {
    const missing = readState(join(box, "nope.json"), "{}");
    assert.equal(missing.exists, false);
    assert.deepEqual(parseJson(missing.text), {});
    assert.equal(
      defers(() => parseJson("{bad")),
      "defer",
    );
    assert.equal(
      defers(() => parseJson('{"x": 1.5}')),
      "defer",
    );
    symlinkSync("missing", join(box, "bad.lock"));
    assert.equal(
      defers(() => checkLockFile(join(box, "bad.lock"))),
      "defer",
    );
    const fifo = join(box, "fifo.lock");
    assert.equal(spawnSync("mkfifo", [fifo]).status, 0);
    assert.equal(
      defers(() => checkLockFile(fifo)),
      "defer",
    );
    const touched = join(box, "touched" + LOCK_SUFFIX);
    assert.equal(existsSync(touched), false);
    touchLock(touched);
    assert.equal(existsSync(touched), true);
  } finally {
    rmSync(box, { recursive: true, force: true });
  }
});

void test("owner-lock casWrite handles absent, match, and concurrent retry", () => {
  const box = mkdtempSync(join(tmpdir(), "board-1a-cas-"));
  try {
    const state = join(box, "state.json");
    const initial = readState(state, "{}");
    assert.equal(casWrite(state, initial, '{"a": 1}\n'), "ok");
    assert.equal(readFileSync(state, "utf8"), '{"a": 1}\n');
    // Stale "absent" baseline must retry instead of overwriting.
    assert.equal(casWrite(state, initial, '{"stale": true}\n'), "retry");
    assert.equal(readFileSync(state, "utf8"), '{"a": 1}\n');
    const loaded = readState(state, "{}");
    assert.equal(casWrite(state, loaded, '{"a": 2}\n'), "ok");
    assert.equal(casWrite(state, loaded, '{"stale": true}\n'), "retry");
    assert.equal(readFileSync(state, "utf8"), '{"a": 2}\n');
    // casCommit re-reads on CAS mismatch and preserves concurrent updates.
    let first = true;
    const err = casCommit(
      state,
      "{}",
      loaded,
      parseJson(loaded.text),
      (cur) => {
        if (first) {
          first = false;
          writeFileSync(state, '{"a": 2, "other": 9}\n');
        }
        return pyJson({ ...cur, mine: 3 }, true) + "\n";
      },
      "failed",
    );
    assert.equal(err, undefined);
    assert.equal(readFileSync(state, "utf8"), '{"a": 2, "mine": 3, "other": 9}\n');
  } finally {
    rmSync(box, { recursive: true, force: true });
  }
});

void test("owner-lock waits for a concurrent SQLite lock and merges both owners", async () => {
  const { waitForClose } = await import("../../../tooling/test-child.ts");
  const box = mkdtempSync(join(tmpdir(), "board-1a-sqlite-"));
  const lockDbUrl = new URL("../shared/lock-db.ts", import.meta.url).href;
  try {
    const state = join(box, ".skill-versions.json");
    const lock = state + LOCK_SUFFIX;
    writeFileSync(state, '{"owner-0": "0.145.0"}\n');
    const raw = readState(state, "{}");
    const loaded = parseJson(raw.text);
    const holder = spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        [
          `import { readFileSync, writeFileSync } from "node:fs";`,
          `import { holdLockDb } from ${JSON.stringify(lockDbUrl)};`,
          `const [state, lock] = process.argv.slice(1);`,
          `const held = holdLockDb(lock);`,
          `try {`,
          `  process.stdout.write("locked\\n");`,
          `  await new Promise((r) => setTimeout(r, 250));`,
          `  const data = JSON.parse(readFileSync(state, "utf8"));`,
          `  data["owner-other"] = "0.145.0";`,
          `  writeFileSync(state, JSON.stringify(data) + "\\n");`,
          `} finally { held.release(); }`,
        ].join("\n"),
        state,
        lock,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let err: unknown;
    let code: number | null;
    try {
      await new Promise<void>((resolveReady, rejectReady) => {
        let buf = "";
        holder.stdout.on("data", (chunk: Buffer) => {
          buf += chunk.toString("utf8");
          if (buf.includes("locked")) resolveReady();
        });
        holder.once("error", rejectReady);
        holder.once("exit", (exitCode) => {
          if (!buf.includes("locked")) rejectReady(new Error(`holder exited early: ${exitCode}`));
        });
      });
      err = casCommit(
        state,
        "{}",
        raw,
        loaded,
        (cur) => pyJson({ ...cur, "owner-ts": "0.145.0" }, true) + "\n",
        "failed",
      );
      ({ code } = await waitForClose(holder));
    } finally {
      if (holder.exitCode === null && holder.signalCode === null) holder.kill();
      await waitForClose(holder);
    }
    assert.equal(code, 0);
    assert.equal(err, undefined);
    assert.deepEqual(JSON.parse(readFileSync(state, "utf8")), {
      "owner-0": "0.145.0",
      "owner-other": "0.145.0",
      "owner-ts": "0.145.0",
    });
  } finally {
    rmSync(box, { recursive: true, force: true });
  }
});
