import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";

import { socketTempPrefix } from "./socket-temp.ts";

void test("socket temporary prefix uses the preferred directory only when the socket path fits", () => {
  assert.equal(socketTempPrefix("ao-", "/short"), join("/short", "ao-"));
  assert.equal(socketTempPrefix("ao-", "/" + "x".repeat(90)), "/tmp/ao-");
  assert.equal(socketTempPrefix("ao-", "/" + "é".repeat(50)), "/tmp/ao-");
});
