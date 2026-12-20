import assert from "node:assert/strict";
import {
  chmodSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import {
  bindContext,
  clearContext,
  contextFilePath,
  expandJsonArgs,
  formatCompactSchema,
  JsonArgsError,
  loadContext,
  pruneExpiredContexts,
  resolveEffectiveArgs,
  SessionContextError,
  validateSessionContext,
  type CommandSchema,
  type SessionContext,
} from "./entry.ts";

const NOW = 1_700_000_000_000;

function makeTempDir(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), "session-ctx-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function makeContext(overrides: Partial<SessionContext> = {}): SessionContext {
  return {
    sessionId: "sess-alpha",
    repoDir: "/workspace/repo",
    repo: "owner/repo",
    planPath: "/workspace/repo/plan.md",
    ownerThread: "thread-1",
    harness: "codex",
    activeItem: "item-42",
    available: [
      { provider: "openai", model: "gpt-5", efforts: ["low", "high"] },
      { provider: "anthropic", model: "claude-sonnet" },
    ],
    updatedAtMs: NOW,
    expiresAtMs: NOW + 60_000,
    ...overrides,
  };
}

const DISPATCH_SCHEMA: CommandSchema = {
  name: "dispatch",
  fields: {
    prompt: { flag: "--prompt", type: "string", required: true },
    repoDir: { flag: "--repo-dir", type: "string", inheritFrom: "repoDir" },
    harness: { flag: "--harness", type: "string", inheritFrom: "harness", enum: ["codex", "agy"] },
    item: { flag: "--item", type: "string", inheritFrom: "activeItem" },
    available: { flag: "--available", type: "json", inheritFrom: "available" },
    retries: { flag: "--retries", type: "integer", default: 2, enum: [0, 1, 2, 3] },
    score: { flag: "--score", type: "number" },
    strict: { flag: "--strict", type: "boolean", falseFlag: "--no-strict" },
    tags: { flag: "--tag", type: "string[]" },
    target: { flag: "--target", type: "string", allowDashPrefix: false },
  },
};

void test("validateSessionContext normalizes order and rejects invalid fields", () => {
  const normalized = validateSessionContext(makeContext());
  assert.equal(normalized.available[0]?.provider, "anthropic");
  assert.equal(normalized.available[1]?.provider, "openai");
  assert.deepEqual(normalized.available[1].efforts, ["low", "high"]);
  const bad = (patch: Record<string, unknown>) => ({ ...makeContext(), ...patch });
  const cases: unknown[] = [
    null,
    [],
    bad({ extra: "nope" }),
    bad({ sessionId: "   " }),
    bad({ sessionId: "bad\0id" }),
    bad({ sessionId: "bad\uD800id" }),
    bad({ repoDir: "relative/path" }),
    bad({ repoDir: "/bad\0path" }),
    bad({ planPath: "relative/plan.md" }),
    bad({ planPath: "/bad\uD800plan.md" }),
    bad({ updatedAtMs: -1 }),
    bad({ updatedAtMs: Number.NaN }),
    bad({ expiresAtMs: NOW - 1 }),
    bad({ available: "not-array" }),
    bad({ available: [{ provider: "p", model: "m", extra: 1 }] }),
    bad({
      available: [
        { provider: "p", model: "m" },
        { provider: " p ", model: "m" },
      ],
    }),
    bad({ available: [{ provider: "p", model: "m", efforts: ["high", "high"] }] }),
    bad({ available: [{ provider: "p", model: "m", efforts: [" "] }] }),
    JSON.parse('{"__proto__":{"polluted":true}}'),
  ];
  for (const invalid of cases)
    assert.throws(() => validateSessionContext(invalid), SessionContextError);
});

