import assert from "node:assert/strict";
import { existsSync, writeFileSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import {
  NOW,
  sandbox,
  credentials,
  oracle,
  stubReply,
} from "./probe-sampler-claude-fixture.process.test.ts";
import { probeClaude } from "./probe-sampler-claude.ts";

// Decide every body once. Never cache an invalid observation, emit a reflected token,
// or defer to the oracle after a request. Cache reads must use the same reset parser.
const standard = (utilization: unknown, resets_at?: unknown) => ({
  five_hour: { utilization, resets_at },
});
const extra = (fields: Record<string, unknown>) => ({
  extra_usage: { is_enabled: true, utilization: 45, ...fields },
});
const samples: unknown[] = [
  {},
  standard(55, "2021-W02-3"),
  standard(4, "2027-W01-7T01:00:00+02:00"),
  standard(4, "2027W011"),
  standard(7, "2027-W01"),
  standard(8, "2027-W53-1"),
  standard(7, "2026-W53-1"),
  standard(7, "2027-W01-8"),
  standard(7, "2027-W00-1"),
  standard(7, "2027-W01-0"),
  standard(7, "2026-W99-1"),
  standard(7, "0000-W10-1"),
  standard(7, "9999-W52-7"),
  standard(7, 20270102),
  standard(7, 1798150600),
  standard(7, "2026-12-24T22:15:00.000001Z"),
  standard(true),
  standard(false),
  standard(" １_２.３e0 "),
  standard("1e25"),
  standard("1e-6"),
  { five_hour: { utilization: 10 }, seven_day: { utilization: 10, resets_at: "2027-W02-2" } },
  { spend: { enabled: false, percent: 100 } },
  { spend: { enabled: true, percent: 9.123 } },
  extra({ used_credits: 1e24, monthly_limit: -1e30, decimal_places: 2, currency: "€" }),
  extra({ used_credits: 1e21, decimal_places: 0 }),
  extra({ used_credits: 1e28, decimal_places: 6 }),
  extra({ used_credits: 1e30, decimal_places: 7 }),
  extra({ utilization: true, spend_limit_reached: true }),
  extra({
    utilization: false,
    daily: { utilization: 88.987 },
    weekly: { spend_limit_reached: true },
  }),
  { ...standard(5), ...extra({ utilization: 85, weekly: { utilization: 100 } }) },
  { ...standard(7, "2025-01-01"), ...extra({ utilization: 10 }) },
  { ...extra({ utilization: 0 }), spend: { percent: 33 } },
  {
    spend: {
      enabled: true,
      percent: 2,
      used: { amount_minor: 1e28, exponent: 3 },
      limit: { amount_minor: 44, exponent: true },
    },
  },
];
void test("Claude interprets week dates, numeric resets, spend and precision like Python", (t) => {
  const env = sandbox(t);
  credentials(env.CLAUDE_CONFIG_DIR, { accessToken: "fixture" });
  const py = join(env.HOME, "py");
  const cacheDir = join(env.HOME, "ts");
  const ctx = { cacheDir, cacheTtl: 300, fresh: true };
  for (const body of samples) {
    for (const dir of [py, cacheDir]) rmSync(dir, { force: true, recursive: true });
    const expected = oracle(env, "claude", [{ calls: 1, _cache_dir: py }, 200, body, null]);
    let calls = 0;
    const got = probeClaude({}, NOW, ctx, {
      env,
      request: () => {
        calls++;
        return { body, status: 200 };
      },
    });
    assert.equal(calls, 1);
    assert.equal(JSON.stringify(got), expected, JSON.stringify(body));
    assert.equal(existsSync(cacheDir), got.ok);
    if (got.ok) {
      const file = readdirSync(py)[0] ?? "";
      assert.equal(
        readFileSync(join(cacheDir, file), "utf8"),
        readFileSync(join(py, file), "utf8"),
        JSON.stringify(body),
      );
    }
  }
});
void test("Claude contains malformed payloads and reflected credentials", (t) => {
  const env = sandbox(t);
  credentials(env.CLAUDE_CONFIG_DIR, { accessToken: "fixture" });
  const ctx = { cacheDir: join(env.HOME, "cache"), cacheTtl: 300, fresh: true };
  for (const body of [
    undefined,
    null,
    [],
    1,
    "",
    standard("NaN"),
    standard("Infinity"),
    standard("1e999"),
    standard({}),
    standard("4__3"),
    extra({ used_credits: 1, decimal_places: true }),
    extra({ used_credits: 20, decimal_places: 2, currency: "Bearer fixture" }),
  ]) {
    let calls = 0;
    const got = probeClaude({}, NOW, ctx, {
      env,
      request: () => {
        calls++;
        return { body, status: 200 };
      },
    });
    assert.equal(calls, 1);
    assert.deepEqual(got, { ok: false, error: "unverified (usage request failed)" });
    assert.equal(existsSync(ctx.cacheDir), false);
  }
});

const nested = (open: string, close: string, depth: number) =>
  `{"five_hour":{"utilization":4},"foo":${open.repeat(depth)}0${close.repeat(depth)}}`;
const spent = (used: string, limit: string, exponent: string) =>
  `{"spend":{"enabled":true,"percent":5,"used":{"amount_minor":${used},"exponent":${exponent}},"limit":{"amount_minor":${limit},"exponent":${exponent}}}}`;
const credits = (used: string, limit: string, places: string) =>
  `{"extra_usage":{"is_enabled":true,"utilization":5,"used_credits":${used},"monthly_limit":${limit},"decimal_places":${places}}}`;
const curl = (home: string, raw: string) =>
  writeFileSync(
    join(home, "curl"),
    `#!/bin/sh
while IFS= read -r line; do :; done
echo 1 >> "$HOME/count"
${stubReply(raw, "200", '{"server":["x"]\n}')}`,
    { mode: 0o700 },
  );
void test("Claude preserves precision types and rejects invalid JSON on the wire", (t) => {
  const env = sandbox(t);
  credentials(env.CLAUDE_CONFIG_DIR, { accessToken: "fixture" });
  const cacheDir = join(env.HOME, "cache");
  const ctx = { cacheDir, cacheTtl: 300, fresh: true };
  const count = join(env.HOME, "count");
  const py = join(env.HOME, "py");
  for (const [raw, valid] of [
    [
      '{"extra_usage":{"is_enabled":true,"utilization":45,"used_credits":125,"decimal_places":2.0}}',
      true,
    ],
    ['{"spend":{"enabled":true,"percent":5,"used":{"amount_minor":22,"exponent":1.0}}}', true],
    ['{"five_hour":{"utilization":8},"extra_usage":{"is_enabled":true,"utilization":NaN}}', true],
    ['{"five_hour":{"utilization":7}}', true],
    ['{"five_hour":{"utilization":10000000000000000000000000}}', true],
    ['{"five_hour":{"utilization":7,"x":[1.5,{}]},"seven_day":[1],"extra_usage":[[]]}', true],
    [`{"five_hour":{"utilization":7},"ignored":1${"0".repeat(4299)}}`, true],
    [`{"five_hour":{"utilization":7},"ignored":1${"0".repeat(4300)}}`, false],
    // Ignored metadata has no say in a valid reading, however deep it nests.
    [nested("[", "]", 200), true],
    [nested("[", "]", 201), true],
    [nested('{"a":', "}", 201), true],
    [nested('[{"a": [], "b" : {} , "c":[1 , ', "]}]", 100), true],
    [nested("[", "]", 900), true],
    [nested("[", "]", 201).replace("]]", "}]"), false],
    [nested('{"a":', "}", 201).replace("}}", "},}"), false],
    // An int divides once, from all its digits. NaN and infinities print as text.
    ...["9007199254740993", "-9007199254740993", "123456789012345678901234567890", "true"].flatMap(
      (n) => [
        [spent(n, "1", "2"), true] as const,
        [spent("1", n, "3"), true] as const,
        [credits(n, "1", "2"), true] as const,
        [credits("1", n, "3"), true] as const,
      ],
    ),
    ...["NaN", "Infinity", "-Infinity", "1e999", "9007199254740993.0"].flatMap((n) => [
      [spent(n, "1", "2"), true] as const,
      [spent("1", n, "0"), true] as const,
      [credits(n, "1", "2"), true] as const,
      [credits("1", n, "0"), true] as const,
    ]),
    [spent(`1${"0".repeat(400)}`, "1", "2"), false],
    [credits("1", `1${"0".repeat(400)}`, "2"), false],
    [credits("NaN", "1", "true"), false],
    [credits("1", "2", '2,"currency":2.0'), true],
    // A currency prints each member as Python's repr does.
    ...[
      '["🌿",1.0]',
      '["é",9007199254740993,1e-7,-0.0,NaN,true,null,"it\'s",[],{}]'.replace("'", "\\u0027"),
      '{"é":1.0,"b":[9007199254740993,{"🌿":"\\u200b\\n"}]}',
    ].map((currency) => [credits("125", "2", `2,"currency":${currency}`), true] as const),
    [spent("NaN", "1", "7"), true],
    ['{"five_hour":{"utilization":7,"resets_at":20270102.0}}', true],
    // Python reads the text of a number as a date.
    ['{"five_hour":{"utilization":7,"resets_at":202701020123456.5}}', true],
    [spent("1", "2", "-1"), true],
    [credits("1", "2", "-1"), true],
    [
      spent('"5"', "null", "2").replace(
        "}}}",
        '}},"extra_usage":{"used_credits":3,"decimal_places":1}}',
      ),
      true,
    ],
    [
      credits("1", "2", '2,"currency":""').replace(
        "}}",
        '},"spend":{"currency":"USD","percent":9}}',
      ),
      true,
    ],
    [credits("1", "2", '2,"currency":null').replace("}}", '},"spend":{"currency":""}}'), true],
    [credits("1", "2", "2").replace("{", '{"five_hour":null,"seven_day":[],'), true],
    ['{"extra_usage":{"is_enabled":true,"utilization":NaN},"spend":{"percent":6}}', true],
    ['{"five_hour":{"utilization":Infinity}}', false],
    [`{"extra_usage":{"is_enabled":true,"utilization":1${"0".repeat(400)}}}`, false],
    ["", false],
    ["{", false],
    ["null", false],
    ["[]", false],
    ['{"five_hour":{"utilization":NaN}}', false],
  ] as const) {
    rmSync(cacheDir, { recursive: true, force: true });
    writeFileSync(count, "");
    curl(env.HOME, raw);
    const got = probeClaude({}, NOW, ctx, { env: { ...env, PATH: env.HOME } });
    assert.equal(readFileSync(count, "utf8"), "1\n");
    if (!valid) assert.deepEqual(got, { ok: false, error: "unverified (usage request failed)" });
    else {
      rmSync(py, { recursive: true, force: true });
      const expected = oracle(env, "wire", [{ calls: 1, _cache_dir: py }, 200, raw, null]);
      assert.equal(JSON.stringify(got), expected, raw.slice(0, 200));
      const [file = ""] = readdirSync(py);
      assert.equal(
        readFileSync(join(cacheDir, file), "utf8"),
        readFileSync(join(py, file), "utf8"),
      );
    }
    assert.equal(existsSync(cacheDir), valid);
  }
});

// Supported Python versions stop at different depths, so this spells the expected text itself.
void test("Claude prints a currency nested deeper than the call stack", (t) => {
  const env = sandbox(t);
  credentials(env.CLAUDE_CONFIG_DIR, { accessToken: "fixture" });
  const cacheDir = join(env.HOME, "cache");
  const count = join(env.HOME, "count");
  for (const depth of [4000, 40_000]) {
    for (const [raw, shown] of [
      ["[".repeat(depth) + "1.0" + "]".repeat(depth), undefined],
      ['{"a":'.repeat(depth) + "1.0" + "}".repeat(depth), "{'a': "],
    ] as const) {
      writeFileSync(count, "");
      curl(env.HOME, credits("125", "2", `2,"currency":${raw}`));
      const ctx = { cacheDir, cacheTtl: 300, fresh: true };
      const got = probeClaude({}, NOW, ctx, { env: { ...env, PATH: env.HOME } });
      const text = shown === undefined ? raw : raw.replaceAll('{"a":', shown);
      const note = `${text}: used 1.25, limit 0.02`;
      assert.ok(got.ok && got.result.status_note === note);
      assert.equal(readFileSync(count, "utf8"), "1\n");
      const file = readFileSync(join(cacheDir, readdirSync(cacheDir)[0] ?? ""), "utf8");
      assert.ok(file.includes(`"status_note": "${note}"}`));
    }
  }
});

void test("Claude uses ISO weeks for cache expiry before transport", (t) => {
  const env = sandbox(t);
  credentials(env.CLAUDE_CONFIG_DIR, { accessToken: "fixture" });
  const cacheDir = join(env.HOME, "cache");
  const ctx = { cacheDir, cacheTtl: 300, fresh: false };
  const body = standard(3);
  oracle(env, "claude", [
    { _cache_dir: cacheDir, calls: 1 },
    200,
    standard(72, "2027-W01-1"),
    null,
  ]);
  const file = join(cacheDir, readdirSync(cacheDir)[0] ?? "");
  const raw = readFileSync(file, "utf8");
  for (const [reset, count] of [
    ["2027-W01-1", 0],
    ["2025W011", 1],
  ] as const) {
    const before = raw.replaceAll("2027-01-03T22:00:00+00:00", reset);
    assert.notEqual(before, raw);
    writeFileSync(file, before);
    const expected = oracle(env, "claude", [
      { _cache_dir: cacheDir, calls: count },
      200,
      body,
      null,
    ]);
    const bytes = readFileSync(file, "utf8");
    writeFileSync(file, before);
    let calls = 0;
    const got = probeClaude({}, NOW, ctx, {
      env,
      request: () => {
        calls++;
        return { status: 200, body };
      },
    });
    assert.equal(calls, count);
    assert.equal(JSON.stringify(got), expected);
    assert.equal(readFileSync(file, "utf8"), bytes);
  }
});
