import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { pythonRegex } from "../../parity/regex.ts";
import {
  ISO,
  NOW,
  FUTURE,
  sandbox,
  oracle,
  credentials,
  stubReply,
} from "./probe-sampler-claude-fixture.process.test.ts";
void test("Claude matches the Python OAuth request, window order, rounding and spend details", async (t) => {
  const env = sandbox(t);
  const { probeClaude } = await import("./probe-sampler-claude.ts");
  const context = { cacheDir: "", fresh: false, cacheTtl: 300 };
  const cfg = { config_dir: "~/custom" };
  const body = {
    five_hour: { utilization: "81.25", resets_at: "2026-W52-5T01:00:00.000001Z" },
    seven_day: { utilization: 81.24, resets_at: "2026-12-30" },
    extra_usage: {
      is_enabled: true,
      spend_limit_reached: true,
      daily: { utilization: 3.456 },
      weekly: { spend_limit_reached: true },
      currency: "USD",
      monthly_limit: 1234,
      decimal_places: 2,
    },
    spend: { used: { amount_minor: 155, exponent: 2 } },
  };
  const request = (url: string, headers: Record<string, string>) => {
    assert.equal(url, "https://api.anthropic.com/api/oauth/usage");
    assert.deepEqual(headers, {
      Authorization: "Bearer fixture",
      "anthropic-beta": "oauth-2025-04-20",
      Accept: "application/json",
    });
    return { status: 200, body };
  };
  const compare = () => {
    const expected = oracle(env, "claude", [cfg, 200, body, null]);
    assert.equal(JSON.stringify(probeClaude(cfg, NOW, context, { env, request })), expected);
  };
  compare();
  for (const entry of [
    { claudeAiOauth: { accessToken: "fixture" }, oauth: { accessToken: "ignored" } },
    { claudeAiOauth: {}, oauth: { accessToken: "fixture" } },
    { claudeAiOauth: { unrelated: true }, accessToken: "fixture" },
    { claudeAiOauth: { accessToken: "" }, accessToken: "fixture" },
  ]) {
    credentials(join(env.HOME, "custom"), entry);
    compare();
  }
});

void test("Claude matches cache reuse, fresh checks, backoff and stale notes", async (t) => {
  const env = sandbox(t);
  const { probeClaude } = await import("./probe-sampler-claude.ts");
  credentials(env.CLAUDE_CONFIG_DIR, { accessToken: "fixture" });
  const pyCache = join(env.HOME, "python-cache");
  const tsCache = join(env.HOME, "native-cache");
  const body = { five_hour: { utilization: 23.44, resets_at: FUTURE } };
  const iso = "2026-12-25T00:15:00.000003+02:00";
  const { parseLiveProbeNow } = await import("./probe-live-args.ts");
  const { now } = parseLiveProbeNow(iso, { TZ: "UTC" });
  for (const [status, fresh, retryAfter] of [
    [200, false, ""],
    [500, false, ""],
    [503, true, ""],
    [429, true, "Fri, 25 Dec 2026 00:20:00 +0200"],
    [200, true, ""],
  ] as const) {
    const expected = oracle(
      env,
      "claude",
      [{ _cache_dir: pyCache, _fresh: fresh }, status, body, retryAfter],
      iso,
    );
    const got = probeClaude(
      {},
      now,
      { cacheDir: tsCache, fresh, cacheTtl: 300 },
      {
        env,
        request: () => ({ status, body, retryAfter }),
      },
    );
    assert.equal(JSON.stringify(got), expected);
    const [file] = readdirSync(tsCache);
    assert.notEqual(file, undefined);
    if (file === undefined) return;
    assert.deepEqual(readdirSync(pyCache), [file]);
    const raw = readFileSync(join(tsCache, file), "utf8");
    assert.equal(
      JSON.stringify(JSON.parse(raw)),
      JSON.stringify(JSON.parse(readFileSync(join(pyCache, file), "utf8"))),
    );
    assert.equal(statSync(join(tsCache, file)).mode & 0o777, 0o600);
    assert.equal(raw.includes("fixture"), false);
  }
});

