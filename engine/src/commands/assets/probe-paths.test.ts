import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { probeCaller } from "./probe-paths.ts";
import { runProbeCommand } from "./probe.ts";

void test("explicit account identity and HOME keep their separate meaning for tilde", () => {
  const cwd = "/fixture/work";
  const env: NodeJS.ProcessEnv = { HOME: "../home/", USER: "other" };
  const identity = { kind: "known", name: "test-account", home: "/fixture/login" } as const;
  let lookups = 0;
  const caller = probeCaller(cwd, env, () => {
    lookups++;
    return identity;
  });
  env.HOME = "/changed";
  assert.deepEqual(caller.userPath("~/jump/../settings"), {
    shown: "../home/jump/../settings",
    raw: "/fixture/work/../home/jump/../settings",
    lexical: "/fixture/home/settings",
  });
  assert.equal(caller.userPath("~test-account/settings").raw, "/fixture/login/settings");
  assert.throws(() => caller.userPath("~other/settings"), {
    message: "probe home needs caller account resolution",
  });
  assert.equal(probeCaller(cwd, {}, identity).userPath("~").raw, identity.home);
  assert.equal(probeCaller(cwd, { HOME: "" }, identity).userPath("~/settings").raw, "/settings");
  assert.equal(lookups, 1);
});

void test("runProbeCommand with cwd and no env reads HOME from process.env", (t) => {
  const box = mkdtempSync(join(tmpdir(), "ao-probe-cwd-env-"));
  const previousHome = process.env.HOME;
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    rmSync(box, { recursive: true, force: true });
  });
  process.env.HOME = box;
  writeFileSync(join(box, "assets.yaml"), "version: 1\nproviders:\n  - id: manual\n", {
    mode: 0o600,
  });
  const out = runProbeCommand(["--assets", "assets.yaml", "--now", "2026-12-31T10:00:00+00:00"], {
    cwd: box,
  });
  assert.deepEqual(out, {
    status: "handled",
    exitCode: 0,
    stdout: "action: no provider was probed; run select to apply them\n",
    stderr: "",
  });
});
