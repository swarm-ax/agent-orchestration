import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import {
  account,
  assertHistory,
  claudeFixture,
  epoch,
  NOW,
  readCache,
  RESET,
  usage,
} from "./probe-claude-live-fixture.process.test.ts";
import { runProbeCommand } from "./probe.ts";
import { nodeAssetsFileOps } from "./transaction.ts";

const DUP_YAML =
  "version: 1\nproviders:\n  - id: claude\n  - id: work\n    probe: {kind: claude}\n";

function tempDir(t: TestContext, prefix: string): string {
  const dir = fs.mkdtempSync(join(tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function realCacheFile(cacheDir: string, dir: string): string {
  const key = createHash("sha256").update(fs.realpathSync(dir)).digest("hex").slice(0, 16);
  return join(cacheDir, `claude-${key}.json`);
}

function agyFixture(t: TestContext, yaml: string) {
  const root = tempDir(t, "probe-aliases-agy-");
  const cwd = join(root, "cwd");
  const bin = join(root, "bin");
  fs.mkdirSync(cwd);
  fs.mkdirSync(bin);
  const log = join(root, "agy-calls.jsonl");
  const assets = join(root, "assets.yaml");
  const ledger = join(root, "ledger.jsonl");
  fs.writeFileSync(assets, yaml);
  fs.writeFileSync(
    join(bin, "agy"),
    `#!${process.execPath}
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({
  home: process.env.HOME,
  assets: fs.readFileSync(${JSON.stringify(assets)}, "utf8"),
}) + "\\n");
process.stdout.write(JSON.stringify({
  groups: [
    { name: "Fast", models: ["m-fast"], buckets: [{ remaining_fraction: 0.9, reset_time: ${JSON.stringify(RESET)}, window: "5h" }] },
    { name: "Deep", models: ["m-deep"], buckets: [{ remaining_fraction: 0.5, reset_time: ${JSON.stringify(RESET)}, window: "5h" }] },
  ],
}));
`,
    { mode: 0o755 },
  );
  const env = {
    HOME: root,
    TMPDIR: root,
    PATH: bin,
    AO_HOST_ID: "probe-test",
    AO_LEDGER_CACHE: "0",
    TZ: "UTC",
  };
  const argv = ["--assets", assets, "--ledger", ledger, "--now", NOW];
  const calls = () =>
    fs.existsSync(log)
      ? fs
          .readFileSync(log, "utf8")
          .trimEnd()
          .split("\n")
          .map((line) => JSON.parse(line) as { home: string; assets: string })
      : [];
  return { root, cwd, assets, ledger, env, argv, calls };
}

// Row 1 (live): single HTTP call reused across aliases, preserving per-target manual_reset.
void test("duplicate live Claude aliases reuse one HTTP call and keep per-target policy", (t) => {
  const f = claudeFixture(
    t,
    "version: 1\nproviders:\n  - id: claude\n  - id: work\n    manual_reset: true\n    probe: {kind: claude}\n",
  );
  account(f.accountDir);
  f.reply({ percent: 98 });
  const out = f.probe([...f.argv, "--available=claude:m,work:m"]);
  assert.equal(out.exitCode, 4, out.stdout + out.stderr);
  assert.equal(out.stderr, "");
  assert.ok(out.stdout.includes("claude: exhausted (98% of 5h"), out.stdout);
  assert.ok(out.stdout.includes("work: low (98% of 5h"), out.stdout);
  assert.ok(out.stdout.includes("probed 2 provider(s) (1 low, 1 exhausted)"), out.stdout);
  assert.equal(f.attempts().length, 1);
  assertHistory(f, [
    ["claude", 98],
    ["work", 98],
  ]);
  const saved = fs.readFileSync(f.assets, "utf8");
  const claudeBlock = saved.slice(saved.indexOf("id: claude"), saved.indexOf("id: work"));
  const workBlock = saved.slice(saved.indexOf("id: work"));
  assert.ok(claudeBlock.includes("status: exhausted"), saved);
  assert.ok(workBlock.includes("status: low"), saved);
});

// Rows 1 & 2 (injected doubles): two ordered evaluations; call 2 sees call 1 persisted.
for (const capabilities of [false, true]) {
  void test(`duplicate injected double runs two ordered calls (capabilities=${capabilities})`, (t) => {
    const root = tempDir(t, "probe-aliases-dup-");
    const assets = join(root, "assets.yaml");
    const ledger = join(root, "ledger.jsonl");
    fs.writeFileSync(assets, DUP_YAML);
    fs.mkdirSync(join(root, ".claude"));
    const snapshots: string[] = [];
    const sample = () => {
      snapshots.push(fs.readFileSync(assets, "utf8"));
      return {
        ok: true as const,
        result: { used_percent: 42, window: "5h", resets_at: "2026-12-25T16:00:00+00:00" },
      };
    };
    const res = runProbeCommand(
      [
        "--assets",
        assets,
        "--ledger",
        ledger,
        "--now",
        NOW,
        "--available",
        "claude:m,work:m",
        ...(capabilities ? ["--capabilities"] : []),
      ],
      {
        cwd: root,
        env: {
          HOME: root,
          TMPDIR: root,
          PATH: "/usr/bin:/bin",
          AO_HOST_ID: "probe-test",
          AO_LEDGER_CACHE: "0",
          TZ: "UTC",
        },
        samplers: { claude: sample, codex: sample, antigravity: sample },
      },
    );
    assert.equal(res.status, "handled");
    assert.equal(res.exitCode, 0, res.stdout + res.stderr);
    assert.equal(res.stderr, "");
    assert.equal(res.stdout, "action: probed 2 provider(s) (2 ok); run select to apply them\n");
    assert.equal(snapshots.length, 2);
    const [first = "", second = ""] = snapshots;
    assert.ok(!first.includes("used_percent: 42"), first);
    const claudePart = second.slice(second.indexOf("id: claude"), second.indexOf("id: work"));
    const workPart = second.slice(second.indexOf("id: work"));
    assert.ok(claudePart.includes("status: ok") && claudePart.includes("used_percent: 42"), second);
    assert.ok(!workPart.includes("used_percent: 42"), second);
    const rows = fs
      .readFileSync(ledger, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { provider: string });
    assert.deepEqual(
      rows.map((r) => r.provider),
      ["claude", "work"],
    );
  });
}

// Row 3: active usage-cache -> 0 HTTP calls, both updated.
void test("duplicate live Claude aliases with active cache make zero HTTP calls", (t) => {
  const f = claudeFixture(
    t,
    "version: 1\nproviders:\n  - id: claude\n  - id: work\n    manual_reset: true\n    probe: {kind: claude}\n",
  );
  account(f.accountDir);
  f.seedCache();
  const out = f.probe([...f.argv, "--available=claude:m,work:m"]);
  assert.equal(out.exitCode, 0, out.stdout + out.stderr);
  assert.equal(f.attempts().length, 0);
  assert.ok(out.stdout.includes("probed 2 provider(s) (2 ok)"), out.stdout);
  assertHistory(f, [
    ["claude", 42],
    ["work", 42],
  ]);
});

// Row 4: symlink alias -> single canonical realpath cache file and 1 HTTP call (0 when cached).
void test("symlinked Claude alias shares canonical realpath cache and makes one HTTP call", (t) => {
  const f = claudeFixture(
    t,
    "version: 1\nproviders:\n  - id: primary\n    probe: {kind: claude, config_dir: ~/.claude}\n" +
      "  - id: alias\n    probe: {kind: claude, config_dir: ~/.claude-link}\n",
  );
  account(f.accountDir);
  const link = join(f.home, ".claude-link");
  fs.symlinkSync(f.accountDir, link);
  f.reply({ percent: 70 });

  const cold = f.probe([...f.argv, "--available=primary:m,alias:m"]);
  assert.equal(cold.exitCode, 0, cold.stdout + cold.stderr);
  assert.equal(f.attempts().length, 1);
  assert.ok(cold.stdout.includes("probed 2 provider(s) (2 ok)"), cold.stdout);
  const entries = fs.readdirSync(f.cacheDir);
  assert.equal(entries.length, 1);
  assert.deepEqual(readCache(realCacheFile(f.cacheDir, f.accountDir)).result, usage(70));
  assertHistory(f, [
    ["primary", 70],
    ["alias", 70],
  ]);

  // Second run with active cache makes zero HTTP calls via either spelling.
  const warm = f.probe([...f.argv, "--available=primary:m,alias:m"]);
  assert.equal(warm.exitCode, 0, warm.stdout + warm.stderr);
  assert.equal(f.attempts().length, 1);
  assert.ok(warm.stdout.includes("probed 2 provider(s) (2 ok)"), warm.stdout);
});

// Row 5: 429 cooldown from target 1 prevents a second HTTP call with and without --fresh.
for (const fresh of [false, true]) {
  void test(`duplicate 429 cooldown stops target 2 (fresh=${fresh})`, (t) => {
    const f = claudeFixture(t, DUP_YAML);
    account(f.accountDir);
    f.reply({ status: 429, retryAfter: "120" });
    const out = f.probe([...f.argv, "--available=claude:m,work:m", ...(fresh ? ["--fresh"] : [])]);
    assert.equal(out.exitCode, 0, out.stdout + out.stderr);
    assert.equal(out.stderr, "");
    assert.ok(out.stdout.includes("claude: unverified (HTTP 429, backing off until 12:02Z)"));
    assert.ok(out.stdout.includes("work: unverified (HTTP 429, backing off until 12:02Z)"));
    assert.equal(f.attempts().length, 1);
    assert.equal(
      readCache(realCacheFile(f.cacheDir, f.accountDir)).backoff_until,
      epoch(NOW) + 120,
    );
  });
}

// Row 6: --fresh bypasses stale cache and performs ordered per-target fresh fetches (2 calls).
void test("duplicate with --fresh bypasses active cache and performs ordered fresh fetches", (t) => {
  const f = claudeFixture(t, DUP_YAML);
  account(f.accountDir);
  f.seedCache();
  f.reply({ percent: 65 });
  const out = f.probe([...f.argv, "--available=claude:m,work:m", "--fresh"]);
  assert.equal(out.exitCode, 0, out.stdout + out.stderr);
  assert.equal(f.attempts().length, 2);
  assert.ok(out.stdout.includes("probed 2 provider(s) (2 ok)"), out.stdout);
  assert.deepEqual(readCache(realCacheFile(f.cacheDir, f.accountDir)).result, usage(65));
  assertHistory(f, [
    ["claude", 65],
    ["work", 65],
  ]);
});

// Row 7: distinct config_dir and distinct Antigravity group filters run independently; matching groups reuse.
void test("distinct Antigravity group filters run independently while equivalent groups reuse", (t) => {
  const distinct = agyFixture(
    t,
    "version: 1\nproviders:\n  - id: fast\n    probe: {kind: antigravity, group: fast}\n" +
      "  - id: deep\n    probe: {kind: antigravity, group: deep}\n",
  );
  const out1 = runProbeCommand([...distinct.argv, "--available=fast:m-fast,deep:m-deep"], {
    cwd: distinct.cwd,
    env: distinct.env,
  });
  assert.equal(out1.status, "handled");
  assert.equal(out1.exitCode, 0, out1.stdout + out1.stderr);
  const seen = distinct.calls();
  assert.equal(seen.length, 2);
  const [firstCall, secondCall] = seen;
  assert.ok(!(firstCall?.assets ?? "").includes("name: Fast"), firstCall?.assets);
  assert.ok((secondCall?.assets ?? "").includes("name: Fast"), secondCall?.assets);
  const saved = fs.readFileSync(distinct.assets, "utf8");
  const fastPart = saved.slice(saved.indexOf("id: fast"), saved.indexOf("id: deep"));
  const deepPart = saved.slice(saved.indexOf("id: deep"));
  assert.ok(fastPart.includes("name: Fast"), saved);
  assert.ok(deepPart.includes("name: Deep"), saved);

  const same = agyFixture(
    t,
    "version: 1\nproviders:\n  - id: d1\n    probe: {kind: antigravity, group: Deep}\n" +
      "  - id: d2\n    probe: {kind: antigravity, group: deep}\n",
  );
  const out2 = runProbeCommand([...same.argv, "--available=d1:m-deep,d2:m-deep"], {
    cwd: same.cwd,
    env: same.env,
  });
  assert.equal(out2.status, "handled");
  assert.equal(out2.exitCode, 0, out2.stdout + out2.stderr);
  assert.equal(same.calls().length, 1);
});

// Row 8: ambiguous / unresolvable alias defers pre-effect with zero mutations.
void test("ambiguous alias with credential mismatch defers pre-effect naming conflicting IDs", (t) => {
  const root = tempDir(t, "probe-aliases-ambig-");
  const assets = join(root, "assets.yaml");
  const ledger = join(root, "ledger.jsonl");
  const dir = join(root, ".claude");
  account(dir);
  const yaml = "version: 1\nproviders:\n  - id: claude\n  - id: work\n    probe: {kind: claude}\n";
  fs.writeFileSync(assets, yaml);
  let reads = 0;
  const realOps = nodeAssetsFileOps();
  const res = runProbeCommand(
    ["--assets", assets, "--ledger", ledger, "--now", NOW, "--available=claude:m,work:m"],
    {
      cwd: root,
      env: { HOME: root, TMPDIR: root, PATH: "/usr/bin:/bin", AO_HOST_ID: "probe-test", TZ: "UTC" },
      ops: {
        lstat(path) {
          if (path === dir) {
            reads++;
            if (reads === 2) {
              fs.writeFileSync(join(dir, ".credentials.json"), '{"accessToken":"swapped"}');
            }
          }
          return realOps.lstat(path);
        },
      },
    },
  );
  assert.equal(res.status, "defer");
  assert.ok(res.reason.includes("overlapping probe accounts (claude, work)"), res.reason);
  assert.ok(res.reason.includes("--provider claude"), res.reason);
  assert.equal(fs.readFileSync(assets, "utf8"), yaml);
  assert.equal(fs.existsSync(ledger), false);
  assert.equal(fs.existsSync(assets + ".lock.sqlite"), false);
  assert.equal(fs.existsSync(join(root, "usage-cache")), false);
});

void test("unresolvable alias inputs (symlink loop, non-string config_dir/group, unsafe cache) defer pre-effect with IDs and fix command", (t) => {
  const root = tempDir(t, "probe-aliases-bad-");
  const loopA = join(root, "loop-a");
  const loopB = join(root, "loop-b");
  fs.symlinkSync(loopB, loopA);
  fs.symlinkSync(loopA, loopB);
  const cases = [
    [
      "loop",
      "bad",
      `  - id: healthy\n    probe: {kind: codex}\n  - id: bad\n    probe: {kind: claude, config_dir: ${loopA}}\n`,
      "--available=healthy:m,bad:m",
      "unknown probe identity",
      false,
    ],
    [
      "bad-dir",
      "bad",
      "  - id: healthy\n    probe: {kind: codex}\n  - id: bad\n    probe: {kind: claude, config_dir: [x]}\n",
      "--available=healthy:m,bad:m",
      "unknown probe account",
      false,
    ],
    [
      "bad-group",
      "bad",
      "  - id: healthy\n    probe: {kind: codex}\n  - id: bad\n    probe: {kind: antigravity, group: [x]}\n",
      "--available=healthy:m,bad:m",
      "unknown probe identity",
      false,
    ],
    [
      "cache-symlink",
      "bad",
      "  - id: healthy\n    probe: {kind: codex}\n  - id: bad\n    probe: {kind: claude}\n",
      "--available=healthy:m,bad:m",
      "Claude usage cache directory needs Python",
      true,
    ],
  ] as const;
  for (const [name, badId, row, avail, expected, symlinkCache] of cases) {
    const dir = join(root, name);
    fs.mkdirSync(dir);
    if (symlinkCache) {
      account(join(dir, ".claude"));
      const target = join(root, `cache-target-${name}`);
      fs.mkdirSync(target);
      fs.symlinkSync(target, join(dir, "usage-cache"));
    }
    const assets = join(dir, "assets.yaml");
    const ledger = join(dir, "ledger.jsonl");
    const yaml = `version: 1\nproviders:\n${row}`;
    fs.writeFileSync(assets, yaml);
    const res = runProbeCommand(["--assets", assets, "--ledger", ledger, "--now", NOW, avail], {
      cwd: dir,
      env: { HOME: dir, TMPDIR: dir, PATH: "/usr/bin:/bin", AO_HOST_ID: "probe-test", TZ: "UTC" },
    });
    assert.equal(res.status, "defer", name);
    assert.ok(res.reason.includes(expected), `${name}: ${res.reason}`);
    assert.ok(res.reason.includes(badId), `${name}: missing bad id: ${res.reason}`);
    assert.ok(
      res.reason.includes("--provider healthy"),
      `${name}: missing isolation cmd: ${res.reason}`,
    );
    assert.ok(res.reason.includes(assets), `${name}: missing assets path: ${res.reason}`);
    assert.equal(fs.readFileSync(assets, "utf8"), yaml, name);
    assert.equal(fs.existsSync(ledger), false, name);
    assert.equal(fs.existsSync(assets + ".lock.sqlite"), false, name);
    if (!symlinkCache) assert.equal(fs.existsSync(join(dir, "usage-cache")), false, name);
  }
});

// Row 7 (Claude): distinct config_dir accounts make two independent HTTP calls with separate cache entries.
void test("distinct Claude config_dir accounts run independently with separate cache entries", (t) => {
  const f = claudeFixture(
    t,
    "version: 1\nproviders:\n  - id: a\n    probe: {kind: claude, config_dir: ~/.claude-a}\n" +
      "  - id: b\n    probe: {kind: claude, config_dir: ~/.claude-b}\n",
  );
  const dirA = join(f.home, ".claude-a");
  const dirB = join(f.home, ".claude-b");
  account(dirA);
  account(dirB);
  f.reply({ percent: 55 });
  const out = f.probe([...f.argv, "--available=a:m,b:m"]);
  assert.equal(out.exitCode, 0, out.stdout + out.stderr);
  assert.equal(f.attempts().length, 2);
  assert.equal(fs.existsSync(realCacheFile(f.cacheDir, dirA)), true);
  assert.equal(fs.existsSync(realCacheFile(f.cacheDir, dirB)), true);
  assertHistory(f, [
    ["a", 55],
    ["b", 55],
  ]);
});

// Row 9: changed / changed-cap regression (concurrent delete during call 1 never resurrects).
for (const capabilities of [false, true]) {
  void test(`changed regression preserves concurrent delete (capabilities=${capabilities})`, (t) => {
    const root = tempDir(t, "probe-aliases-changed-");
    const assets = join(root, "assets.yaml");
    const ledger = join(root, "ledger.jsonl");
    fs.writeFileSync(assets, DUP_YAML);
    fs.mkdirSync(join(root, ".claude"));
    let calls = 0;
    const sample = () => {
      calls++;
      fs.writeFileSync(assets, "version: 1\nproviders: []\n");
      return { ok: true as const, result: { used_percent: 42, window: "5h" } };
    };
    const res = runProbeCommand(
      [
        "--assets",
        assets,
        "--ledger",
        ledger,
        "--now",
        NOW,
        "--available",
        "claude:m,work:m",
        ...(capabilities ? ["--capabilities"] : []),
      ],
      {
        cwd: root,
        env: {
          HOME: root,
          TMPDIR: root,
          PATH: "/usr/bin:/bin",
          AO_HOST_ID: "probe-test",
          TZ: "UTC",
        },
        samplers: { claude: sample },
      },
    );
    assert.equal(res.status, "handled");
    assert.equal(res.exitCode, 1);
    assert.ok(res.stdout.startsWith("action: assets changed during write; rerun "), res.stdout);
    assert.equal(calls, 1);
    assert.equal(fs.readFileSync(assets, "utf8"), "version: 1\nproviders: []\n");
  });
}

// Row 10: split-cap regression refuses before any effects with migration guidance.
void test("split-cap regression refuses split ledger layout before effects", (t) => {
  const root = tempDir(t, "probe-aliases-split-");
  const assets = join(root, "assets.yaml");
  const ledger = join(root, "ledger.jsonl");
  const yaml =
    "version: 1\npreferences:\n  ledger:\n    layout: split\nproviders:\n  - id: claude\n  - id: work\n    probe: {kind: claude}\n";
  fs.writeFileSync(assets, yaml);
  fs.mkdirSync(join(root, ".claude"));
  fs.writeFileSync(ledger, "");
  let calls = 0;
  const sample = () => {
    calls++;
    return { ok: true as const, result: { used_percent: 42, window: "5h" } };
  };
  const res = runProbeCommand(
    [
      "--assets",
      assets,
      "--ledger",
      ledger,
      "--now",
      NOW,
      "--available",
      "claude:m,work:m",
      "--capabilities",
    ],
    {
      cwd: root,
      env: { HOME: root, TMPDIR: root, PATH: "/usr/bin:/bin", AO_HOST_ID: "probe-test", TZ: "UTC" },
      samplers: { claude: sample },
    },
  );
  assert.equal(res.status, "handled");
  assert.equal(res.exitCode, 1);
  assert.ok(
    res.stdout.includes("error: split or ordered quota history is unsupported"),
    res.stdout,
  );
  assert.ok(res.stdout.includes("preferences.ledger.layout"), res.stdout);
  assert.equal(calls, 0);
  assert.equal(fs.readFileSync(assets, "utf8"), yaml);
});