void test("Claude skips overflowed resets and rejects unsupported response shapes before caching", async (t) => {
  const env = sandbox(t);
  const { probeClaude } = await import("./probe-sampler-claude.ts");
  credentials(env.CLAUDE_CONFIG_DIR, { accessToken: "fixture" });
  const body = {
    five_hour: { utilization: 99, resets_at: "9999-12-31T23:30:00-01:00" },
    seven_day: { utilization: 80, resets_at: "2026-12-24T12:00:00Z" },
    extra_usage: { is_enabled: true, utilization: 50 },
  };
  const context = { cacheDir: join(env.HOME, "cache"), fresh: false, cacheTtl: 300 };
  assert.equal(
    JSON.stringify(probeClaude({}, NOW, context, { env, request: () => ({ status: 200, body }) })),
    oracle(env, "claude", [{}, 200, body, null]),
  );
  let calls = 0;
  assert.deepEqual(
    probeClaude({}, NOW, context, {
      env,
      request: () => {
        calls++;
        return { status: 200, body: [] };
      },
    }),
    { ok: false, error: "unverified (usage request failed)" },
  );
  assert.equal(calls, 1);
  assert.equal(existsSync(context.cacheDir), false);
});

void test("Claude never starts a relative curl found through an empty or relative PATH entry", async (t) => {
  const env = sandbox(t);
  const { probeClaude } = await import("./probe-sampler-claude.ts");
  const { deferralReason } = await import("../shared/result.ts");
  credentials(env.CLAUDE_CONFIG_DIR, { accessToken: "fixture" });
  const context = { cacheDir: join(env.HOME, "cache"), fresh: false, cacheTtl: 300 };
  for (const PATH of ["", ":", ".:relative:"]) {
    assert.throws(
      () => probeClaude({}, NOW, context, { env: { ...env, PATH } }),
      (err) => deferralReason(err) !== undefined,
    );
  }
  assert.equal(existsSync(context.cacheDir), false);
});

void test("the quota sink matches Python row order, timestamp, scope, and decimal deduplication", async (t) => {
  const env = sandbox(t);
  const { appendQuotaSamples } = await import("./probe-sample-sink.ts");
  const { quotaSamples } = await import("./probe-sample-helpers.ts");
  const tsPath = join(env.HOME, "native", "ledger.jsonl");
  const pyPath = join(env.HOME, "python", "ledger.jsonl");
  const result = (used_percent: number, resets_at = FUTURE) => ({
    groups: [
      {
        name: "é 🌿",
        windows: [
          { window: "5h", used_percent, resets_at },
          { window: "5h", used_percent, resets_at },
          { window: "5h", used_percent, resets_at, informational: true as const },
        ],
      },
    ],
  });
  const cases = [
    [result(0.3), 0, 15],
    [result(2.2999999999999998, "2026-12-25T01:01:00Z"), 10, 15],
    [result(2.3), 20, 15],
    [result(2.3, "2026-12-25T01:01:01Z"), 30, 15],
    [result(2.3, "2026-12-25T01:01:01Z"), 930, 15],
    [result(2.3), 931, 0],
  ] as const;
  oracle(
    env,
    "ledger",
    cases.map(([sample, delay, interval]) => [pyPath, sample, delay, interval]),
  );
  for (const [sample, delay, interval] of cases) {
    const stamp = new Date(NOW.ms + (delay + 7200) * 1000).toISOString().slice(0, 19) + "+02:00";
    appendQuotaSamples(tsPath, quotaSamples("demo", sample), stamp, interval, env);
  }
  const stable = (file: string) =>
    readFileSync(file, "utf8").replaceAll(
      pythonRegex('"idempotency_key":"[a-f0-9]{32}"', "g"),
      '"idempotency_key":"fixture"',
    );
  assert.equal(stable(tsPath), stable(pyPath));
});

