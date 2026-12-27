import assert from "node:assert/strict";
import { test } from "node:test";

import { parseReset } from "./exhaust-reset.ts";
import { parseResetZoned } from "./failure-reset.ts";

const ts = "2026-07-15T00:00:00+00:00";
const now = { ts, ms: Date.parse(ts), off: 0 };

void test("reset parsers agree on named zones, UTC and explicit offsets", () => {
  const cases: [string, string, string][] = [
    ["resets at 3pm", "Etc/UTC", "2026-07-15T15:00:00+00:00"],
    ["resets at 3pm", "America/New_York", "2026-07-15T15:00:00-04:00"],
    ["resets at 3pm", "Asia/Kathmandu", "2026-07-15T15:00:00+05:45"],
    ["resets at 3pm (GMT)", "Asia/Kathmandu", "2026-07-15T15:00:00+00:00"],
    ["2026-07-15T15:00:00+0530", "America/New_York", "2026-07-15T15:00:00+05:30"],
  ];
  for (const [msg, zone, expected] of cases) {
    assert.equal(parseReset(msg, now, zone)?.ts, expected);
    assert.equal(parseResetZoned(msg, now.ms, now.off, zone)?.ms, Date.parse(expected));
  }
});

void test("a quota zone must name a zoneinfo file, not a numeric offset or a directory", () => {
  for (const zone of ["+05:00", "America", "../UTC", "/UTC", "Invalid/Zone"]) {
    assert.equal(parseReset("resets at 3pm", now, zone), undefined, zone);
    assert.equal(parseResetZoned("resets at 3pm", now.ms, now.off, zone), null, zone);
  }
});
