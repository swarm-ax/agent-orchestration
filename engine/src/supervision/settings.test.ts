import assert from "node:assert/strict";
import { test } from "node:test";

import { claimDay } from "./settings.ts";

void test("claimDay resolves fixed offsets and falls back to UTC for invalid zones", () => {
  const ms = Date.parse("2026-07-15T02:30:00Z");
  assert.equal(claimDay(ms, "UTC"), "2026-07-15");
  assert.equal(claimDay(ms, "Etc/UTC"), "2026-07-15");
  assert.equal(claimDay(ms, "Z"), "2026-07-15");
  assert.equal(claimDay(ms, "-04:00"), "2026-07-14");
  assert.equal(claimDay(ms, "-0400"), "2026-07-14");
  assert.equal(claimDay(Date.parse("2026-07-15T22:30:00Z"), "+05:30"), "2026-07-16");
  assert.equal(claimDay(ms, "+99:00"), "2026-07-15");
  assert.equal(claimDay(ms, "../etc/passwd"), "2026-07-15");
  assert.equal(claimDay(ms, "/UTC"), "2026-07-15");
  assert.equal(claimDay(ms, "ABC+9"), "2026-07-15");
  assert.equal(claimDay(ms, "Mars/Phobos"), "2026-07-15");
});

void test("claimDay resolves named IANA zones including DST transitions", () => {
  // Summer EDT (UTC-4): 2026-07-15T03:30:00Z is 2026-07-14 23:30 EDT.
  assert.equal(claimDay(Date.parse("2026-07-15T03:30:00Z"), "America/New_York"), "2026-07-14");
  // Winter EST (UTC-5): 2026-01-15T04:30:00Z is 2026-01-14 23:30 EST.
  assert.equal(claimDay(Date.parse("2026-01-15T04:30:00Z"), "America/New_York"), "2026-01-14");
  // Summer CEST (UTC+2): 2026-07-15T22:30:00Z is 2026-07-16 00:30 CEST.
  assert.equal(claimDay(Date.parse("2026-07-15T22:30:00Z"), "Europe/Madrid"), "2026-07-16");
});

void test("claimDay handles local zone", () => {
  const ms = Date.parse("2026-07-15T12:00:00Z");
  const date = new Date(ms);
  const two = (n: number) => String(n).padStart(2, "0");
  const expected = `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
  assert.equal(claimDay(ms, "local"), expected);
});