void test("the quota sink leaves empty batches and unsupported split ledgers untouched", async (t) => {
  const env = sandbox(t);
  const { appendQuotaSamples } = await import("./probe-sample-sink.ts");
  const path = join(env.HOME, "state", "ledger.jsonl");
  appendQuotaSamples(path, [], ISO, 15, env);
  assert.equal(existsSync(join(env.HOME, "state")), false);
  mkdirSync(join(env.HOME, "state"));
  writeFileSync(path + ".usage.jsonl", "");
  assert.throws(() =>
    appendQuotaSamples(
      path,
      [
        {
          provider: "demo",
          window: "5h",
          used_percent: 25,
          resets_at: FUTURE,
        },
      ],
      ISO,
      15,
      env,
    ),
  );
  assert.deepEqual(readdirSync(join(env.HOME, "state")), ["ledger.jsonl.usage.jsonl"]);
});

void test("the real Claude transport keeps the token on stdin and reads Retry-After", async (t) => {
  const env = sandbox(t);
  const { probeClaude } = await import("./probe-sampler-claude.ts");
  credentials(env.CLAUDE_CONFIG_DIR, { accessToken: "fixture" });
  const bin = join(env.HOME, "bin");
  mkdirSync(bin);
  writeFileSync(
    join(bin, "curl"),
    `#!/bin/sh
[ "$1" = "-qs" ] && [ "$5" = "@-" ] && [ "$8" = "https://api.anthropic.com/api/oauth/usage" ] || exit 1
for arg do
  [ "$arg" != "Bearer fixture" ] || exit 1
done
IFS= read -r auth && [ "$auth" = "Authorization: Bearer fixture" ] || exit 1
IFS= read -r beta && [ "$beta" = "anthropic-beta: oauth-2025-04-20" ] || exit 1
IFS= read -r accept && [ "$accept" = "Accept: application/json" ] || exit 1
${stubReply("unread error body", "429", '{"retry-after":["90"]\n}')}`,
    { mode: 0o700 },
  );
  const got = probeClaude(
    {},
    NOW,
    { cacheDir: "", fresh: true, cacheTtl: 0 },
    {
      env: { ...env, PATH: `:${bin}:` },
    },
  );
  assert.equal(JSON.stringify(got), oracle(env, "claude", [{}, 429, null, "90"]));
});

void test("Claude matches Python's Retry-After fallback and one-day cap", async (t) => {
  const env = sandbox(t);
  const { probeClaude } = await import("./probe-sampler-claude.ts");
  credentials(env.CLAUDE_CONFIG_DIR, { accessToken: "fixture" });
  const ctx = { cacheDir: "", cacheTtl: 300, fresh: true };
  for (const retryAfter of ["1.5", "99999999999999999999", "Fri, 25 Dec 2026 03:00:00 -0000"]) {
    const got = probeClaude({}, NOW, ctx, { env, request: () => ({ status: 429, retryAfter }) });
    assert.equal(JSON.stringify(got), oracle(env, "claude", [{}, 429, null, retryAfter]));
  }
});

void test("Claude formats spend amounts like Python at positive and negative decimal ties", async (t) => {
  const env = sandbox(t);
  const { probeClaude } = await import("./probe-sampler-claude.ts");
  credentials(env.CLAUDE_CONFIG_DIR, { accessToken: "fixture" });
  for (const [used, limit, decimals] of [
    [12.5, -37.5, 2],
    [2.5, -7.5, 1],
    [2.5, -3.5, 0],
  ]) {
    const body = {
      extra_usage: {
        is_enabled: true,
        utilization: 20,
        used_credits: used,
        monthly_limit: limit,
        decimal_places: decimals,
      },
    };
    assert.equal(
      JSON.stringify(
        probeClaude(
          {},
          NOW,
          { cacheDir: "", fresh: true, cacheTtl: 0 },
          {
            env,
            request: () => ({ status: 200, body }),
          },
        ),
      ),
      oracle(env, "claude", [{}, 200, body, null]),
    );
  }
});

