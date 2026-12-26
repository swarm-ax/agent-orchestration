import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { requireQuietHost } from "../board/sandbox.ts";
import { checkoutRoot } from "./io.ts";

const present = (error: unknown): boolean => String(error).includes("repo policy present");

// The checkout root is asked of git with the caller's environment, not this process's: a PATH
// without git (or any other injected variable) must change what git sees.
function withRepo(run: (top: string, sub: string) => void): void {
  const top = mkdtempSync(join(realpathSync(tmpdir()), "checkout-root-"));
  try {
    execFileSync("git", ["init", "-q", top], { env: { PATH: process.env.PATH, HOME: top } });
    const sub = join(top, "sub");
    mkdirSync(sub);
    run(top, sub);
  } finally {
    rmSync(top, { recursive: true, force: true });
  }
}

void test("checkoutRoot asks git with the injected environment", () => {
  withRepo((top, sub) => {
    assert.equal(realpathSync(checkoutRoot(sub)), top, "default: this process's environment");
    assert.equal(realpathSync(checkoutRoot(sub, process.env)), top);
    assert.equal(
      checkoutRoot(sub, { PATH: "/nonexistent" }),
      sub,
      "git is not on the caller's PATH",
    );
    assert.equal(checkoutRoot(sub, { PATH: process.env.PATH, GIT_DIR: join(sub, "none") }), sub);
  });
});

void test("the board's policy probe finds the root through the caller's environment", () => {
  withRepo((top, sub) => {
    writeFileSync(join(top, "AGENTS.md"), "policy\n");
    const base = { cwd: sub, assetsPath: join(top, "none", "assets.yaml"), home: top };
    assert.throws(() => requireQuietHost(base), present);
    assert.throws(() => requireQuietHost({ ...base, env: process.env }), present);
    // With git out of reach the root is `sub` itself, which carries no policy file.
    requireQuietHost({ ...base, env: { PATH: "/nonexistent" } });
  });
});

void test("checkoutRoot strips the root git prints as Python's str.strip does", () => {
  withRepo((top) => {
    const env = { PATH: process.env.PATH, HOME: top };
    // The stripped name exists too, so a wrong strip answers with another directory.
    for (const [char, stripped] of [
      ["\ufeff", false],
      ["\x1c", true],
      ["\x1f", true],
      ["\x85", true],
      ["\u00a0", true],
    ] as const) {
      const [odd, plain] = [join(top, `work${char}`), join(top, "work")];
      for (const dir of [odd, plain]) mkdirSync(join(dir, "sub"), { recursive: true });
      execFileSync("git", ["init", "-q", odd], { env });
      assert.equal(
        checkoutRoot(join(odd, "sub"), env),
        stripped ? plain : odd,
        JSON.stringify(char),
      );
    }
  });
});
