import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { runPorted, type Dispatch, type WireOptions } from "./wire.ts";
import { markWrite, resetWrite, writeGuard } from "./wrote.ts";

const enc = new TextEncoder();
const tsAssets = () => enc.encode("preferences:\n  runtime:\n    engine: ts\n");

function makeOptions(
  dispatch: Dispatch,
  over: Partial<WireOptions> = {},
): { options: WireOptions; out: () => string; err: () => string } {
  let stdout = "";
  let stderr = "";
  const options: WireOptions = {
    native: false,
    node: true,
    env: { HOME: "/nonexistent", PATH: "" },
    cwd: "/work",
    read: tsAssets,
    load: () => Promise.resolve(dispatch),
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
    ...over,
  };
  return { options, out: () => stdout, err: () => stderr };
}

await test("write guard stops defer and throws after markWrite, and resets between calls", async () => {
  const path = "/tmp/my plan/p'1.md";
  const deferAfter = makeOptions(() => {
    markWrite(path);
    return { status: "defer", reason: "handler failed: late" };
  });
  assert.equal(await runPorted(["item", "p.md", "a"], deferAfter.options), 1);
  assert.equal(deferAfter.out(), "");
  assert.equal(deferAfter.err().startsWith("error: engine failed after writing "), true);
  assert.equal(
    deferAfter.err().includes(`action: run cat '/tmp/my plan/p'"'"'1.md' to check`),
    true,
    deferAfter.err(),
  );

  // Next call in the same process (e.g. pipe, MCP, tests, or after a private-copy write) resets.
  markWrite("/tmp/private-copy/p.md");
  const deferBefore = makeOptions(() => ({ status: "defer", reason: "repeated flag" }));
  assert.equal(await runPorted(["item", "p.md", "a"], deferBefore.options), undefined);
  assert.equal(deferBefore.out(), "");
  assert.equal(deferBefore.err(), "");
});

await test("wire checks write flag on both run === undefined and rethrow paths", async () => {
  // Path 1: !answers (shadow-only) throws after writing -> run === undefined -> must stop with 1.
  const shadowOnly = makeOptions(
    () => {
      markWrite("/tmp/ledger.jsonl");
      throw new Error("boom after write");
    },
    {
      env: { HOME: "/nonexistent", AO_ENGINE: "hybrid", AO_ENGINE_SHADOW: "1" },
      read: () => undefined,
      proven: new Set(),
      random: () => 0,
      python: () => {
        throw new Error("Python must never be called");
      },
    },
  );
  assert.equal(await runPorted(["classify"], shadowOnly.options), 1);
  assert.equal(shadowOnly.err().startsWith("error: "), true, shadowOnly.err());
  assert.equal(
    shadowOnly.err().includes("action: run tail -n 5 /tmp/ledger.jsonl"),
    true,
    shadowOnly.err(),
  );

  // Path 2: answers === true throws after writing -> must NOT rethrow raw stack, must exit 1.
  const answeredThrow = makeOptions(() => {
    markWrite("/tmp/ledger.jsonl");
    throw new Error("raw stack must not escape");
  });
  assert.equal(await runPorted(["select"], answeredThrow.options), 1);
  assert.equal(answeredThrow.out(), "");
  assert.equal(
    answeredThrow.err().includes("action: run tail -n 5 /tmp/ledger.jsonl"),
    true,
    answeredThrow.err(),
  );

  // Path 3: answers === true throws BEFORE writing -> still rethrows as before.
  const preWriteThrow = makeOptions(() => {
    throw new Error("pre-write boom");
  });
  await assert.rejects(runPorted(["select"], preWriteThrow.options), { message: "pre-write boom" });
});

await test("shadow comparison blocks Python if handler wrote, and allows read-only comparison", async () => {
  let pythonCalls = 0;
  const writingShadow = makeOptions(
    () => {
      markWrite("/tmp/p.md");
      return { status: "handled", exitCode: 0, stdout: "ok\n", stderr: "" };
    },
    {
      env: { HOME: "/nonexistent", AO_ENGINE: "hybrid", AO_ENGINE_SHADOW: "1" },
      read: () => undefined,
      proven: new Set(["classify"]),
      random: () => 0,
      python: () => {
        pythonCalls++;
        return { code: 0, stdout: Buffer.from("ok\n"), stderr: Buffer.alloc(0) };
      },
    },
  );
  assert.equal(await runPorted(["classify"], writingShadow.options), 1);
  assert.equal(pythonCalls, 0);

  const readOnlyShadow = makeOptions(
    () => ({ status: "handled", exitCode: 0, stdout: "ok\n", stderr: "" }),
    {
      env: { HOME: "/nonexistent", AO_ENGINE: "hybrid", AO_ENGINE_SHADOW: "1" },
      read: () => undefined,
      proven: new Set(["classify"]),
      random: () => 0,
      python: () => {
        pythonCalls++;
        return { code: 0, stdout: Buffer.from("ok\n"), stderr: Buffer.alloc(0) };
      },
    },
  );
  assert.equal(await runPorted(["classify"], readOnlyShadow.options), 0);
  assert.equal(pythonCalls, 1);
});

await test("once-a-day note fires only on handler failed, never on expected defer", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ao-fnote-")));
  const env = { HOME: join(dir, "home"), XDG_STATE_HOME: join(dir, "state") };
  try {
    const expected = makeOptions(() => ({ status: "defer", reason: "repeated flag" }), { env });
    assert.equal(await runPorted(["item", "p.md", "a"], expected.options), undefined);
    assert.equal(expected.err(), "");

    const first = makeOptions(() => ({ status: "defer", reason: "handler failed: boom" }), { env });
    assert.equal(await runPorted(["item", "p.md", "a"], first.options), undefined);
    assert.equal(first.err().startsWith("note: "), true, first.err());
    assert.equal(
      first.err().includes("preferences.runtime.slice_overrides.item: python"),
      true,
      first.err(),
    );

    const second = makeOptions(() => ({ status: "defer", reason: "handler failed: boom" }), {
      env,
    });
    assert.equal(await runPorted(["item", "p.md", "a"], second.options), undefined);
    assert.equal(second.err(), "");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test("writeGuard fallback messages stay single-line and runnable", () => {
  resetWrite();
  assert.equal(writeGuard(["log"]), undefined);
  markWrite("/tmp/a\nb.jsonl");
  const msg = writeGuard(["log"]) ?? "";
  assert.equal(msg.split("\n").filter(Boolean).length, 2);
  resetWrite();
  markWrite();
  assert.equal((writeGuard(["log"]) ?? "").includes("orch.py history --last 5"), true);
  resetWrite();
});