void test("resolveEffectiveArgs inherits defaults, respects explicit flags, and fails closed", () => {
  const ctx = validateSessionContext(makeContext());
  const resolved = resolveEffectiveArgs(ctx, DISPATCH_SCHEMA, { prompt: "hi" }, NOW + 1);
  assert.equal(resolved.prompt, "hi");
  assert.equal(resolved.repoDir, "/workspace/repo");
  assert.equal(resolved.harness, "codex");
  assert.equal(resolved.item, "item-42");
  assert.equal(resolved.retries, 2);
  assert.equal((resolved.available as unknown[]).length, 2);

  const over = { prompt: "hi", repoDir: "/other", item: "item-99", retries: 0, harness: "" };
  const overridden = resolveEffectiveArgs(ctx, DISPATCH_SCHEMA, over, NOW + 1);
  assert.equal(overridden.repoDir, "/other");
  assert.equal(overridden.item, "item-99");
  assert.equal(overridden.retries, 0);
  assert.equal(overridden.harness, "");
  assert.throws(
    () => resolveEffectiveArgs(ctx, DISPATCH_SCHEMA, { prompt: "hi" }, NOW + 60_000),
    SessionContextError,
  );
  const multiSchema: CommandSchema = { ...DISPATCH_SCHEMA, name: "batch", multiItem: true };
  assert.throws(
    () => resolveEffectiveArgs(ctx, multiSchema, { prompt: "hi" }, NOW + 1),
    (err: unknown) => err instanceof SessionContextError && err.message.includes("Ambiguous"),
  );
  assert.equal(
    resolveEffectiveArgs(ctx, multiSchema, { prompt: "hi", item: "item-7" }, NOW + 1).item,
    "item-7",
  );
});

void test("file-store persists atomically with 0700/0600 modes and isolates sessions", (t) => {
  const root = makeTempDir(t);
  const storeDir = join(root, "ctx");
  const alpha = makeContext({ sessionId: "sess-a", expiresAtMs: NOW + 1000 });
  const beta = makeContext({
    sessionId: "sess-b",
    repoDir: "/other/repo",
    expiresAtMs: NOW + 5000,
  });

  const alphaPath = bindContext(storeDir, alpha);
  const betaPath = bindContext(storeDir, beta);
  assert.notEqual(alphaPath, betaPath);
  assert.equal(statSync(storeDir).mode & 0o777, 0o700);
  assert.equal(statSync(alphaPath).mode & 0o777, 0o600);
  assert.equal(statSync(betaPath).mode & 0o777, 0o600);
  assert.equal(readdirSync(storeDir).filter((name) => name.startsWith(".tmp-")).length, 0);
  assert.deepEqual(loadContext(storeDir, "sess-a", NOW + 500), validateSessionContext(alpha));
  assert.equal(loadContext(storeDir, "sess-a", NOW + 1000), null);
  assert.deepEqual(loadContext(storeDir, "sess-b", NOW + 1000), validateSessionContext(beta));
  assert.equal(pruneExpiredContexts(storeDir, NOW + 1000), 1);
  assert.equal(readdirSync(storeDir).filter((name) => name.endsWith(".lock")).length, 0);
  assert.equal(loadContext(storeDir, "sess-a", NOW), null);
  assert.deepEqual(loadContext(storeDir, "sess-b", NOW + 1000), validateSessionContext(beta));
  const locked = makeContext({ sessionId: "sess-locked", expiresAtMs: NOW + 1000 });
  const lockedPath = bindContext(storeDir, locked);
  writeFileSync(`${lockedPath}.lock`, "", { mode: 0o600 });
  assert.equal(pruneExpiredContexts(storeDir, NOW + 1000), 0);
  assert.throws(() => bindContext(storeDir, locked), SessionContextError);
  assert.deepEqual(loadContext(storeDir, "sess-locked", NOW + 500), validateSessionContext(locked));
  unlinkSync(`${lockedPath}.lock`);
  assert.equal(pruneExpiredContexts(storeDir, NOW + 1000), 1);
  assert.equal(readdirSync(storeDir).filter((name) => name.endsWith(".lock")).length, 0);
  assert.equal(clearContext(storeDir, "sess-b"), true);
  assert.equal(clearContext(storeDir, "sess-b"), false);
});

function findDeadPid(): number {
  for (let pid = 999_999; pid > 100_000; pid--) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return pid;
    }
  }
  throw new Error("Could not find an unused PID");
}

