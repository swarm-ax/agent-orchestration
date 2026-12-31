import assert from "node:assert/strict";
import * as fs from "node:fs";
import { basename, join } from "node:path";
import { test } from "node:test";

import {
  account,
  assertHistory,
  at,
  CLAUDE,
  claudeFixture,
  epoch,
  NOW,
  RESET,
  usage,
} from "./probe-claude-live.fixture.ts";
import { oracle } from "./probe-sampler-claude-fixture.process.test.ts";

// Public live route | Answer | Allowed effects
// Selected account absent | unverified | assets lock only
// Cache hit | cached reading | assets and history, zero requests, cache unchanged
// Cold, TTL/reset boundary, or fresh | new reading | one request, cache, assets and history
// Stale on HTTP failure | unverified with last known reading | one request, assets lock only
// Rate limit | unverified with backoff | one request and persisted backoff, zero requests while active
// Unsaved/init | observe without assets or initialize | same cache rules, assets/history only on init
// Deferred routes and the forbidden effects are exercised in probe-claude-live-admission.process.test.ts.

const TARGET = ["--provider", "claude"];
const TTL = "preferences:\n  usage_cache_ttl_seconds: 60\n";
const verified = (provider: string, percent: number) => {
  const status = percent >= 85 ? "low" : "ok";
  return `${provider}: ${status} (${percent}% of 5h, resets ${RESET})\naction: probed 1 provider(s) (1 ${status}); run select to apply them\n`;
};

for (const row of [
  { name: "cold cache", age: undefined },
  { name: "cache just inside the configured TTL", age: 59, hit: true },
  { name: "cache exactly at the configured TTL", age: 60 },
  { name: "cache at a window's reset", age: 1, reset: NOW },
  { name: "fresh and a usable cache", age: 1, fresh: true },
  { name: "a fresh cache during backoff", age: 1, backoff: 120, hit: true },
  { name: "HTTP 503 and a stale reading", age: 60, status: 503 },
] as const) {
  void test(`public Claude probe with ${row.name}`, (t) => {
    const f = claudeFixture(t, CLAUDE + TTL);
    account(f.accountDir);
    const cache = f.cacheFile();
    if (row.age !== undefined)
      f.seedCache(
        at(-row.age),
        "reset" in row ? row.reset : RESET,
        "backoff" in row ? epoch(at(row.backoff)) : 0,
      );
    const before = fs.existsSync(cache) ? fs.readFileSync(cache, "utf8") : undefined;
    const oldAssets = fs.readFileSync(f.assets);
    const hit = "hit" in row;
    const status = "status" in row ? row.status : 200;
    f.reply({ status });

    const out = f.probe([...f.argv, ...TARGET, ...("fresh" in row ? ["--fresh"] : [])]);
    assert.equal(out.exitCode, status === 503 || hit ? 0 : 3, out.stderr + out.stdout);
    assert.equal(out.stderr, "");
    assert.deepEqual(
      f.attempts(),
      hit
        ? []
        : [
            {
              kind: "claude",
              cwd: f.cwd,
              home: f.home,
              valid: true,
              assetsLock: false,
              ledgerLock: false,
            },
          ],
    );
    assert.deepEqual(fs.readdirSync(f.cacheDir), [basename(f.cacheFile())]);
    const cached = fs.readFileSync(cache, "utf8");
    if (status === 503) {
      assert.equal(
        out.stdout,
        "claude: unverified (HTTP 503); last known 42% of 5h at 11:59Z\naction: probed 1 provider(s) (1 unverified); run select to apply them\n",
      );
      assert.equal(cached, before);
      assert.deepEqual(fs.readFileSync(f.assets), oldAssets);
      assert.equal(fs.existsSync(f.ledger), false);
      assert.equal(fs.existsSync(f.ledger + ".write.lock.sqlite"), false);
      return;
    }
    const percent = hit ? 42 : 90;
    if (hit) assert.equal(cached, before);
    else
      assert.deepEqual(JSON.parse(cached), {
        result: usage(90),
        fetched_at: epoch(NOW),
        backoff_until: 0,
      });
    assert.equal(fs.statSync(cache).mode & 0o777, 0o600);
    assert.equal(out.stdout, verified("claude", percent));
    assert.match(fs.readFileSync(f.assets, "utf8"), new RegExp(`used_percent: ${percent}`, "u"));
    assertHistory(f, [["claude", percent]]);
  });
}

