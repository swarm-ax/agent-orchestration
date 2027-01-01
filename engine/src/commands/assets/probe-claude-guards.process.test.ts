import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import test, { type TestContext } from "node:test";

import { deferralReason } from "../shared/result.ts";
import { parseLiveProbeNow } from "./probe-live-args.ts";
import {
  FUTURE,
  NOW,
  credentials,
  oracle,
  sandbox,
  spelled,
  stubReply,
} from "./probe-sampler-claude-fixture.process.test.ts";
import { probeClaude } from "./probe-sampler-claude.ts";

// Refuse before sending with nothing written. After sending, answer once and never hand over.
const FAILED = { ok: false, error: "unverified (usage request failed)" };
const TOKEN = "sk-fake-token";

function setup(t: TestContext, token = "fixture") {
  const env = sandbox(t);
  credentials(env.CLAUDE_CONFIG_DIR, { accessToken: token });
  const cacheDir = join(env.HOME, "cache");
  return { env, cacheDir, ctx: { cacheDir, fresh: true, cacheTtl: 300 } };
}

const deferred = (reason: string) => (err: unknown) => deferralReason(err) === reason;

void test("Claude skips a runnable curl reached through a relative PATH entry", (t) => {
  const { env, cacheDir, ctx } = setup(t);
  const bin = join(env.HOME, "bin");
  mkdirSync(bin);
  const started = join(env.HOME, "started");
  writeFileSync(join(bin, "curl"), `#!/bin/sh\necho x >> '${started}'\n`, { mode: 0o700 });
  const PATH = relative(process.cwd(), bin);
  assert.equal(existsSync(join(PATH, "curl")), true);
  assert.throws(
    () => probeClaude({}, NOW, ctx, { env: { ...env, PATH } }),
    deferred("Claude usage transport needs Python"),
  );
  assert.equal(existsSync(started), false);
  assert.equal(existsSync(cacheDir), false);
  // Control: the same file runs once its entry is absolute.
  assert.deepEqual(probeClaude({}, NOW, ctx, { env: { ...env, PATH: bin } }), FAILED);
  assert.equal(readFileSync(started, "utf8"), "x\n");
});

void test("Claude skips a directory or a plain file named curl like the shell does", (t) => {
  const { env, ctx } = setup(t);
  const [dir, plain, bin] = [join(env.HOME, "dir"), join(env.HOME, "plain"), join(env.HOME, "bin")];
  mkdirSync(join(dir, "curl"), { recursive: true });
  mkdirSync(plain);
  mkdirSync(bin);
  writeFileSync(join(plain, "curl"), "#!/bin/sh\nexit 9\n", { mode: 0o600 });
  writeFileSync(join(bin, "curl"), `#!/bin/sh\n${stubReply("", "401", "{}")}`, { mode: 0o700 });
  for (const first of [dir, plain]) {
    const got = probeClaude({}, NOW, ctx, { env: { ...env, PATH: `${first}:${bin}` } });
    assert.deepEqual(got, { ok: false, error: "unverified (HTTP 401)" });
  }
});

void test("Claude never hands over to Python after curl has sent the request", (t) => {
  const { env, cacheDir, ctx } = setup(t);
  const log = join(env.HOME, "started");
  writeFileSync(join(env.HOME, "python3"), `#!/bin/sh\necho python >> '${log}'\n`, { mode: 0o700 });
  for (const body of [
    '{"five_hour":{"utilization":"abc"}}',
    '{"five_hour":{"utilization":{}}}',
    '{"extra_usage":{"is_enabled":true,"utilization":1,"used_credits":1,"decimal_places":true}}',
    "[]",
  ]) {
    writeFileSync(log, "");
    writeFileSync(
      join(env.HOME, "curl"),
      `#!/bin/sh
echo curl >> '${log}'
while IFS= read -r line; do :; done
${stubReply(body, "200", '{"server":["x"]\n}')}`,
      { mode: 0o700 },
    );
    const got = probeClaude({}, NOW, ctx, { env: { ...env, PATH: env.HOME } });
    assert.deepEqual(got, FAILED, body);
    assert.equal(readFileSync(log, "utf8"), "curl\n");
    assert.equal(existsSync(cacheDir), false);
  }
});

