import assert from "node:assert/strict";
import { test } from "node:test";

import { probeCaller } from "./probe-paths.ts";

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
