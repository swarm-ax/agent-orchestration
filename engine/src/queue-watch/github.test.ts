import assert from "node:assert/strict";
import { test } from "node:test";

import { pauseOf } from "./github.ts";

const NOW = Date.parse("2026-01-01T00:00:00Z");
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const at = (ms: number) => String((NOW + ms) / 1000);
type Row = [number, Record<string, string>, string, number | undefined];
const spent = (reset: string) => ({ "x-ratelimit-remaining": "0", "x-ratelimit-reset": reset });

void test("the pause is the longest wait that an answer asks for", () => {
  const rows: Row[] = [
    // Nothing asked for.
    [200, {}, "rate limit", undefined],
    [200, { ...spent(at(10 * MINUTE)), "x-ratelimit-remaining": "1" }, "", undefined],
    [403, {}, "no access", undefined],
    [401, {}, "", 0],
    // The quota is spent, whatever the status.
    [200, spent(at(10 * MINUTE)), "", 10 * MINUTE],
    [304, spent(at(10 * MINUTE)), "", 10 * MINUTE],
    [404, spent(at(1_000)), "", 1_000],
    [200, spent(at(-MINUTE)), "", undefined],
    [200, spent("invalid"), "", undefined],
    // Retry-After, in seconds or as a date.
    [503, { "retry-after": "5" }, "", 5_000],
    [429, { "retry-after": "120" }, "", 2 * MINUTE],
    [429, { "retry-after": "Thu, 01 Jan 2026 00:20:00 GMT" }, "", 20 * MINUTE],
    [429, { "retry-after": "Wed, 31 Dec 2025 23:00:00 GMT" }, "", MINUTE],
    [200, { "retry-after": "Thu, 99 Jan 2026 00:20:00 GMT" }, "", undefined],
    // The longest of both, in either order.
    [403, { "retry-after": "1", ...spent(at(10 * MINUTE)) }, "", 10 * MINUTE],
    [403, { "retry-after": "1200", ...spent(at(10 * MINUTE)) }, "", 20 * MINUTE],
    // A minute at least for a limit; what cannot be read does not shorten it.
    [429, {}, "", MINUTE],
    [429, { "retry-after": "1" }, "", MINUTE],
    [403, {}, "You have exceeded a secondary Rate Limit", MINUTE],
    [403, { "retry-after": "1" }, "", MINUTE],
    ...["soon", "-5", "1.5", "0x10", " ", "2026"].map((after): Row => {
      const seconds = after === "2026" ? 2026 * 1000 : MINUTE;
      return [429, { "retry-after": after, ...spent("invalid") }, "", seconds];
    }),
    // Longer than a timer can hold.
    [429, { "retry-after": "9".repeat(400) }, "", DAY],
    [429, spent(at(90 * DAY)), "", DAY],
  ];
  for (const [status, headers, body, expected] of rows)
    assert.equal(
      pauseOf(status, new Map(Object.entries(headers)), body, NOW),
      expected,
      `${status} ${JSON.stringify(headers)}`,
    );
});