void test("Claude rejects a write-out without its closing mark", (t) => {
  const { env, cacheDir, ctx } = setup(t);
  for (const lines of [
    `printf '%s429 {}' "\${7%%%*}"\n`,
    `printf '429 {"retry-after":["9"]}%s' "\${7##*\\}}"\n`,
    // Without the opening mark, text at its usual offset must not pass for a status.
    `printf '%s429 {"retry-after":["9"]}%s' '${"x".repeat(40)}' "\${7##*\\}}"\n`,
    "printf 'plain'\n",
  ]) {
    writeFileSync(join(env.HOME, "curl"), `#!/bin/sh\n${lines}`, { mode: 0o700 });
    assert.deepEqual(probeClaude({}, NOW, ctx, { env: { ...env, PATH: env.HOME } }), FAILED);
    assert.equal(existsSync(cacheDir), false);
  }
});

void test("Claude sends only while the longest backoff still fits the UTC range", (t) => {
  const { env, cacheDir, ctx } = setup(t);
  const end = 253402300799000;
  let calls = 0;
  const request = () => {
    calls++;
    return { status: 429, retryAfter: "86400" };
  };
  assert.throws(
    () => probeClaude({}, { ...NOW, ms: end - 86_399_000 }, ctx, { env, request }),
    deferred("Claude usage clock outside UTC range"),
  );
  assert.equal(calls, 0);
  assert.equal(existsSync(cacheDir), false);
  const got = probeClaude({}, { ...NOW, ms: end - 86_400_000 }, ctx, { env, request });
  assert.deepEqual(got, {
    ok: false,
    error: "unverified (HTTP 429, backing off until 23:59Z)",
  });
  assert.equal(calls, 1);
});

void test("Claude bounds Retry-After seconds and dates like Python", (t) => {
  const { env } = setup(t);
  const ctx = { cacheDir: "", fresh: true, cacheTtl: 300 };
  for (const retryAfter of [
    "9".repeat(4300),
    "9".repeat(4301),
    "Thu, 24 Dec 2026 22:14:00 GMT",
    "Thu, 24 Dec 2026 22:20:00",
    "Thu, 31 Dec 2026 00:00:00 GMT",
  ]) {
    const got = probeClaude({}, NOW, ctx, { env, request: () => ({ status: 429, retryAfter }) });
    assert.equal(JSON.stringify(got), oracle(env, "claude", [{}, 429, null, retryAfter]));
  }
});

void test("Claude discards a reading whose note reflects the token", (t) => {
  const { env, cacheDir, ctx } = setup(t, TOKEN);
  const spend = (currency: string) => ({
    extra_usage: {
      is_enabled: true,
      utilization: 5,
      used_credits: 100,
      decimal_places: 2,
      currency,
    },
  });
  for (const [currency, ok] of [
    [`x${TOKEN}x`, false],
    ["USD", true],
  ] as const) {
    let calls = 0;
    const got = probeClaude({}, NOW, ctx, {
      env,
      request: () => {
        calls++;
        return { status: 200, body: spend(currency) };
      },
    });
    assert.equal(calls, 1);
    assert.equal(got.ok, ok);
    assert.equal(existsSync(cacheDir), ok);
    assert.equal(JSON.stringify(got).includes(TOKEN), false);
    if (!ok) assert.deepEqual(got, FAILED);
  }
});