void test("the quota sink defers before writing in unsupported archive layouts", async (t) => {
  const env = sandbox(t);
  const { appendQuotaSamples } = await import("./probe-sample-sink.ts");
  const { deferralReason } = await import("../shared/result.ts");
  const path = join(env.HOME, "ledger.jsonl");
  for (const suffix of [".rollup", ".archive-custom"]) {
    writeFileSync(path + suffix, "fixture\n");
    const before = readdirSync(env.HOME);
    assert.throws(
      () =>
        appendQuotaSamples(
          path,
          [{ provider: "demo", window: "5h", used_percent: 25, resets_at: FUTURE }],
          ISO,
          15,
          env,
        ),
      (err) => deferralReason(err) !== undefined,
    );
    assert.deepEqual(readdirSync(env.HOME), before);
    rmSync(path + suffix);
  }
});

void test("the quota sink preserves the deferral raised under the writer lock", async (t) => {
  const env = sandbox(t);
  const { appendQuotaSamples } = await import("./probe-sample-sink.ts");
  const { deferralReason } = await import("../shared/result.ts");
  const path = join(env.HOME, "ledger.jsonl");
  const reading = { provider: "demo", window: "5h", used_percent: 25, resets_at: FUTURE };
  const before =
    JSON.stringify({
      event: "quota-sample",
      ts: ISO,
      ...reading,
      resets_at: "9999-12-31T23:30:00-01:00",
    }) + "\n";
  writeFileSync(path, before);
  assert.throws(
    () => appendQuotaSamples(path, [reading], ISO, 15, env),
    (err) => deferralReason(err) === "quota history reset outside UTC range",
  );
  assert.equal(readFileSync(path, "utf8"), before);
});

void test("the quota sink accepts Z and rejects clocks without a supported UTC suffix", async (t) => {
  const env = sandbox(t);
  const { appendQuotaSamples } = await import("./probe-sample-sink.ts");
  const { deferralReason } = await import("../shared/result.ts");
  const path = join(env.HOME, "ledger.jsonl");
  const reading = { provider: "demo", window: "5h", used_percent: 25, resets_at: FUTURE };
  for (const iso of ["2026-12-25T00:15:00+2500", "2026-12-25T00:15:00"]) {
    assert.throws(
      () => appendQuotaSamples(path, [reading], iso, 15, env),
      (err) => deferralReason(err) !== undefined,
    );
    assert.deepEqual(readdirSync(env.HOME), []);
  }
  appendQuotaSamples(path, [reading], "2026-12-25T00:15:00Z", 15, env);
  const row = JSON.parse(readFileSync(path, "utf8")) as { ts: string };
  assert.equal(row.ts, "2026-12-25T00:15:00+00:00");
});

// Before send: refuse invalid inputs with no write. After send: settle once, never replay,
// follow a redirect, expose credentials or publish an unreadable response.
void test("Claude settles curl framing, redirects and missing headers once", async (t) => {
  const env = sandbox(t);
  const { probeClaude } = await import("./probe-sampler-claude.ts");
  credentials(env.CLAUDE_CONFIG_DIR, { accessToken: "fixture" });
  const count = join(env.HOME, "calls");
  const cacheDir = join(env.HOME, "cache");
  for (const [code, headers, status, retry] of [
    ["302", "{}", 302, ""],
    ["401", "{}", 401, ""],
    ["500", "{}", 500, ""],
    ["000", "{}", 0, ""],
    ["200", "{}", 0, ""],
    ["429", "", 429, ""],
    ["429", "[]", 429, ""],
    ["429", '{"server":["test"],\n"retry-after":["120"]\n}', 429, "120"],
    ["429", '{"retry-after":[42]}', 429, ""],
    ["429", '{"retry-after":"9"}', 429, ""],
    ["429", '{"retry-after":["90","12"]}', 429, "90"],
  ] as const) {
    rmSync(cacheDir, { recursive: true, force: true });
    writeFileSync(count, "");
    writeFileSync(
      join(env.HOME, "curl"),
      `#!/bin/sh
echo x >> "$HOME/calls"
while IFS= read -r line; do :; done
case "$*" in *fixture*|*-L*|*--location*) exit 1;; esac
echo fixture >&2
${stubReply("", code, headers)}`,
      { mode: 0o700 },
    );
    const got = probeClaude(
      {},
      NOW,
      { cacheDir, fresh: true, cacheTtl: 0 },
      { env: { ...env, PATH: env.HOME } },
    );
    assert.equal(JSON.stringify(got), oracle(env, "claude", [{ calls: 1 }, status, null, retry]));
    assert.equal(readFileSync(count, "utf8"), "x\n");
    assert.equal(existsSync(cacheDir), status === 429);
  }
});

