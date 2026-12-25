import assert from "node:assert/strict";

import { resetWrite, writeGuard } from "../../src/slice-router/wrote.ts";

type DeferResult = { status: string } | { kind: string };

const isDefer = (result: DeferResult): boolean =>
  ("status" in result && result.status === "defer") ||
  ("kind" in result && result.kind === "defer");

const WRITE_GUARD_PREFIX = "error: engine failed after writing ";

export function isWriteGuardOutput(stderr: string): boolean {
  return stderr.includes(WRITE_GUARD_PREFIX);
}

export function guardDefer<T extends DeferResult>(argv: readonly string[], run: () => T): T {
  resetWrite();
  try {
    const result = run();
    if (isDefer(result)) {
      const blocked = writeGuard(argv);
      assert.equal(blocked, undefined, blocked);
    }
    return result;
  } finally {
    resetWrite();
  }
}
