import assert from "node:assert/strict";
import { test } from "node:test";

import fc from "fast-check";

import {
  CLOSED,
  exhaustPayload,
  formatIso,
  isErrorExhaustion,
  keepErrorExhaustion,
  paceProjection,
  parseAbsoluteReset,
  parseReset,
  parseTime,
  recoveredInProbe,
  scopeState,
  windowSeconds,
  statusView,
  type Scope,
} from "./entry.ts";

const NOW = Date.UTC(2026, 11, 21, 10, 0, 0);
const HOUR = 3_600_000;
const iso = (ms: number) => new Date(ms).toISOString();

const RESET_GOLDEN: [string, string | null, string | null][] = [
  ["resets in 2h 30m", "2026-12-21T12:30:00+00:00", "2026-12-21T13:30:00+01:00"],
  ["Try again in 45 minutes", "2026-12-21T10:45:00+00:00", "2026-12-21T11:45:00+01:00"],
  ["resets in 1 day, 3 hours and 5 mins", "2026-12-22T13:05:00+00:00", "2026-12-22T14:05:00+01:00"],
  ["reset in 0 minutes", null, null],
  ["resets in 90s", "2026-12-21T10:01:30+00:00", "2026-12-21T11:01:30+01:00"],
  ["resets Dec 25 at 8:30am", "2026-12-25T08:30:00+00:00", "2026-12-25T08:30:00+01:00"],
  ["resets Dec 25, 2027 at 8pm", "2027-12-25T20:00:00+00:00", "2027-12-25T20:00:00+01:00"],
  ["Resets Jan 3 at 12am", "2027-01-03T00:00:00+00:00", "2027-01-03T00:00:00+01:00"],
  ["resets Dec 21 at 9:00am", "2027-12-21T09:00:00+00:00", "2027-12-21T09:00:00+01:00"],
  ["resets Dec 21 at 11:00am", "2026-12-21T11:00:00+00:00", "2027-12-21T11:00:00+01:00"],
  ["resets Mar 5 17:45", "2027-03-05T17:45:00+00:00", "2027-03-05T17:45:00+01:00"],
  ["limit hit until Dec 28", "2026-12-28T23:59:59+00:00", "2026-12-28T23:59:59+01:00"],
  ["Jan 2, 2028", "2028-01-02T23:59:59+00:00", "2028-01-02T23:59:59+01:00"],
  ["until 2026-12-22", "2026-12-22T23:59:59+00:00", "2026-12-22T23:59:59+01:00"],
  ["until 2026-12-22 08:30", "2026-12-22T08:30:00+00:00", "2026-12-22T08:30:00+01:00"],
  ["until 2026-12-22T08:30:15+02:00", "2026-12-22T08:30:15+02:00", "2026-12-22T08:30:15+02:00"],
  ["until 2026-12-22T08:30:15Z", "2026-12-22T08:30:15+00:00", "2026-12-22T08:30:15+00:00"],
  ["until 2026-12-22 8:05 -0500", "2026-12-22T08:05:00+00:00", "2026-12-22T08:05:00+01:00"],
  ["reached the limit", null, null],
  ['line one\nline two "quoted"', null, null],
  ["resets 2026-12-22 08:00 (UTC)", "2026-12-22T08:00:00+00:00", "2026-12-22T08:00:00+00:00"],
];

void test("reset parsing matches orch_reset.py on the captured cases", () => {
  for (const [message, utc, plusOne] of RESET_GOLDEN) {
    for (const [offset, expected] of [
      [0, utc],
      [60, plusOne],
    ] as const) {
      const got = parseReset(message, NOW, offset);
      assert.equal(got, expected === null ? null : Date.parse(expected), `${message} @${offset}`);
    }
  }
});

void test("resets that need a time zone database are not guessed", () => {
  assert.equal(parseAbsoluteReset("resets 3pm (Europe/Madrid)", NOW), null);
  assert.equal(parseAbsoluteReset("resets Dec 25 at 8am (Asia/Tokyo)", NOW), null);
  assert.equal(
    parseAbsoluteReset("resets Feb 30 at 3pm", NOW),
    null,
    "Python raises ValueError; callers get the +1h default",
  );
  assert.equal(parseTime("2026-13-01"), null);
  assert.equal(parseTime("not a time"), null);
});

