import assert from "node:assert/strict";
import test from "node:test";

import { Deferral } from "../shared/result.ts";
import { sealParts, sealVersion } from "./common.ts";

void test("only a released or unknown skill version goes into a row", () => {
  const env = { cwd: "/", assetsPath: "/a.yaml", env: { AO_HOST_ID: "host" } };
  for (const skillVersion of ["1.20.3", "unknown"]) {
    assert.equal(sealVersion({ ...env, skillVersion }), skillVersion);
    assert.equal(sealParts({ ...env, skillVersion }).version, skillVersion);
  }
  for (const skillVersion of ["", "1.2", "1.2.3\n", "1.2.3-rc1"])
    for (const seal of [sealVersion, sealParts])
      assert.throws(() => seal({ ...env, skillVersion }), Deferral, skillVersion);
});
