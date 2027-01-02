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

function hashFile(cacheDir: string, path: string): string {
  const key = createHash("sha256").update(path).digest("hex").slice(0, 16);
  return join(cacheDir, `claude-${key}.json`);
}

// F1: rotate credential specifically between prepareClaude's token read (token A)
// and the second inspection of the account path (token B).
void test("F1: credential rotation after prepareClaude read defers before sending stale token A", (t) => {
  const root = tempDir(t, "probe-aliases-f1-");
  const assets = join(root, "assets.yaml");
  const ledger = join(root, "ledger.jsonl");
  const dir = join(root, ".claude");
  const bin = join(root, "bin");
  fs.mkdirSync(bin);
  const attempts = join(bin, "attempts");
  fs.writeFileSync(
    join(bin, "curl"),
    `#!${process.execPath}
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(attempts)}, fs.readFileSync(0, "utf8") + "\\n");
process.exit(1);
`,
    { mode: 0o755 },
  );
  account(dir);
  fs.writeFileSync(assets, DUP_YAML);
  const realOps = nodeAssetsFileOps();
  let lstatCount = 0;
  const res = runProbeCommand(
    ["--assets", assets, "--ledger", ledger, "--now", NOW, "--available=claude:m,work:m"],
    {
      cwd: root,
      env: { HOME: root, TMPDIR: root, PATH: bin, AO_HOST_ID: "probe-test", TZ: "UTC" },
      ops: {
        lstat(path) {
          if (path === dir) {
            lstatCount++;
            // Rotate after target 1's prepareClaudePlan captured token A, before identity/target 2 re-check.
            if (lstatCount === 2) {
              fs.writeFileSync(join(dir, ".credentials.json"), '{"accessToken":"rotated-B"}');
            }
          }
          return realOps.lstat(path);
        },
      },
    },
  );
  assert.equal(res.status, "defer");
  assert.ok(res.reason.includes("overlapping probe accounts (claude, work)"), res.reason);
  assert.equal(fs.existsSync(attempts), false);
  assert.equal(fs.existsSync(ledger), false);
});

// F1 (cached): cached reading shared across aliases rejects publication if credential rotates mid-batch.
void test("F1: cached alias pair rejects rotation before publishing target 2", (t) => {
  const root = tempDir(t, "probe-aliases-f1-cache-");
  const assets = join(root, "assets.yaml");
  const ledger = join(root, "ledger.jsonl");
  const dir = join(root, ".claude");
  const cacheDir = join(root, "usage-cache");
  account(dir);
  fs.mkdirSync(cacheDir);
  fs.writeFileSync(
    hashFile(cacheDir, dir),
    JSON.stringify({ result: usage(42), fetched_at: epoch(NOW), backoff_until: 0 }),
  );
  fs.writeFileSync(assets, DUP_YAML);
  const realOps = nodeAssetsFileOps();
  let rotated = false;
  const res = runProbeCommand(
    ["--assets", assets, "--ledger", ledger, "--now", NOW, "--available=claude:m,work:m"],
    {
      cwd: root,
      env: { HOME: root, TMPDIR: root, PATH: "/usr/bin:/bin", AO_HOST_ID: "probe-test", TZ: "UTC" },
      ops: {
        lstat(path) {
          // Rotate right after target 1 publishes (before target 2 checks its bound credential).
          if (
            path === dir &&
            !rotated &&
            fs.readFileSync(assets, "utf8").includes("used_percent")
          ) {
            rotated = true;
            fs.writeFileSync(join(dir, ".credentials.json"), '{"accessToken":"rotated-B"}');
          }
          return realOps.lstat(path);
        },
      },
    },
  );
  assert.equal(rotated, true);
  assert.equal(res.status, "handled");
  assert.equal(res.exitCode, 1);
  assert.ok(res.stdout.includes("probe stopped while sampling providers"), res.stdout);
  assert.equal(fs.existsSync(ledger), false);
});

