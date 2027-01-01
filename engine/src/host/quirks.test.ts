import assert from "node:assert/strict";
import { test } from "node:test";

import { providerQuirk, UNPROVEN } from "./quirks.ts";

void test("Unicode family lookup is opt-in and follows driver precedence", () => {
  const field = "standard_service_tiers";
  const quirks = new Map([["équipe", new Map([[field, ["fast"]]])]]);
  const catalog = new Map([["quirks", quirks]]);
  const config = new Map([["family", " ÉQUIPE "]]);
  const lookup = (mode: "ascii" | "unicode" = "ascii") =>
    providerQuirk(catalog, config, "mine", "mine", field, "claude", mode);
  assert.equal(providerQuirk(catalog, config, "mine", "mine", field, "claude"), UNPROVEN);
  assert.deepEqual(lookup("unicode"), ["fast"]);
  quirks.set("anthropic", new Map([[field, ["standard"]]]));
  assert.deepEqual(lookup("unicode"), ["standard"]);
  assert.deepEqual(lookup(), ["standard"]);
  quirks.set("claude", new Map([[field, []]]));
  assert.deepEqual(lookup("unicode"), []);
  quirks.set("mine", new Map([[field, ["default"]]]));
  assert.deepEqual(lookup("unicode"), ["default"]);
});

void test("a Unicode pool id only participates in family inference for opted-in readers", () => {
  const pool = new Map([["id", "é-ANTHROPIC"]]);
  const catalog = new Map([["quirks", new Map([["anthropic", new Map([["field", true]])]])]]);
  assert.equal(providerQuirk(catalog, pool, "mine", "mine", "field", "codex"), UNPROVEN);
  assert.equal(providerQuirk(catalog, pool, "mine", "mine", "field", "codex", "unicode"), true);
  assert.equal(
    providerQuirk(
      catalog,
      new Map([["family", true]]),
      "mine",
      "mine",
      "field",
      "codex",
      "unicode",
    ),
    UNPROVEN,
  );
});