void test("formatIso reproduces Python isoformat(timespec=seconds)", () => {
  assert.equal(formatIso(NOW), "2026-12-21T10:00:00+00:00");
  assert.equal(formatIso(NOW, 60), "2026-12-21T11:00:00+01:00");
  assert.equal(formatIso(NOW, -330), "2026-12-21T04:30:00-05:30");
  fc.assert(
    fc.property(
      fc.integer({ min: 0, max: 4_000_000_000 }),
      fc.integer({ min: -12, max: 14 }),
      (s, h) => {
        assert.equal(parseTime(formatIso(s * 1000, h * 60), 0), s * 1000);
      },
    ),
  );
});

void test("exhaust payloads match what orch.py exhaust writes to assets.yaml", () => {
  const unparsed = exhaustPayload({
    message: 'You hit the limit\nresets "soon" in 2h 30m',
    nowMs: NOW,
    kind: "provider",
  });
  assert.deepEqual(unparsed.fields, {
    status: "exhausted",
    exhausted_until: "2026-12-21T11:00:00+00:00",
    status_note: `"You hit the limit resets 'soon' in 2h 30m"`,
    unparsed: "true",
  });
  assert.equal(unparsed.unparsed, true);
  assert.deepEqual(unparsed.clearKeys, []);
  const parsed = exhaustPayload({ message: "resets in 2h 30m", nowMs: NOW, kind: "provider" });
  assert.equal(parsed.untilMs, NOW + 2.5 * HOUR);
  assert.deepEqual(parsed.clearKeys, ["unparsed"]);
  assert.ok(!("unparsed" in parsed.fields));
  const group = exhaustPayload({
    message: 'x "y" resets in 1h',
    nowMs: NOW,
    kind: "group",
    off: 60,
  });
  assert.deepEqual(group.fields, {
    status: "exhausted",
    exhausted_until: "2026-12-21T12:00:00+01:00",
    status_note: "x 'y' resets in 1h",
  });
  const individual = exhaustPayload({
    message: "Individual quota reached. resets Dec 25 at 8:30am",
    nowMs: NOW,
    kind: "individual",
    modelId: "gpt-5",
  });
  assert.deepEqual(individual.fields, {
    exhausted_models: { "gpt-5": "2026-12-25T08:30:00+00:00" },
  });
  assert.equal(
    exhaustPayload({ message: "a".repeat(300), nowMs: NOW, kind: "group" }).fields.status_note,
    "a".repeat(200),
  );
});

void test("scopeState follows _scope_state: expired locks recover, open locks and unknown resets stay", () => {
  const ago = iso(NOW - 60_000);
  const soon = iso(NOW + 60_000);
  const cases: [Scope, string, boolean][] = [
    [{ status: "exhausted", exhausted_until: ago }, "ok", true],
    [{ status: "exhausted", exhausted_until: soon }, "exhausted", false],
    [
      {
        status: "exhausted",
        windows: [
          { status: "exhausted", resets_at: ago },
          { status: "low", resets_at: soon },
        ],
      },
      "low",
      true,
    ],
    [{ status: "exhausted", windows: [{ status: "exhausted" }] }, "exhausted", false],
    [{ status: "exhausted", resets_at: ago }, "ok", true],
    [{ status: "low" }, "low", false],
    [{}, "ok", false],
  ];
  for (const [scope, status, expired] of cases)
    assert.deepEqual(scopeState(scope, NOW), { status, expired }, JSON.stringify(scope));
});

void test("statusView combines quota recovery with the circuit cooldown", () => {
  const scope: Scope = { status: "exhausted", exhausted_until: iso(NOW - 1000) };
  assert.deepEqual(statusView(scope, CLOSED, NOW), {
    status: "ok",
    expired: true,
    circuit: "CLOSED",
    retryAfterMs: 0,
  });
  const open = { ...CLOSED, phase: "OPEN" as const, cooldownUntilMs: NOW + 5000 };
  const locked: Scope = { status: "exhausted", exhausted_until: iso(NOW + 5000) };
  assert.deepEqual(statusView(locked, open, NOW), {
    status: "exhausted",
    expired: false,
    circuit: "OPEN",
    retryAfterMs: 5000,
  });
});

void test("statusView reports the live canary deadline while HALF_OPEN", () => {
  const ticket = { ticketId: "t", pool: "p", issuedAtMs: NOW, expiresAtMs: NOW + 9000 };
  const half = { phase: "HALF_OPEN" as const, cooldownUntilMs: NOW - 1, failures: 0, ticket };
  assert.equal(statusView({}, half, NOW).retryAfterMs, 9000);
  assert.equal(statusView({}, half, NOW + 9000).retryAfterMs, 0);
  assert.equal(
    statusView({}, { ...half, cooldownUntilMs: NOW + 20_000 }, NOW).retryAfterMs,
    20_000,
  );
});