void test("Claude rejects invalid inputs before sending", async (t) => {
  const env = sandbox(t);
  const { probeClaude } = await import("./probe-sampler-claude.ts");
  const { deferralReason } = await import("../shared/result.ts");
  const ctx = { cacheDir: join(env.HOME, "cache"), fresh: true, cacheTtl: 0 };
  let calls = 0;
  const request = () => {
    calls++;
    return { status: 429 };
  };
  for (const token of ["fake\rX", "fake\nX", "fake\0", "fake"]) {
    credentials(env.CLAUDE_CONFIG_DIR, { accessToken: token });
    assert.throws(
      () =>
        probeClaude({}, token === "fake" ? { ...NOW, ms: 253402300800000 } : NOW, ctx, {
          env,
          request,
        }),
      (err) => deferralReason(err) !== undefined,
    );
  }
  for (const mode of [0o600, 0o700]) {
    const file = join(env.HOME, "curl");
    rmSync(file, { force: true });
    writeFileSync(file, "#!/no/such/interpreter\n", { mode });
    assert.throws(
      () => probeClaude({}, NOW, ctx, { env: { ...env, PATH: env.HOME } }),
      (err) => deferralReason(err) === "Claude usage transport needs Python",
    );
  }
  assert.equal(calls, 0);
  assert.equal(existsSync(ctx.cacheDir), false);
});

void test("Claude settles one injected response and matches Python cache publication", async (t) => {
  const env = sandbox(t);
  const { probeClaude } = await import("./probe-sampler-claude.ts");
  credentials(env.CLAUDE_CONFIG_DIR, { accessToken: "fixture" });
  const body = { five_hour: { utilization: 43.25, resets_at: FUTURE } };
  const cacheDir = join(env.HOME, "native");
  const py = join(env.HOME, "oracle");
  const ctx = { cacheDir, fresh: true, cacheTtl: 300 };
  for (const [status, retryAfter, event] of [
    [200, "", ""],
    [302, "", ""],
    [404, "", ""],
    [503, "", ""],
    [0, "", ""],
    [429, "", ""],
    [429, "-1", ""],
    [429, "１２", ""],
    [429, "9".repeat(4301), ""],
    [429, "60", ""],
    [429, "Fri, 25 Dec 2026 00:17:00 +0200", ""],
    [200, "", "remove"],
    [200, "", "replace"],
    [429, "60", "change"],
    [200, "", "interrupt"],
  ] as const) {
    const file = (dir: string) => join(dir, readdirSync(dir)[0] ?? "");
    const expected = oracle(env, "claude", [
      { _cache_dir: py, _fresh: true, calls: 1, event },
      status,
      body,
      retryAfter,
    ]);
    let calls = 0;
    const got = probeClaude({}, NOW, ctx, {
      env,
      request: () => {
        calls++;
        if (event) {
          const path = file(cacheDir);
          if (event !== "change") rmSync(path);
          if (event === "interrupt") mkdirSync(path);
          if (event === "change" || event === "replace") writeFileSync(path, "{}");
        }
        if (!status) throw new Error("timeout fixture");
        return { status, body, retryAfter };
      },
    });
    assert.equal(calls, 1);
    assert.equal(JSON.stringify(got), expected);
    assert.equal(JSON.stringify(got).includes("fixture"), false);
    if (event === "interrupt") {
      assert.equal(statSync(file(cacheDir)).isDirectory(), true);
      assert.equal(
        readdirSync(py).some(
          (name) => name.startsWith("claude-") && statSync(join(py, name)).isDirectory(),
        ),
        true,
      );
    } else {
      const bytes = readFileSync(file(cacheDir), "utf8");
      assert.equal(bytes, readFileSync(file(py), "utf8"));
      assert.equal(bytes.includes("fixture"), false);
    }
    if (status === 429)
      for (const dir of [cacheDir, py]) {
        const path = file(dir);
        writeFileSync(
          path,
          readFileSync(path, "utf8").replace(
            pythonRegex('"backoff_until": [0-9.]+'),
            '"backoff_until": 0',
          ),
        );
      }
  }
});

