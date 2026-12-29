import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { resetWrite, writeGuard } from "../../slice-router/wrote.ts";
import { guarded, handled } from "../selection/types.ts";
import { casCommit, casWrite, LOCK_SUFFIX, pyJson } from "./owner-lock.ts";
import { parseJson, readState } from "./read.ts";

// Regression tests for #2025 r1 findings F1 (pre-mv defer / writeGuard) and F2 (JSON key order).

void test("F1: casCommit retry then parseJson defer leaves writeGuard undefined", () => {
  const box = mkdtempSync(join(tmpdir(), "board-1a-f1-retry-"));
  try {
    resetWrite();
    const state = join(box, "state.json");
    writeFileSync(state, '{"a": 1}\n');
    const raw = readState(state, "{}");
    const loaded = parseJson(raw.text);
    const out = guarded(() => {
      const err = casCommit(
        state,
        "{}",
        raw,
        loaded,
        (cur) => {
          writeFileSync(state, '{"a": 1.5}\n');
          return pyJson({ ...cur, mine: 2 }, true) + "\n";
        },
        "failed",
      );
      return err === undefined ? handled(0, []) : handled(1, [err]);
    });
    assert.equal(out.kind, "defer", JSON.stringify(out));
    assert.equal(writeGuard(["board"]), undefined);
    assert.equal(readFileSync(state, "utf8"), '{"a": 1.5}\n');
  } finally {
    resetWrite();
    rmSync(box, { recursive: true, force: true });
  }
});

void test("F1: casCommit retry then build defer leaves writeGuard undefined", () => {
  const box = mkdtempSync(join(tmpdir(), "board-1a-f1-build-"));
  try {
    resetWrite();
    const state = join(box, "state.json");
    writeFileSync(state, '{"a": 1}\n');
    const raw = readState(state, "{}");
    const loaded = parseJson(raw.text);
    let step = 0;
    const out = guarded(() => {
      const err = casCommit(
        state,
        "{}",
        raw,
        loaded,
        () => {
          step++;
          if (step === 1) {
            writeFileSync(state, '{"a": 2}\n');
            return '{"a": 3}\n';
          }
          return pyJson(undefined);
        },
        "failed",
      );
      return err === undefined ? handled(0, []) : handled(1, [err]);
    });
    assert.equal(out.kind, "defer", JSON.stringify(out));
    assert.equal(writeGuard(["board"]), undefined);
    assert.equal(readFileSync(state, "utf8"), '{"a": 2}\n');
  } finally {
    resetWrite();
    rmSync(box, { recursive: true, force: true });
  }
});

void test("F1: casCommit defers on read-only dir and exhausted retries without writeGuard", () => {
  const box = mkdtempSync(join(tmpdir(), "board-1a-f1-ro-"));
  try {
    resetWrite();
    const state = join(box, "state.json");
    writeFileSync(state, '{"a": 1}\n');
    const raw = readState(state, "{}");
    const loaded = parseJson(raw.text);
    if (process.getuid?.() !== 0) {
      chmodSync(box, 0o500);
      try {
        const ro = guarded(() => {
          const err = casCommit(state, "{}", raw, loaded, () => '{"a": 2}\n', "failed");
          return err === undefined ? handled(0, []) : handled(1, [err]);
        });
        assert.equal(ro.kind, "defer", JSON.stringify(ro));
        assert.equal(writeGuard(["board"]), undefined);
        assert.equal(readFileSync(state, "utf8"), '{"a": 1}\n');
      } finally {
        chmodSync(box, 0o700);
      }
    }
    let n = 1;
    const exhausted = guarded(() => {
      const err = casCommit(
        state,
        "{}",
        raw,
        loaded,
        () => {
          writeFileSync(state, `{"a": ${++n}}\n`);
          return `{"a": ${n + 100}}\n`;
        },
        "failed",
      );
      return err === undefined ? handled(0, []) : handled(1, [err]);
    });
    assert.equal(exhausted.kind, "defer", JSON.stringify(exhausted));
    assert.equal(writeGuard(["board"]), undefined);
    assert.equal(readFileSync(state, "utf8"), `{"a": ${n}}\n`);
  } finally {
    resetWrite();
    rmSync(box, { recursive: true, force: true });
  }
});

void test("F1: casWrite defers on unusable SQLite lock without marking write", () => {
  const box = mkdtempSync(join(tmpdir(), "board-1a-f1-lock-"));
  try {
    resetWrite();
    const state = join(box, "state.json");
    writeFileSync(state, '{"a": 1}\n');
    const raw = readState(state, "{}");
    symlinkSync("missing", state + LOCK_SUFFIX);
    assert.equal(casWrite(state, raw, '{"a": 2}\n'), "defer");
    assert.equal(writeGuard(["board"]), undefined);
    assert.equal(readFileSync(state, "utf8"), '{"a": 1}\n');
  } finally {
    resetWrite();
    rmSync(box, { recursive: true, force: true });
  }
});

void test("F4: casWrite marks write before rename and returns err on rename failure", () => {
  const box = mkdtempSync(join(tmpdir(), "board-1a-f4-rename-"));
  try {
    resetWrite();
    const state = join(box, "state.json");
    writeFileSync(state, '{"a": 1}\n');
    const raw = readState(state, "{}");
    let markedBeforeRename = false;
    assert.equal(
      casWrite(state, raw, '{"a": 2}\n', () => {
        markedBeforeRename =
          writeGuard(["board"])?.includes("engine failed after writing") === true;
        throw new Error("simulated rename failure");
      }),
      "err",
    );
    assert.equal(markedBeforeRename, true);
    assert.equal(writeGuard(["board"])?.includes("engine failed after writing"), true);
    assert.equal(readFileSync(state, "utf8"), '{"a": 1}\n');
  } finally {
    resetWrite();
    rmSync(box, { recursive: true, force: true });
  }
});

void test("F2: pyJson defers integer-like keys unsorted and sorts non-BMP keys by code point", () => {
  const py = spawnSync(
    "python3",
    [
      "-c",
      'import json; print(json.dumps({"days": {"zeta": "x", "618": "y"}})); print(json.dumps({"\\U0001f600": 1, "\\ue000": 2, "618": 3, "zeta": 4}, sort_keys=True))',
    ],
    { encoding: "utf8" },
  );
  assert.equal(py.status, 0, py.stderr);
  const [pyUnsorted, pySorted] = py.stdout.trim().split("\n");
  assert.equal(pyUnsorted, '{"days": {"zeta": "x", "618": "y"}}');
  const unsorted = guarded(() => handled(0, [pyJson({ days: { zeta: "x", "618": "y" } }, false)]));
  assert.equal(unsorted.kind, "defer", JSON.stringify(unsorted));
  const sorted = pyJson({ "\u{1f600}": 1, "\ue000": 2, "618": 3, zeta: 4 }, true);
  assert.equal(sorted, pySorted);
  const sortedDays = pyJson({ days: { zeta: "x", "618": "y" } }, true);
  assert.equal(sortedDays, '{"days": {"618": "y", "zeta": "x"}}');
});