// F2: active 429 backoff_until exclusively in the lexical cache file stops even --fresh,
// while a usage result exclusively in the lexical cache file is never imported.
void test("F2: lexical cache 429 backoff is honored with --fresh without importing legacy usage results", (t) => {
  const f = claudeFixture(
    t,
    "version: 1\nproviders:\n  - id: linked\n    probe: {kind: claude, config_dir: ~/.linked}\n",
  );
  const realDir = join(f.home, "real-acct");
  const linkDir = join(f.home, ".linked");
  account(realDir);
  fs.symlinkSync(realDir, linkDir);
  fs.mkdirSync(f.cacheDir, { recursive: true });
  const lexicalCache = hashFile(f.cacheDir, linkDir);
  fs.writeFileSync(
    lexicalCache,
    JSON.stringify({ result: usage(12), fetched_at: epoch(NOW), backoff_until: epoch(NOW) + 120 }),
  );
  f.reply({ percent: 88 });

  const backedOff = f.probe([...f.argv, "--provider=linked", "--fresh"]);
  assert.equal(backedOff.exitCode, 0, backedOff.stdout + backedOff.stderr);
  assert.ok(backedOff.stdout.includes("HTTP 429, backing off until 12:02Z"), backedOff.stdout);
  assert.equal(f.attempts().length, 0);
  assert.equal(fs.existsSync(f.ledger), false);

  // Remove backoff_until leaving only a fresh usage result in the lexical cache: must NOT import it.
  fs.writeFileSync(
    lexicalCache,
    JSON.stringify({ result: usage(12), fetched_at: epoch(NOW), backoff_until: 0 }),
  );
  const fresh = f.probe([...f.argv, "--provider=linked"]);
  assert.equal(fresh.exitCode, 3, fresh.stdout + fresh.stderr);
  assert.ok(fresh.stdout.includes("88% of 5h"), fresh.stdout);
  assert.equal(f.attempts().length, 1);
  assertHistory(f, [["linked", 88]]);
});

// F3: usage_cache_ttl_seconds: 0 must not reuse target 1's 200 reading on target 2.
void test("F3: usage_cache_ttl_seconds 0 fetches independently for each alias", (t) => {
  const f = claudeFixture(
    t,
    "version: 1\npreferences:\n  usage_cache_ttl_seconds: 0\nproviders:\n  - id: claude\n  - id: work\n    probe: {kind: claude}\n",
  );
  account(f.accountDir);
  f.reply({ percent: 55 });
  const out = f.probe([...f.argv, "--available=claude:m,work:m"]);
  assert.equal(out.exitCode, 0, out.stdout + out.stderr);
  assert.equal(f.attempts().length, 2);
  assertHistory(f, [
    ["claude", 55],
    ["work", 55],
  ]);
});

// F3: HTTP 500 on target 1 must not be blindly replayed onto target 2.
void test("F3: transient HTTP 500 on target 1 lets target 2 retry and recover", (t) => {
  const root = tempDir(t, "probe-aliases-f3-500-");
  const cwd = join(root, "cwd");
  const bin = join(root, "bin");
  fs.mkdirSync(cwd);
  fs.mkdirSync(bin);
  const assets = join(root, "assets.yaml");
  const ledger = join(root, "ledger.jsonl");
  const countFile = join(bin, "count");
  fs.writeFileSync(assets, DUP_YAML);
  account(join(root, ".claude"));
  fs.writeFileSync(
    join(bin, "curl"),
    `#!${process.execPath}
const fs = require("node:fs");
const n = fs.existsSync(${JSON.stringify(countFile)}) ? Number(fs.readFileSync(${JSON.stringify(countFile)}, "utf8")) + 1 : 1;
fs.writeFileSync(${JSON.stringify(countFile)}, String(n));
const args = process.argv.slice(2);
const [before, after] = args[6].split("%{http_code} %{header_json}");
if (n === 1) {
  process.stdout.write("" + before + "500 {}" + after);
} else {
  const body = JSON.stringify({ five_hour: { utilization: 33, resets_at: ${JSON.stringify(RESET)} } });
  process.stdout.write(body + before + "200 {}" + after);
}
`,
    { mode: 0o755 },
  );
  const res = runProbeCommand(
    ["--assets", assets, "--ledger", ledger, "--now", NOW, "--available=claude:m,work:m"],
    {
      cwd,
      env: { HOME: root, TMPDIR: root, PATH: bin, AO_HOST_ID: "probe-test", TZ: "UTC" },
    },
  );
  assert.equal(res.status, "handled");
  assert.equal(res.exitCode, 0, res.stdout + res.stderr);
  assert.equal(Number(fs.readFileSync(countFile, "utf8")), 2);
  assert.ok(res.stdout.includes("claude: unverified (HTTP 500)"), res.stdout);
  assert.ok(res.stdout.includes("probed 2 provider(s) (1 ok, 1 unverified)"), res.stdout);
});