void test("Claude checks cache freshness, schema and UTC bounds before requesting", async (t) => {
  const env = sandbox(t);
  const { probeClaude } = await import("./probe-sampler-claude.ts");
  const { deferralReason } = await import("../shared/result.ts");
  credentials(env.CLAUDE_CONFIG_DIR, { accessToken: "fixture" });
  const cacheDir = join(env.HOME, "cache");
  const ctx = { cacheDir, fresh: false, cacheTtl: 300 };
  const body = { five_hour: { utilization: 20 } };
  let calls = 0;
  const request = () => {
    calls++;
    return { status: 200, body };
  };
  const expected = oracle(env, "claude", [{ _cache_dir: cacheDir, calls: 1 }, 200, body, ""]);
  const path = join(cacheDir, readdirSync(cacheDir)[0] ?? "");
  const raw = readFileSync(path, "utf8");
  const data = JSON.parse(raw) as { fetched_at: number };
  for (const [before, count] of [
    [raw, 0],
    ["{", 1],
    [JSON.stringify({ ...data, fetched_at: data.fetched_at + 1 }), 1],
    [JSON.stringify({ ...data, fetched_at: data.fetched_at - 300 }), 1],
  ] as const) {
    writeFileSync(path, before);
    assert.equal(
      oracle(env, "claude", [{ _cache_dir: cacheDir, calls: count }, 200, body, ""]),
      expected,
    );
    writeFileSync(path, before);
    calls = 0;
    assert.equal(JSON.stringify(probeClaude({}, NOW, ctx, { env, request })), expected);
    assert.equal(calls, count);
    assert.equal(readFileSync(path, "utf8"), raw);
  }
  for (const entry of [{ unknown: 1 }, { ...data, fetched_at: 1e20 }, { backoff_until: 1e20 }]) {
    const before = JSON.stringify(entry);
    writeFileSync(path, before);
    calls = 0;
    assert.throws(
      () => probeClaude({}, NOW, ctx, { env, request }),
      (err) => deferralReason(err) !== undefined,
    );
    assert.equal(calls, 0);
    assert.equal(readFileSync(path, "utf8"), before);
  }
});

void test("history compares exact week instants before formatting the ledger second", async (t) => {
  const { appendQuotaSamples } = await import("./probe-sample-sink.ts");
  const env = sandbox(t);
  const sample = { provider: "demo", window: "5h", used_percent: 25, resets_at: FUTURE };
  for (const [fraction, count] of [
    ["000001", 1],
    ["000002", 2],
  ] as const) {
    const path = join(env.HOME, fraction + ".jsonl");
    const old = {
      ...sample,
      event: "quota-sample",
      ts: "2026-W52-5T00:14:59.999999Z",
      resets_at: "20261225T010100." + fraction + "Z",
    };
    writeFileSync(path, JSON.stringify(old) + "\n");
    appendQuotaSamples(
      path,
      [{ ...sample, resets_at: "20261225T010000.000001Z" }],
      "20261225T001500.000001+0000",
      15,
      env,
    );
    const lines = readFileSync(path, "utf8").trim().split("\n");
    assert.equal(lines.length, count);
    if (count === 2)
      assert.equal((JSON.parse(lines[1] ?? "") as { ts: string }).ts, "2026-12-25T00:15:00+00:00");
  }
});
