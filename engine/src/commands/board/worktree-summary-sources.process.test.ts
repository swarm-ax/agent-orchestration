import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";

import { parseYaml } from "../../core/yaml.ts";
import { readWorktreeAdvisory, type SummaryInput } from "./worktree-summary.ts";

const now = 1_800_000_000;
const advice = (count: number) =>
  `${count} worktrees can be retired; from the repository checkout run orch.py worktrees --retire`;

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "ao-worktree-sources-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, "repo");
  execFileSync("git", ["init", "-q", cwd]);
  const repo = createHash("sha256")
    .update(realpathSync(join(cwd, ".git")))
    .digest("hex");
  const env = { HOME: root, XDG_STATE_HOME: join(root, "state"), PATH: process.env.PATH };
  const input = { cwd, assetsPath: join(root, "assets.yaml"), env, now };
  const local = join(root, `.worktrees-${repo}.json`);
  const external = (state = env.XDG_STATE_HOME) =>
    join(state, "swarmready", `worktree-advisory-${repo}.json`);
  const body = (path: string, fields: Record<string, unknown> = {}, count = 22) => {
    const at = now - 10;
    return JSON.stringify({
      repo,
      at,
      count,
      eligible: Array.from({ length: count }, (_, i) => String(i).padStart(16, "0")),
      min_idle_hours: 24,
      ...(path === local
        ? {}
        : { schema: 1, observed_at: new Date(at * 1000).toISOString(), ttl_seconds: 900 }),
      ...fields,
    });
  };
  const write = (path: string, fields?: Record<string, unknown>, count?: number) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, body(path, fields, count), { mode: 0o600 });
  };
  const read = (overrides: Partial<SummaryInput> = {}) =>
    readWorktreeAdvisory({ ...input, ...overrides });
  return { env, local, external, body, write, read };
}

void test("external summary wins with missing or stale local summary", (t) => {
  const { local, external, write, read } = fixture(t);
  write(external());
  assert.equal(read(), advice(22));
  write(local, { at: now - 3600 }, 21);
  assert.equal(read(), advice(22));
});

void test("fresh local and external summaries are ordered by observation time", (t) => {
  const { local, external, write, read } = fixture(t);
  write(external());
  write(local, { at: now - 5 }, 21);
  assert.equal(read(), advice(21));
  write(local, { at: now - 15 }, 21);
  assert.equal(read(), advice(22));
  write(local, { at: now - 5 }, 0);
  assert.equal(read(), undefined);
});

const invalidSummaries = [
  ["unknown schema", { schema: 2 }],
  ["expired TTL", { ttl_seconds: 10 }],
  ["invalid TTL", { ttl_seconds: 0 }],
  ["wrong repository", { repo: "f".repeat(64) }],
  ["invalid eligible list", { eligible: [] }],
] as const;

for (const [name, fields] of invalidSummaries) {
  void test(`ignores a newer external summary with ${name}`, (t) => {
    const { local, external, write, read } = fixture(t);
    write(local, { at: now - 20 }, 21);
    write(external(), fields);
    assert.equal(read(), advice(21));
  });
}

void test("checks schema and provided TTL on the local file as well", (t) => {
  const { local, external, write, read } = fixture(t);
  write(external());
  write(local, { at: now - 5, schema: 2 }, 21);
  assert.equal(read(), advice(22));
  write(local, { at: now - 5, ttl_seconds: 5 }, 21);
  assert.equal(read(), advice(22));
});

void test("uses a provided TTL in place of the legacy default", (t) => {
  const { external, write, read } = fixture(t);
  const at = now - 3700;
  write(external(), { at, observed_at: new Date(at * 1000).toISOString(), ttl_seconds: 4000 });
  assert.equal(read(), advice(22));
});

const unsafeFiles = {
  symlink: (path: string, target: string) => symlinkSync(target, path),
  hardlink: (path: string, target: string) => linkSync(target, path),
  "group-readable mode": (path: string, _target: string, body: string) =>
    writeFileSync(path, body, { mode: 0o640 }),
  "owner-read-only mode": (path: string, _target: string, body: string) =>
    writeFileSync(path, body, { mode: 0o400 }),
  oversized: (path: string, _target: string, body: string) =>
    writeFileSync(path, body.padEnd(65537), { mode: 0o600 }),
};

for (const [name, makeFile] of Object.entries(unsafeFiles)) {
  void test(`ignores an external summary with unsafe ${name}`, (t) => {
    const { local, external, body, write, read } = fixture(t);
    write(local, { at: now - 20 }, 21);
    const path = external();
    const target = join(dirname(path), "target.json");
    write(target);
    makeFile(path, target, body(path));
    assert.equal(read(), advice(21));
  });
}

void test("uses HOME when XDG_STATE_HOME is unset", (t) => {
  const { env, external, write, read } = fixture(t);
  write(external(join(env.HOME, ".local", "state")));
  assert.equal(read({ env: { ...env, XDG_STATE_HOME: undefined } }), advice(22));
});

void test("assets can override or disable the external lookup", (t) => {
  const { env, local, external, write, read } = fixture(t);
  write(external(), {}, 23);
  write(join(env.HOME, "override.json"), {}, 24);
  write(local, { at: now - 20 }, 21);
  const assets = (value: string) => {
    const parsed = parseYaml(`preferences: {worktree_advisory_path: ${value}}`);
    assert.ok(parsed instanceof Map);
    return parsed;
  };
  assert.equal(read({ assets: assets("false") }), advice(21));
  assert.equal(read({ assets: assets("override.json") }), advice(24));
  assert.equal(read({ assets: assets("absent.json") }), advice(21));
});

void test("expands a home-relative advisory override using the supplied HOME", (t) => {
  const { env, write, read } = fixture(t);
  const home = join(env.HOME, "separate-home");
  write(join(home, "cache", "override.json"));
  const assets = parseYaml("preferences: {worktree_advisory_path: '~/cache/override.json'}");
  assert.ok(assets instanceof Map);
  assert.equal(read({ assets, env: { ...env, HOME: home } }), advice(22));
});

void test("reports an invalid advisory path in place of worktree advice", (t) => {
  const { external, write, read } = fixture(t);
  write(external());
  const assets = parseYaml("preferences: {worktree_advisory_path: 42}");
  assert.ok(assets instanceof Map);
  assert.equal(
    read({ assets }),
    "invalid preferences.worktree_advisory_path in assets.yaml. Set it to false or a file path",
  );
});