// F3: failed optional cache write must not cause target 2 to replay target 1's uncached 200.
void test("F3: failed optional cache write makes target 2 fetch independently", (t) => {
  const f = claudeFixture(t, DUP_YAML);
  account(f.accountDir);
  fs.writeFileSync(f.cacheDir, "block cache");
  f.reply({ percent: 60 });
  const out = f.probe([...f.argv, "--available=claude:m,work:m"]);
  assert.equal(out.exitCode, 0, out.stdout + out.stderr);
  assert.equal(f.attempts().length, 2);
  assertHistory(f, [
    ["claude", 60],
    ["work", 60],
  ]);
});

// F4: Antigravity with ~/real vs ~/link (same realpath, Fast vs fast) must run two ordered calls
// when agy distinguishes the HOME spelling passed to the child process.
void test("F4: Antigravity keeps separate ordered calls when effective HOME spelling differs", (t) => {
  const root = tempDir(t, "probe-aliases-f4-");
  const cwd = join(root, "cwd");
  const bin = join(root, "bin");
  const realHome = join(root, "real");
  const linkHome = join(root, "link");
  fs.mkdirSync(cwd);
  fs.mkdirSync(bin);
  fs.mkdirSync(realHome);
  fs.symlinkSync(realHome, linkHome);
  const assets = join(root, "assets.yaml");
  const ledger = join(root, "ledger.jsonl");
  const log = join(root, "agy.log");
  fs.writeFileSync(
    assets,
    "version: 1\nproviders:\n  - id: r\n    probe: {kind: antigravity, home: ~/real, group: Fast}\n" +
      "  - id: l\n    probe: {kind: antigravity, home: ~/link, group: fast}\n",
  );
  fs.writeFileSync(
    join(bin, "agy"),
    `#!${process.execPath}
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(log)}, process.env.HOME + "\\n");
const rem = process.env.HOME.endsWith("/real") ? 0.9 : 0.5;
process.stdout.write(JSON.stringify({
  groups: [{ name: "Fast", models: ["m"], buckets: [{ remaining_fraction: rem, reset_time: ${JSON.stringify(RESET)}, window: "5h" }] }],
}));
`,
    { mode: 0o755 },
  );
  const res = runProbeCommand(
    ["--assets", assets, "--ledger", ledger, "--now", NOW, "--available=r:m,l:m"],
    {
      cwd,
      env: { HOME: root, TMPDIR: root, PATH: bin, AO_HOST_ID: "probe-test", TZ: "UTC" },
    },
  );
  assert.equal(res.status, "handled");
  assert.equal(res.exitCode, 0, res.stdout + res.stderr);
  assert.deepEqual(fs.readFileSync(log, "utf8").trim().split("\n"), [realHome, linkHome]);
  const saved = fs.readFileSync(assets, "utf8");
  const rBlock = saved.slice(saved.indexOf("id: r"), saved.indexOf("id: l"));
  const lBlock = saved.slice(saved.indexOf("id: l"));
  assert.ok(rBlock.includes("used_percent: 10"), saved);
  assert.ok(lBlock.includes("used_percent: 50"), saved);
});