void test("Claude refuses a cache that reflects the token before sending", (t) => {
  const { env, cacheDir, ctx } = setup(t, TOKEN);
  const good = { used_percent: 5, window: "5h", windows: [{ used_percent: 5, window: "5h" }] };
  const at = NOW.ms / 1000;
  let calls = 0;
  const request = () => {
    calls++;
    return { status: 500 };
  };
  probeClaude({}, NOW, ctx, { env, request: () => ({ status: 429 }) });
  const file = join(cacheDir, readdirSync(cacheDir)[0] ?? "");
  for (const [entry, sent] of [
    [{ result: { ...good, status_note: `a ${TOKEN}` }, fetched_at: at }, 0],
    [{ result: { ...good, windows: [{ window: TOKEN }] }, fetched_at: at }, 0],
    [{ result: { ...good, [`k-${TOKEN}`]: 1 }, fetched_at: at }, 0],
    [{ result: good, fetched_at: at, note: TOKEN }, 0],
    [{ result: good, fetched_at: at, note: `a ${TOKEN} b` }, 0],
    [{ result: good, fetched_at: at, note: "harmless" }, 1],
  ] as const) {
    const before = JSON.stringify(entry);
    writeFileSync(file, before);
    calls = 0;
    const probe = () => probeClaude({}, NOW, ctx, { env, request });
    if (sent) assert.equal(probe().ok, false);
    else assert.throws(probe, deferred("Claude usage cache reflects the credential"), before);
    assert.equal(calls, sent, before);
    assert.equal(readFileSync(file, "utf8"), before);
  }
});

// Every shape here was answered before the transport change. A cache is only a hint:
// ignore what is unknown or unusable, as Python does, and send at most one request.
void test("Claude reads caches with extra, missing or mistyped fields like Python", (t) => {
  const { env, cacheDir } = setup(t);
  const py = join(env.HOME, "py");
  const window = { used_percent: 5, window: "5h" };
  const good = { ...window, windows: [window] };
  const at = NOW.ms / 1000;
  const body = { five_hour: { utilization: 9 } };
  oracle(env, "claude", [{ _cache_dir: py }, 200, body, null]);
  const [name = ""] = readdirSync(py);
  mkdirSync(cacheDir);
  for (const [entry, hit] of [
    [{ result: good, fetched_at: at, schema: 2 }, 1],
    [{ result: { ...good, plan: "x" }, fetched_at: at }, 1],
    [{ result: { ...good, windows: [{ ...window, extra: [1] }] }, fetched_at: at }, 1],
    [{ result: { ...good, windows: [window, "odd", null] }, fetched_at: at }, 1],
    [{ result: { windows: [window] }, fetched_at: at }, 1],
    [{ result: good, fetched_at: at, backoff_until: String(at + 60) }, 1],
    [{ result: good, fetched_at: at, backoff_until: null }, 1],
    [{ result: { windows: [window, { ...window, resets_at: FUTURE }] }, fetched_at: at }, 1],
    [{ result: { windows: [window, { resets_at: "2026-12-01" }] }, fetched_at: at }, 0],
    [{ result: window, fetched_at: at }, 0],
    [{ result: { ...good, windows: {} }, fetched_at: at }, 0],
    [{ result: null, fetched_at: at }, 0],
    [{ result: [], fetched_at: at }, 0],
    [{ result: good }, 0],
    [{ result: good, fetched_at: "1" }, 0],
    [{ result: good, fetched_at: null, backoff_until: at + 60 }, 0],
    [{ schema: 2, backoff_until: at + 60 }, 0],
    [{ backoff_until: -1e20 }, 0],
    [{ fetched_at: 1e20 }, 0],
    [{}, 0],
  ] as const) {
    const before = JSON.stringify(entry);
    const waiting = "backoff_until" in entry && entry.backoff_until === at + 60;
    for (const [status, fresh] of [
      [200, false],
      [503, false],
      [429, true],
    ] as const) {
      for (const dir of [py, cacheDir]) writeFileSync(join(dir, name), before);
      const count = waiting || (hit && !fresh) ? 0 : 1;
      const cfg = { _cache_dir: py, _fresh: fresh, calls: count };
      const expected = oracle(env, "claude", [cfg, status, body, "90"]);
      let calls = 0;
      const got = probeClaude(
        {},
        NOW,
        { cacheDir, fresh, cacheTtl: 300 },
        {
          env,
          request: () => {
            calls++;
            return { status, body, retryAfter: "90" };
          },
        },
      );
      assert.equal(JSON.stringify(got), expected, before);
      assert.equal(calls, count, before);
      assert.equal(
        readFileSync(join(cacheDir, name), "utf8"),
        readFileSync(join(py, name), "utf8"),
        before,
      );
    }
  }
});