void test("public Claude 429 persists backoff, fresh respects it, and expiry permits one request", (t) => {
  const f = claudeFixture(t);
  const py = claudeFixture(t);
  for (const box of [f, py]) {
    account(box.accountDir);
    box.seedCache(at(-1));
  }
  const expected = JSON.parse(
    oracle(
      { HOME: py.home, CLAUDE_CONFIG_DIR: py.accountDir, AO_HOST_ID: py.env.AO_HOST_ID },
      "claude",
      [{ _cache_dir: py.cacheDir, _fresh: true, calls: 1 }, 429, null, "120"],
      NOW,
    ),
  ) as { error: string };
  f.reply({ status: 429, retryAfter: "120" });
  const original = fs.readFileSync(f.assets);
  const limited = f.probe([...f.argv, ...TARGET, "--fresh"]);
  assert.deepEqual(limited, {
    exitCode: 0,
    stdout: `claude: ${expected.error}\naction: probed 1 provider(s) (1 unverified); run select to apply them\n`,
    stderr: "",
  });
  assert.equal(f.attempts().length, 1);
  assert.deepEqual(fs.readFileSync(f.cacheFile()), fs.readFileSync(py.cacheFile()));
  assert.equal(JSON.parse(fs.readFileSync(f.cacheFile(), "utf8")).backoff_until, epoch(at(120)));

  f.reply();
  for (const fresh of [[], ["--fresh"]]) {
    const early = f.probe([...f.argv, ...TARGET, "--now", at(119), ...fresh]);
    assert.deepEqual(early, limited);
    assert.equal(f.attempts().length, 1);
    assert.deepEqual(fs.readFileSync(f.cacheFile()), fs.readFileSync(py.cacheFile()));
    assert.deepEqual(fs.readFileSync(f.assets), original);
    assert.equal(fs.existsSync(f.ledger), false);
    assert.equal(fs.existsSync(f.ledger + ".write.lock.sqlite"), false);
  }

  const next = f.probe([...f.argv, ...TARGET, "--now", at(120), "--fresh"]);
  assert.deepEqual(next, { exitCode: 3, stdout: verified("claude", 90), stderr: "" });
  assert.equal(f.attempts().length, 2);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.cacheFile(), "utf8")), {
    result: usage(90, at(120)),
    fetched_at: epoch(at(120)),
    backoff_until: 0,
  });
  assertHistory(f, [["claude", 90]]);
});

for (const exists of [false, true]) {
  void test(`public probe answers an absent Claude account when its directory ${exists ? "exists" : "is missing"}`, (t) => {
    const f = claudeFixture(t);
    if (exists) fs.mkdirSync(f.accountDir);
    f.seedCache();
    const before = fs.readFileSync(f.cacheFile());
    const out = f.probe([...f.argv, ...TARGET]);
    assert.deepEqual(out, {
      exitCode: 0,
      stdout: `claude: unverified (no OAuth credentials in ${f.accountDir})\naction: probed 1 provider(s) (1 unverified); run select to apply them\n`,
      stderr: "",
    });
    assert.deepEqual(f.attempts(), []);
    assert.deepEqual(fs.readFileSync(f.cacheFile()), before);
    assert.equal(fs.readFileSync(f.assets, "utf8"), CLAUDE);
    assert.equal(fs.existsSync(f.ledger), false);
  });
}

for (const init of [false, true]) {
  void test(`Claude cache works on the ${init ? "init" : "unsaved"} public route`, (t) => {
    const f = claudeFixture(t);
    account(f.accountDir);
    fs.unlinkSync(f.assets);
    const out = f.probe([...f.argv, ...TARGET, ...(init ? ["--init"] : [])]);
    assert.equal(out.exitCode, 3, out.stderr + out.stdout);
    assert.equal(out.stderr, "");
    assert.equal(f.attempts().length, 1);
    assert.deepEqual(JSON.parse(fs.readFileSync(f.cacheFile(), "utf8")).result, usage(90));
    assert.equal(fs.existsSync(f.assets), init);
    assert.equal(fs.existsSync(f.assets + ".lock.sqlite"), init);
    assert.equal(fs.existsSync(f.ledger), init);
    if (init) assertHistory(f, [["claude", 90]]);
    else assert.match(out.stdout, /probing with defaults without saving/u);
  });
}

void test("an unavailable usage-cache destination leaves the public reading decided", (t) => {
  const f = claudeFixture(t);
  account(f.accountDir);
  fs.writeFileSync(f.cacheDir, "block cache creation");
  const out = f.probe([...f.argv, ...TARGET]);
  assert.deepEqual(out, { exitCode: 3, stdout: verified("claude", 90), stderr: "" });
  assert.equal(f.attempts().length, 1);
  assert.equal(fs.readFileSync(f.cacheDir, "utf8"), "block cache creation");
  assertHistory(f, [["claude", 90]]);
});

void test("the explicit Claude pool account is relative to the caller and wins over CLAUDE_CONFIG_DIR", (t) => {
  const yaml =
    "version: 1\nproviders:\n  - id: work\n    aliases: [work-alias]\n    probe: {kind: claude, config_dir: account}\n";
  const f = claudeFixture(t, yaml);
  const chosen = join(f.cwd, "account");
  const other = join(f.home, "env-account");
  account(chosen);
  account(other);
  f.seedCache(NOW, RESET, 0, other);
  const oldCache = fs.readFileSync(f.cacheFile(other));
  const out = f.probe([...f.argv, "--provider", "work-alias"], {
    ...f.env,
    CLAUDE_CONFIG_DIR: other,
  });
  assert.deepEqual(out, { exitCode: 3, stdout: verified("work", 90), stderr: "" });
  assert.equal(f.attempts().length, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.cacheFile(chosen), "utf8")).result, usage(90));
  assert.deepEqual(fs.readFileSync(f.cacheFile(other)), oldCache);
  assertHistory(f, [["work", 90]]);
});
