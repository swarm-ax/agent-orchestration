import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { fixture, pythonSelect, type Box } from "../../tooling/parity/select-journal-fixture.ts";
import { writes } from "../../tooling/parity/twin/rows/select-final.ts";
import { pythonRegex } from "../parity/regex.ts";
import { resetWrite } from "../slice-router/wrote.ts";
import { runSelectCommand } from "./entry.ts";

function setup(b: Box, row: (typeof writes)[number]) {
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      ["-c", "user.name=test", "-c", "user.email=test@example.invalid", ...args],
      { env: b.env.env, cwd: b.work, encoding: "utf8" },
    ).trim();
  const commit = () => {
    git("commit", "--allow-empty", "-qm", "fixture");
    return git("rev-parse", "HEAD");
  };
  git("remote", "set-url", "origin", "https://github.com/example/fixture.git");
  const base = commit();
  git("update-ref", "refs/remotes/origin/main", base);
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  const head = commit();
  const config = join(b.root, "home");
  const fill = (s: string) =>
    s
      .replaceAll("{work}", b.work)
      .replaceAll("{config}", config)
      .replaceAll("{base}", base)
      .replaceAll("{head}", head);
  for (const [path, body] of Object.entries(row.files ?? {}))
    writeFileSync(
      join(b.root, path.replace("home/.config/agent-orchestration", "home")),
      fill(body),
    );
  b.env.env = { ...b.env.env, T3CODE_THREAD_ID: undefined, AO_DISCOVERY_FILE: undefined };
  return row.argv.slice(1).map(fill);
}
const read = (b: Box) => readFileSync(b.ledger, "utf8");
const stable = (s: string) =>
  s.replaceAll(
    pythonRegex('"idempotency_key":"[0-9a-f]{32}"', "g"),
    '"idempotency_key":"generated"',
  );
for (const row of writes)
  await test("catalog recording and retry: " + row.name, () =>
    fixture((b) => {
      const args = setup(b, row);
      const start = read(b);
      const first = pythonSelect(b, args);
      assert.equal(first.status, 0, first.stdout + first.stderr);
      const receipt = read(b);
      assert.notEqual(receipt, start);
      const retry = pythonSelect(b, args);
      assert.equal(retry.status, 1);
      assert.equal(read(b), receipt);
      writeFileSync(b.ledger, start);
      for (const want of [first, retry]) {
        resetWrite();
        const got = runSelectCommand(args, b.env);
        assert.equal(got.kind, "handled", JSON.stringify(got));
        assert.equal(got.exitCode, want.status);
        assert.equal(got.stdout, want.stdout);
        assert.equal(got.stderr, want.stderr);
        assert.equal(stable(read(b)), stable(receipt));
      }
    }),
  );
for (const change of ["catalog", "target", "cap"])
  await test("catalog recording rechecks " + change, () =>
    fixture((b) => {
      const row = writes[0];
      assert.ok(row);
      const args = setup(b, row);
      let expected = read(b);
      let locks = 0;
      b.env.selectHooks = {
        beforeLock: () => {
          if (change === "catalog") writeFileSync(join(b.work, "catalog.yaml"), "models: []\n");
          if (change === "target")
            execFileSync("git", ["update-ref", "refs/remotes/origin/main", "HEAD"], {
              cwd: b.work,
              env: b.env.env,
            });
          if (change === "cap") {
            expected = expected.replace('"decision"', '"worker_run":"claimed","decision"');
            writeFileSync(b.ledger, expected);
          }
        },
        onLockMs: () => {
          locks++;
        },
      };
      const result = runSelectCommand(args, b.env);
      assert.equal(result.kind, "handled", JSON.stringify(result));
      assert.equal(result.exitCode, 1);
      assert.match(result.stdout, pythonRegex("inputs changed.*rerun select"));
      assert.equal(locks, 1);
      assert.equal(read(b), expected);
    }),
  );

// #3391 intentionally stops unstarted short labels before the Python cap action.
await test("without prior history both commands hold a short ref without a receipt", () =>
  fixture((b) => {
    const row = writes[0];
    assert.ok(row);
    const args = setup(b, row);
    writeFileSync(b.ledger, "");
    const native = runSelectCommand(args, b.env);
    assert.equal(native.kind, "handled");
    assert.equal(native.exitCode, 3);
    assert.match(native.stdout, pythonRegex("hold selection.*no verified repository"));
    assert.equal(read(b), "");
    const oracle = pythonSelect(b, args);
    assert.equal(oracle.status, 3);
    assert.match(oracle.stdout, pythonRegex("review-round --cap"));
    assert.equal(read(b), "");
  }));