// Python keeps 5 and 5.0 apart. So must the note and every field a 429 writes back.
void test("Claude keeps the numeric spelling of a cache in its note and its rewrite", (t) => {
  const { env, cacheDir } = setup(t);
  const py = join(env.HOME, "py");
  oracle(env, "claude", [{ _cache_dir: py }, 200, { five_hour: { utilization: 9 } }, null]);
  const [name = ""] = readdirSync(py);
  mkdirSync(cacheDir);
  const at = String(NOW.ms / 1000);
  const result = (used: string, window: string) =>
    `{"result":{"used_percent":${used},"window":${window}},"fetched_at":1}`;
  for (const before of [
    '{"backoff_until":NaN,"x":1.0}',
    '{"backoff_until":-Infinity}',
    result("5.0", '"5h"'),
    result("5", '"monthly"'),
    result("5.0", '"weekly"'),
    result("1e-7", '"7d"'),
    result("NaN", '"7d"'),
    result("true", "null"),
    result("9007199254740993", "2.0"),
    result("[1.0,2,null]", '{"a":-0.0,"b":"c"}'),
    result('["🌿"]', '{"🌿":2}'),
    result('["é",1.0,9007199254740993]', '{"🌿":1.0,"b":[9007199254740993,{"c":-0.0}]}'),
    result('["it\\u0027s","a\\"b","\\u200b\\n",[],{}]', "[1e22,1e-7,true,null,-Infinity]"),
    // Python rounds a stamp to the microsecond before it reads the minute.
    ...["499.9999998", "499.9999993", "499.9999995", "500.0000004"].map((end) =>
      result("2", '"5h"').replace(":1}", `:1798150${end}}`),
    ),
    ...["-1e-7", "-0.0000006", "-1.5", "-60", "253402300799.99997"].map((stamp) =>
      result("2", '"5h"').replace(":1}", `:${stamp}}`),
    ),
    // The fraction of a stamp before 1970 is negative. Just past the tie it reaches 23:59.
    ...["-0.00000050000000001", "-0.0000005"].map((stamp) =>
      result("2", '"5h"').replace(":1}", `:${stamp}}`),
    ),
    `{"result":null,"fetched_at":${at}}`,
    `{"result":{"windows":[{"used_percent":1.0,"window":"5h"}]},"fetched_at":${at}.0}`,
    `{"fetched_at":true,"backoff_until":1,"schema":2.0}`,
    '{"b":1E2,"10":-0,"2":-0.0,"__proto__":9007199254740993,"n":NaN,"i":[-Infinity,1e999]}',
    '{"text":"\\u00e9é\\u007f\\/","text":"last","s":"é\\u007f\\/\\n"}',
    `{"big":1${"0".repeat(4299)},"used_percent":3.0,"window":"5h"}`,
    `{"result":{"used_percent":5.0,"window":"5h"},"fetched_at":1,"deep":${"[".repeat(300)}2.0${"]".repeat(300)}}`,
  ]) {
    for (const status of [503, 429]) {
      for (const dir of [py, cacheDir]) writeFileSync(join(dir, name), before);
      const cfg = { _cache_dir: py, _fresh: true, calls: 1 };
      const expected = oracle(env, "claude", [cfg, status, null, "90"]);
      let calls = 0;
      const request = () => {
        calls++;
        return { status, retryAfter: "90" };
      };
      const got = probeClaude({}, NOW, { cacheDir, fresh: true, cacheTtl: 300 }, { env, request });
      assert.equal(JSON.stringify(got), expected, before.slice(0, 200));
      assert.equal(calls, 1);
      assert.equal(
        readFileSync(join(cacheDir, name), "utf8"),
        readFileSync(join(py, name), "utf8"),
      );
    }
  }
});

