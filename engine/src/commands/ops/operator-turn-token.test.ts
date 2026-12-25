import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { pythonRegex } from "../../parity/regex.ts";
import { runOpsCommand } from "./entry.ts";

const MINTED = pythonRegex(String.raw`^[A-Za-z0-9_-]{32}\Z`);
const DASH_BYTE = 0xf8; // top 6 bits are 62, which encodes as '-' in base64url
const SAFE_BYTE = 0x00; // encodes as 'A' in base64url

function inHome<T>(work: (home: string) => T): T {
  const home = mkdtempSync(join(tmpdir(), "op-turn-token-"));
  try {
    return work(home);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

await test("acquire redraws when randomBytes yields a base64url token starting with '-'", () => {
  inHome((home) => {
    const draws = [
      Buffer.alloc(24, DASH_BYTE),
      Buffer.alloc(24, DASH_BYTE),
      Buffer.alloc(24, SAFE_BYTE),
    ];
    assert.ok(draws[0]?.toString("base64url").startsWith("-") === true);
    let called = 0;
    const draw = (size: number): Buffer => {
      assert.equal(size, 24);
      const next = draws[called];
      called += 1;
      if (next === undefined) throw new Error("unexpected extra randomBytes call");
      return next;
    };
    const got = runOpsCommand(
      "operator-turn",
      [
        "acquire",
        "--resource",
        "ci-runners",
        "--owner",
        "me",
        "--operation",
        "restart pool",
        "--now",
        "2026-12-21T10:00:00Z",
        "--json",
      ],
      { cwd: home, env: { HOME: home }, randomBytes: draw },
    );
    assert.equal(got.status, "handled");
    assert.equal(got.exitCode, 0);
    const parsed = JSON.parse(got.stdout) as { data: { token: string } };
    const token = parsed.data.token;
    assert.equal(called, 3);
    assert.equal(token, draws[2]?.toString("base64url"));
    assert.ok(!token.startsWith("-"), `token started with '-': ${token}`);
    assert.ok(MINTED.test(token), `token did not match 32-char base64url: ${token}`);
  });
});

await test("acquire keeps the injected ctx.token() value as-is", () => {
  inHome((home) => {
    const injected = "-injected_token_0123456789abcdef";
    const got = runOpsCommand(
      "operator-turn",
      [
        "acquire",
        "--resource",
        "ci-runners",
        "--owner",
        "me",
        "--operation",
        "restart pool",
        "--now",
        "2026-12-21T10:00:00Z",
        "--json",
      ],
      { cwd: home, env: { HOME: home }, token: () => injected },
    );
    assert.equal(got.status, "handled");
    assert.equal(got.exitCode, 0);
    const parsed = JSON.parse(got.stdout) as { data: { token: string } };
    assert.equal(parsed.data.token, injected);
  });
});