void test("file-store recovers stale locks while preserving live and fresh locks", (t) => {
  const root = makeTempDir(t);
  const storeDir = join(root, "ctx");
  const item = makeContext({ sessionId: "sess-stale", expiresAtMs: NOW + 1000 });
  const path = bindContext(storeDir, item);
  const lockPath = `${path}.lock`;
  const past = new Date(Date.now() - 60_000);

  writeFileSync(lockPath, `${process.pid}\n`, { mode: 0o600 });
  utimesSync(lockPath, past, past);
  assert.throws(() => bindContext(storeDir, item), SessionContextError);
  assert.equal(pruneExpiredContexts(storeDir, NOW + 1000), 0);

  writeFileSync(lockPath, `${findDeadPid()}\n`, { mode: 0o600 });
  bindContext(storeDir, item);
  assert.equal(readdirSync(storeDir).filter((name) => name.endsWith(".lock")).length, 0);
  writeFileSync(lockPath, `${findDeadPid()}\n`, { mode: 0o600 });
  assert.equal(pruneExpiredContexts(storeDir, NOW + 1000), 1);
  assert.equal(readdirSync(storeDir).filter((name) => name.endsWith(".lock")).length, 0);

  bindContext(storeDir, item);
  writeFileSync(lockPath, "", { mode: 0o600 });
  assert.throws(() => bindContext(storeDir, item), SessionContextError);
  assert.equal(pruneExpiredContexts(storeDir, NOW + 1000), 0);
  utimesSync(lockPath, past, past);
  bindContext(storeDir, item);
  writeFileSync(lockPath, "", { mode: 0o600 });
  utimesSync(lockPath, past, past);
  assert.equal(pruneExpiredContexts(storeDir, NOW + 1000), 1);
  assert.equal(readdirSync(storeDir).filter((name) => name.endsWith(".lock")).length, 0);
  assert.equal(readdirSync(storeDir).filter((name) => name.endsWith(".reclaim")).length, 0);

  bindContext(storeDir, item);
  const reclaimPath = `${lockPath}.reclaim`;
  writeFileSync(lockPath, `${findDeadPid()}\n`, { mode: 0o600 });
  const staleIno = statSync(lockPath, { bigint: true }).ino;
  writeFileSync(reclaimPath, `${process.pid}\n`, { mode: 0o600 });
  assert.throws(() => bindContext(storeDir, item), SessionContextError);
  assert.equal(pruneExpiredContexts(storeDir, NOW + 1000), 0);
  assert.equal(statSync(lockPath, { bigint: true }).ino, staleIno);
  const replacementTmp = join(storeDir, "replacement.lock");
  writeFileSync(replacementTmp, `${process.pid}\n`, { mode: 0o600 });
  renameSync(replacementTmp, lockPath);
  const freshIno = statSync(lockPath, { bigint: true }).ino;
  assert.notEqual(freshIno, staleIno);
  assert.throws(() => bindContext(storeDir, item), SessionContextError);
  assert.equal(pruneExpiredContexts(storeDir, NOW + 1000), 0);
  assert.equal(statSync(lockPath, { bigint: true }).ino, freshIno);
  unlinkSync(reclaimPath);
  assert.throws(() => bindContext(storeDir, item), SessionContextError);
  assert.equal(pruneExpiredContexts(storeDir, NOW + 1000), 0);
  assert.equal(statSync(lockPath, { bigint: true }).ino, freshIno);
});

void test("file-store rejects symlinks, loose permissions, and mismatched sessionId", (t) => {
  const root = makeTempDir(t);
  const storeDir = join(root, "ctx");
  const linkDir = join(root, "ctx-link");
  const alpha = makeContext({ sessionId: "sess-a" });
  bindContext(storeDir, alpha);
  symlinkSync(join(root, "real"), linkDir);
  assert.throws(() => bindContext(linkDir, alpha), SessionContextError);
  assert.throws(() => loadContext(linkDir, "sess-a", NOW), SessionContextError);
  const victim = join(root, "victim.json");
  writeFileSync(victim, "{}", { mode: 0o600 });
  symlinkSync(victim, contextFilePath(storeDir, "sess-sym"));
  assert.throws(
    () => bindContext(storeDir, makeContext({ sessionId: "sess-sym" })),
    SessionContextError,
  );
  assert.throws(() => loadContext(storeDir, "sess-sym", NOW), SessionContextError);
  assert.throws(() => clearContext(storeDir, "sess-sym"), SessionContextError);
  const loosePath = contextFilePath(storeDir, "sess-a");
  chmodSync(loosePath, 0o644);
  assert.throws(() => loadContext(storeDir, "sess-a", NOW), SessionContextError);
  chmodSync(loosePath, 0o600);
  writeFileSync(
    contextFilePath(storeDir, "sess-wrong"),
    JSON.stringify(validateSessionContext(alpha)),
    { mode: 0o600 },
  );
  assert.throws(
    () => loadContext(storeDir, "sess-wrong", NOW),
    (e: unknown) => e instanceof SessionContextError && e.message.includes("sessionId mismatch"),
  );
});