// R3 F1 (2-run cache-poisoning regression): rotating A -> B inside target 1's transport must NOT
// publish A's 33% reading to assets.yaml AND must NOT cache 33% for credential B's next run.
void test("R2 F1: credential rotation during target 1 request prevents publishing and caching target 1", (t) => {
  const root = tempDir(t, "probe-aliases-r2-f1-req-");
  const cwd = join(root, "cwd");
  const bin = join(root, "bin");
  fs.mkdirSync(cwd);
  fs.mkdirSync(bin);
  const assets = join(root, "assets.yaml");
  const ledger = join(root, "ledger.jsonl");
  const dir = join(root, ".claude");
  const cacheDir = join(root, "usage-cache");
  account(dir);
  fs.writeFileSync(assets, DUP_YAML);
  const countFile = join(bin, "count");
  fs.writeFileSync(
    join(bin, "curl"),
    `#!${process.execPath}
const fs = require("node:fs");
const n = fs.existsSync(${JSON.stringify(countFile)}) ? Number(fs.readFileSync(${JSON.stringify(countFile)}, "utf8")) + 1 : 1;
fs.writeFileSync(${JSON.stringify(countFile)}, String(n));
const args = process.argv.slice(2);
const [before, after] = args[6].split("%{http_code} %{header_json}");
if (n === 1) {
  fs.writeFileSync(${JSON.stringify(join(dir, ".credentials.json"))}, '{"accessToken":"rotated-B"}');
  const body = JSON.stringify({ five_hour: { utilization: 33, resets_at: ${JSON.stringify(RESET)} } });
  process.stdout.write(body + before + "200 {}" + after);
} else {
  const body = JSON.stringify({ five_hour: { utilization: 19, resets_at: ${JSON.stringify(RESET)} } });
  process.stdout.write(body + before + "200 {}" + after);
}
`,
    { mode: 0o755 },
  );
  const env = { HOME: root, TMPDIR: root, PATH: bin, AO_HOST_ID: "probe-test", TZ: "UTC" };
  const argv = [
    "--assets",
    assets,
    "--ledger",
    ledger,
    "--now",
    NOW,
    "--available=claude:m,work:m",
  ];

  // Run 1: rotates A -> B mid-request while returning 33% -> must neither publish nor cache 33%.
  const run1 = runProbeCommand(argv, { cwd, env });
  assert.equal(run1.status, "handled");
  assert.equal(run1.exitCode, 1);
  assert.equal(Number(fs.readFileSync(countFile, "utf8")), 1);
  assert.equal(fs.readFileSync(assets, "utf8"), DUP_YAML);
  assert.equal(fs.existsSync(ledger), false);
  assert.equal(fs.existsSync(hashFile(cacheDir, dir)), false);

  // Run 2: with credential B, provider MUST be called (no poisoned 33% hit) and 19% is published.
  const run2 = runProbeCommand(argv, { cwd, env });
  assert.equal(run2.status, "handled");
  assert.equal(run2.exitCode, 0, run2.stdout + run2.stderr);
  assert.equal(Number(fs.readFileSync(countFile, "utf8")), 2);
  const saved = fs.readFileSync(assets, "utf8");
  assert.ok(!saved.includes("used_percent: 33"), saved);
  assert.ok(saved.includes("used_percent: 19"), saved);
  const rows = fs
    .readFileSync(ledger, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { provider: string; used_percent: number });
  assert.deepEqual(
    rows.map((r) => [r.provider, r.used_percent]),
    [
      ["claude", 19],
      ["work", 19],
    ],
  );
});