/** Run both sides once on the same cache file. Neither may change it. */
function both(t: TestContext) {
  const { env, cacheDir } = setup(t);
  const py = join(env.HOME, "py");
  oracle(env, "claude", [{ _cache_dir: py }, 200, { five_hour: { utilization: 9 } }, null]);
  const [name = ""] = readdirSync(py);
  mkdirSync(cacheDir);
  return (before: string, fresh: boolean, sent: number, status = 503) => {
    for (const dir of [py, cacheDir]) writeFileSync(join(dir, name), before);
    const cfg = { _cache_dir: py, _fresh: fresh, calls: sent };
    const expected = oracle(env, "claude", [cfg, status, null, null]);
    let calls = 0;
    const request = () => {
      calls++;
      return { status };
    };
    const got = probeClaude({}, NOW, { cacheDir, fresh, cacheTtl: 300 }, { env, request });
    assert.equal(calls, sent, before.slice(0, 200));
    for (const dir of [py, cacheDir]) assert.equal(readFileSync(join(dir, name), "utf8"), before);
    return { got, expected };
  };
}

void test("Claude returns a fresh cache with every digit of its integers", (t) => {
  const run = both(t);
  for (const fields of [
    '"windows":[{}],"used_percent":12345678901234567',
    '"windows":[{"used_percent":9007199254740993,"window":"5h"}],"used_percent":-9007199254740993',
    '"windows":[{"extra":[9007199254740993,{"n":123456789012345678901234567890}]}],"x":1.0',
    '"windows":[{"resets_at":null}],"plan":{"limits":[9007199254740992,9007199254740991,2.5]}',
    '"windows":[{}],"s":["🌿",1e-7,true,null,[],{}],"__proto__":{"a":9007199254740993}',
  ]) {
    const before = `{"result":{${fields}},"fetched_at":1798150500,"schema":2}`;
    const { got, expected } = run(before, false, 0);
    assert.equal(spelled(got), expected, before);
  }
});

void test("Claude rounds a wait to the microsecond before naming its minute", (t) => {
  const run = both(t);
  for (const end of ["559.9999998", "559.9999993", "560", "619.9999999"]) {
    const { got, expected } = run(`{"schema":2,"backoff_until":1798150${end}}`, false, 0);
    assert.equal(JSON.stringify(got), expected, end);
  }
});

void test("Claude names every refused status with the cache it kept", (t) => {
  const run = both(t);
  for (const status of [300, 304, 399, 400, 599]) {
    const { got, expected } = run("{}", false, 1, status);
    assert.equal(JSON.stringify(got), expected);
  }
});