void test("hostile messages and labels cannot overflow or reach the prototype", () => {
  assert.equal(parseReset("resets in 999999999999999999 days", NOW), null);
  assert.equal(
    exhaustPayload({ message: "resets in 999999999999999999 days", nowMs: NOW, kind: "group" })
      .untilMs,
    NOW + HOUR,
  );
  assert.equal(parseTime("2026-12-22T08:30:15+25:00"), null);
  assert.equal(parseTime("2026-12-22T08:30:15-24:00"), null);
  assert.notEqual(parseTime("2026-12-22T08:30:15+23:59"), null);
  assert.equal(parseTime("2026-12-21Z"), null);
  assert.equal(parseTime("2026-12-21+02:00"), null);
  for (const label of ["toString", "__proto__", "constructor", "hasOwnProperty"])
    assert.equal(windowSeconds(label), null, label);
});

void test("probe helpers match _is_error_exhaustion and _keep_error_exhaustion", () => {
  const until = iso(NOW + HOUR);
  const lock: Scope = { status: "exhausted", exhausted_until: until, status_note: "x" };
  assert.equal(isErrorExhaustion(lock), true);
  assert.equal(
    isErrorExhaustion({ status: "exhausted", exhausted_until: "a", resets_at: "a" }),
    false,
  );
  assert.equal(
    isErrorExhaustion({ status: "exhausted", exhausted_until: "a", resets_at: "b" }),
    true,
  );
  assert.equal(
    keepErrorExhaustion(lock, { status: "exhausted", percent: 100, window: "5h" }, NOW),
    true,
  );
  assert.equal(keepErrorExhaustion(lock, { status: "ok", percent: 0, window: "5h" }, NOW), false);
  const sampled: Scope = { ...lock, used_percent: 80, window: "5h", resets_at: until };
  const reading = (percent: number, resetsAt: string) => ({
    status: "ok",
    percent,
    window: "5h",
    resetsAt,
  });
  assert.equal(keepErrorExhaustion(sampled, reading(50, until), NOW), false, "usage dropped");
  assert.equal(keepErrorExhaustion(sampled, reading(90, until), NOW), true, "no sign of recovery");
  assert.equal(
    keepErrorExhaustion(sampled, reading(90, iso(NOW + 6 * HOUR)), NOW),
    false,
    "window rolled over",
  );
  assert.equal(recoveredInProbe(sampled, { status: "ok", percent: 90, window: "reset" }), true);
  assert.equal(
    keepErrorExhaustion(lock, { status: "ok", percent: 90 }, NOW + 2 * HOUR),
    false,
    "lock expired",
  );
});

void test("windowSeconds matches _window_seconds for fixed-length labels", () => {
  const cases: [string, number | null][] = [
    ["weekly", 604_800],
    ["session", 18_000],
    ["5h", 18_000],
    ["daily", 86_400],
    ["30m", 1800],
    ["12x", null],
    ["monthly", null],
    ["0h", null],
  ];
  for (const [label, seconds] of cases) assert.equal(windowSeconds(label), seconds, label);
});

void test("paceProjection matches orch_quota_pacing.projections", () => {
  const input = {
    usedPercent: 40,
    windowSeconds: 18_000,
    resetMs: NOW + HOUR,
    observedMs: NOW - 600_000,
    nowMs: NOW,
  };
  assert.deepEqual(paceProjection(input), {
    projectedPercent: 52.173913043478265,
    remainingPercent: 20,
    eligible: true,
    nearReset: false,
  });
  assert.equal(
    paceProjection({ ...input, usedPercent: 10 })?.eligible,
    false,
    "below PACE_MIN_USED",
  );
  assert.equal(paceProjection({ ...input, usedPercent: 10, metered: true })?.eligible, true);
  assert.equal(
    paceProjection({ ...input, observedMs: NOW - 120 * 60_000 }),
    null,
    "reading too old",
  );
  assert.equal(paceProjection({ ...input, resetMs: NOW }), null, "already reset");
  assert.equal(paceProjection({ ...input, observedMs: NOW + 1 }), null, "observed in the future");
  assert.equal(paceProjection({ ...input, resetMs: NOW + 18_000_000 }), null, "no elapsed time");
  assert.equal(paceProjection({ ...input, resetMs: NOW + 900_000 })?.nearReset, true);
});