// R2 F1 (symlink retarget with same token): retargeting ~/.linked from ~/old (34%) to ~/new (15%)
// after prepareClaudePlan must NOT publish ~/old's 34% reading for ~/.linked.
void test("R2 F1: symlink retarget with same token prevents publishing old cached reading", (t) => {
  const root = tempDir(t, "probe-aliases-r2-f1-link-");
  const assets = join(root, "assets.yaml");
  const ledger = join(root, "ledger.jsonl");
  const oldDir = join(root, "old");
  const newDir = join(root, "new");
  const linkDir = join(root, ".linked");
  const cacheDir = join(root, "usage-cache");
  account(oldDir);
  account(newDir);
  fs.symlinkSync(oldDir, linkDir);
  fs.mkdirSync(cacheDir);
  fs.writeFileSync(
    hashFile(cacheDir, oldDir),
    JSON.stringify({ result: usage(34), fetched_at: epoch(NOW), backoff_until: 0 }),
  );
  fs.writeFileSync(
    hashFile(cacheDir, newDir),
    JSON.stringify({ result: usage(15), fetched_at: epoch(NOW), backoff_until: 0 }),
  );
  const yaml =
    "version: 1\nproviders:\n  - id: linked\n    probe: {kind: claude, config_dir: ~/.linked}\n" +
    "  - id: direct\n    probe: {kind: claude, config_dir: ~/new}\n";
  fs.writeFileSync(assets, yaml);
  const realOps = nodeAssetsFileOps();
  let retargeted = false;
  let linkReads = 0;
  const res = runProbeCommand(
    ["--assets", assets, "--ledger", ledger, "--now", NOW, "--available=linked:m,direct:m"],
    {
      cwd: root,
      env: { HOME: root, TMPDIR: root, PATH: "/usr/bin:/bin", AO_HOST_ID: "probe-test", TZ: "UTC" },
      ops: {
        lstat(path) {
          if (path === linkDir) {
            linkReads++;
            if (linkReads === 2 && !retargeted) {
              retargeted = true;
              fs.unlinkSync(linkDir);
              fs.symlinkSync(newDir, linkDir);
            }
          }
          return realOps.lstat(path);
        },
      },
    },
  );
  assert.equal(retargeted, true);
  assert.equal(res.status, "defer");
  assert.equal(res.reason, "probe account changed");
  assert.equal(fs.readFileSync(assets, "utf8"), yaml);
  assert.equal(fs.existsSync(ledger), false);
});

// R2 F2: active lexical cooldown (12:02Z) + canonical cache with both valid 34% hit and 12:04Z cooldown
// must enforce the later cooldown (12:04Z) without --fresh, 0 HTTP calls, and no ledger row.
void test("R2 F2: active lexical cooldown enforces later canonical cooldown before cache hit", (t) => {
  const f = claudeFixture(
    t,
    "version: 1\nproviders:\n  - id: linked\n    probe: {kind: claude, config_dir: ~/.linked}\n",
  );
  const realDir = join(f.home, "real-acct");
  const linkDir = join(f.home, ".linked");
  account(realDir);
  fs.symlinkSync(realDir, linkDir);
  fs.mkdirSync(f.cacheDir, { recursive: true });
  fs.writeFileSync(
    hashFile(f.cacheDir, linkDir),
    JSON.stringify({ fetched_at: epoch(NOW), backoff_until: epoch(NOW) + 120 }),
  );
  fs.writeFileSync(
    hashFile(f.cacheDir, realDir),
    JSON.stringify({ result: usage(34), fetched_at: epoch(NOW), backoff_until: epoch(NOW) + 240 }),
  );
  f.reply({ percent: 88 });

  const out = f.probe([...f.argv, "--provider=linked"]);
  assert.equal(out.exitCode, 0, out.stdout + out.stderr);
  assert.ok(out.stdout.includes("HTTP 429, backing off until 12:04Z"), out.stdout);
  assert.equal(f.attempts().length, 0);
  assert.equal(fs.existsSync(f.ledger), false);
});