// A cache may nest deeper than the call stack. Supported Python versions stop at different
// depths, so this spells the expected text itself.
void test("Claude reads and rewrites a cache nested deeper than the call stack", (t) => {
  const { env, cacheDir } = setup(t);
  let calls = 0;
  const probe = (status: number, fresh = true) => {
    calls = 0;
    const request = () => {
      calls++;
      return { status, retryAfter: "90" };
    };
    return probeClaude({}, NOW, { cacheDir, fresh, cacheTtl: 300 }, { env, request });
  };
  probe(429);
  const file = join(cacheDir, readdirSync(cacheDir)[0] ?? "");
  const until = NOW.ms / 1000 + 90;
  for (const depth of [4000, 40_000]) {
    for (const [open, close, shown] of [
      ["[", "]", "["],
      ['{"a": ', "}", "{'a': "],
    ] as const) {
      const value = `${open.repeat(depth)}1.0${close.repeat(depth)}`;
      const text = `${shown.repeat(depth)}1.0${close.repeat(depth)}`;
      for (const [result, last] of [
        [`{"used_percent": ${value}, "window": "5h"}`, `${text}% of 5h`],
        [`{"used_percent": 5.0, "window": ${value}}`, `5.0% of ${text}`],
      ] as const) {
        const before = `{"result": ${result}, "fetched_at": 1}`;
        for (const [status, reason, after] of [
          [503, "HTTP 503", before],
          [
            429,
            "HTTP 429, backing off until 22:16Z",
            before.replace("1}", `1, "backoff_until": ${until}.0}`),
          ],
        ] as const) {
          writeFileSync(file, before);
          const got = probe(status);
          assert.ok(
            !got.ok && got.error === `unverified (${reason}); last known ${last} at 00:00Z`,
          );
          assert.equal(calls, 1);
          assert.ok(readFileSync(file, "utf8") === after);
        }
      }
      writeFileSync(
        file,
        `{"result":{"windows":[{}],"extra":${value}},"fetched_at":${NOW.ms / 1000}}`,
      );
      const got = probe(500, false);
      assert.equal(calls, 0);
      let inner: unknown = got.ok ? Object.entries(got.result).at(-1)?.[1] : undefined;
      let levels = 0;
      for (; typeof inner === "object" && inner !== null; levels++) inner = Object.values(inner)[0];
      assert.deepEqual([levels, inner], [depth, 1]);
    }
  }
});

// Python raises on such a wait before it asks the provider.
void test("Claude hands over a cache whose backoff never ends before any request", (t) => {
  const { env, cacheDir } = setup(t);
  oracle(env, "claude", [{ _cache_dir: cacheDir }, 200, { five_hour: { utilization: 9 } }, null]);
  const file = join(cacheDir, readdirSync(cacheDir)[0] ?? "");
  for (const until of ["Infinity", "1e999", `1${"0".repeat(400)}`]) {
    const before = `{"backoff_until":${until}}`;
    writeFileSync(file, before);
    const request = () => assert.fail("unexpected request");
    assert.throws(
      () => probeClaude({}, NOW, { cacheDir, fresh: true, cacheTtl: 300 }, { env, request }),
      (error) => deferralReason(error) !== undefined,
    );
    assert.equal(readFileSync(file, "utf8"), before);
  }
});

void test("Claude refuses an unrepresentable clock even when its cache looks fresh", (t) => {
  const { env, cacheDir } = setup(t);
  const ctx = { cacheDir, fresh: false, cacheTtl: 300 };
  probeClaude({}, NOW, ctx, { env, request: () => ({ status: 429 }) });
  const file = join(cacheDir, readdirSync(cacheDir)[0] ?? "");
  const result = { used_percent: 5, window: "5h", windows: [{ used_percent: 5, window: "5h" }] };
  writeFileSync(file, JSON.stringify({ result, fetched_at: 253402300799 }));
  const at = (ms: number) => probeClaude({}, { ...NOW, ms }, ctx, { env });
  assert.deepEqual(at(253402300799000), { ok: true, result });
  assert.throws(() => at(253402300800000), deferred("Claude usage clock outside UTC range"));
});

void test("Claude keeps the last reading when a reply has no usable status or body", (t) => {
  const { env, ctx } = setup(t);
  const body = { five_hour: { utilization: 9 } };
  const py = join(env.HOME, "py");
  const cfg = { _cache_dir: py, _fresh: true, calls: 1 };
  oracle(env, "claude", [cfg, 200, body, null]);
  probeClaude({}, NOW, ctx, { env, request: () => ({ status: 200, body }) });
  const expected = oracle(env, "claude", [cfg, 0, null, null]);
  for (const reply of [
    { status: 199, body },
    { status: 600, body },
    { status: 200.5, body },
    { status: 200, body: undefined },
  ])
    assert.equal(
      JSON.stringify(probeClaude({}, NOW, ctx, { env, request: () => reply })),
      expected,
    );
});