void test("expandJsonArgs validates strictly and emits canonical safe argv", () => {
  const argv = expandJsonArgs(
    JSON.stringify({
      prompt: "-leading-dash",
      retries: -0,
      score: -1.5,
      strict: false,
      harness: "codex",
      tags: ["b", "-a"],
      available: { z: 1, a: [true, { d: 2, c: 3 }] },
    }),
    DISPATCH_SCHEMA,
  );
  assert.deepEqual(argv, [
    "--available",
    '{"a":[true,{"c":3,"d":2}],"z":1}',
    "--harness",
    "codex",
    "--prompt=-leading-dash",
    "--retries",
    "0",
    "--score=-1.5",
    "--no-strict",
    "--tag",
    "b",
    "--tag=-a",
  ]);

  const badInputs = [
    "[]",
    "not-json",
    '{"harness":"codex"}',
    '{"prompt":"ok","unknown":1}',
    '{"prompt":"ok","harness":"other"}',
    '{"prompt":"ok","retries":1.5}',
    '{"prompt":"ok","strict":"yes"}',
    '{"prompt":"ok","tags":[1]}',
    '{"prompt":"ok","target":"--inject"}',
    '{"prompt":"ok\0bad"}',
    '{"prompt":"ok\\u0000bad"}',
    '{"prompt":"ok\\uD800"}',
    '{"prompt":"ok","__proto__":{"polluted":true}}',
    '{"prompt":"ok","constructor":{"x":1}}',
    '{"prompt":"ok","prototype":{"x":1}}',
    '{"prompt":"ok","available":{"nested":{"__proto__":{"x":1}}}}',
    '{"prompt":"ok","available":{"nested":{"constructor":1}}}',
  ];
  for (const input of badInputs)
    assert.throws(() => expandJsonArgs(input, DISPATCH_SCHEMA), JsonArgsError);
  const boolSchema: CommandSchema = {
    name: "toggle",
    fields: { enabled: { flag: "--enabled", type: "boolean" } },
  };
  assert.deepEqual(expandJsonArgs('{"enabled":true}', boolSchema), ["--enabled"]);
  assert.throws(
    () => expandJsonArgs('{"enabled":false}', boolSchema),
    (e: unknown) => e instanceof JsonArgsError && e.message.includes("falseFlag"),
  );
});

void test("formatCompactSchema is deterministic with and without active context", () => {
  const withoutCtx = formatCompactSchema(DISPATCH_SCHEMA);
  const parsedNoCtx = JSON.parse(withoutCtx) as Record<string, unknown>;
  assert.equal(parsedNoCtx.cmd, "dispatch");
  assert.deepEqual(Object.keys(parsedNoCtx.required as Record<string, unknown>), ["prompt"]);
  assert.equal(withoutCtx, formatCompactSchema(DISPATCH_SCHEMA));
  const ctx = validateSessionContext(makeContext());
  const withCtx = JSON.parse(formatCompactSchema(DISPATCH_SCHEMA, ctx, NOW + 1)) as {
    optional: Record<string, Record<string, unknown>>;
    ctxExpired?: boolean;
  };
  assert.equal(withCtx.ctxExpired, undefined);
  assert.equal(withCtx.optional.repoDir?.value, "/workspace/repo");
  assert.equal(withCtx.optional.item?.value, "item-42");
  assert.deepEqual(withCtx.optional.retries?.default, 2);
  assert.deepEqual(withCtx.optional.harness?.enum, ["codex", "agy"]);
  const multi = JSON.parse(
    formatCompactSchema({ ...DISPATCH_SCHEMA, multiItem: true }, ctx, NOW + 1),
  ) as { multiItem: boolean; optional: Record<string, Record<string, unknown>> };
  assert.equal(multi.multiItem, true);
  assert.equal(multi.optional.item?.ambiguous, true);
  assert.equal(multi.optional.item.value, undefined);
  const expired = JSON.parse(formatCompactSchema(DISPATCH_SCHEMA, ctx, NOW + 60_000)) as {
    ctxExpired: boolean;
    optional: Record<string, Record<string, unknown>>;
  };
  assert.equal(expired.ctxExpired, true);
  assert.equal(expired.optional.repoDir?.value, undefined);
});