void test("Claude writes and quotes whole spend percentages as Python floats", (t) => {
  const { env, cacheDir, ctx } = setup(t);
  const py = join(env.HOME, "py");
  const cap = { utilization: 5 };
  for (const extra of [
    { utilization: 7, daily: cap, weekly: cap },
    { daily: cap },
    { weekly: cap },
  ]) {
    const body = { extra_usage: { is_enabled: true, ...extra } };
    for (const dir of [py, cacheDir]) rmSync(dir, { recursive: true, force: true });
    for (const status of [200, 503]) {
      const expected = oracle(env, "claude", [
        { _cache_dir: py, _fresh: true, calls: 1 },
        status,
        body,
        null,
      ]);
      const got = probeClaude({}, NOW, ctx, { env, request: () => ({ status, body }) });
      assert.equal(JSON.stringify(got), expected);
      const [file = ""] = readdirSync(py);
      assert.equal(
        readFileSync(join(cacheDir, file), "utf8"),
        readFileSync(join(py, file), "utf8"),
      );
    }
  }
});

void test("Claude stamps the cache and backoff from a microsecond clock like Python", (t) => {
  const { env, cacheDir, ctx } = setup(t);
  const py = join(env.HOME, "py");
  const body = {
    five_hour: { utilization: 9, resets_at: "2026-12-24T22:15:00.654321Z" },
    seven_day: { utilization: 4, resets_at: "2026-W53-1" },
  };
  for (const micros of ["000003", "123457", "654320", "654321", "999999"]) {
    const iso = `2026-12-25T00:15:00.${micros}+02:00`;
    const { now } = parseLiveProbeNow(iso, { TZ: "UTC" });
    for (const [status, retryAfter] of [
      [200, ""],
      [429, "90"],
      [429, "Thu, 24 Dec 2026 22:20:00 GMT"],
      [429, ""],
    ] as const) {
      for (const dir of [py, cacheDir]) rmSync(dir, { recursive: true, force: true });
      const cfg = { _cache_dir: py, _fresh: true, calls: 1 };
      const expected = oracle(env, "claude", [cfg, status, body, retryAfter], iso);
      const got = probeClaude({}, now, ctx, {
        env,
        request: () => ({ status, body, retryAfter }),
      });
      assert.equal(JSON.stringify(got), expected, micros);
      const [file = ""] = readdirSync(py);
      assert.equal(
        readFileSync(join(cacheDir, file), "utf8"),
        readFileSync(join(py, file), "utf8"),
      );
    }
  }
});

void test("Claude stops reusing a cached window at its exact reset instant", (t) => {
  const { env, cacheDir } = setup(t);
  const ctx = { cacheDir, fresh: false, cacheTtl: 300 };
  probeClaude({}, NOW, ctx, { env, request: () => ({ status: 429 }) });
  const file = join(cacheDir, readdirSync(cacheDir)[0] ?? "");
  for (const [resets_at, calls] of [
    ["2026-12-24T22:15:00.000001Z", 0],
    ["2026-12-24T22:15:00Z", 1],
  ] as const) {
    const window = { used_percent: 5, window: "5h", resets_at };
    const cached = JSON.stringify({
      result: { ...window, windows: [window] },
      fetched_at: NOW.ms / 1000,
    });
    writeFileSync(file, cached);
    const cfg = { _cache_dir: cacheDir, calls };
    const expected = oracle(env, "claude", [cfg, 503, null, null]);
    let sent = 0;
    const request = () => {
      sent++;
      return { status: 503 };
    };
    assert.equal(JSON.stringify(probeClaude({}, NOW, ctx, { env, request })), expected);
    assert.equal(sent, calls);
  }
});
