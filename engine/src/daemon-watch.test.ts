import assert from "node:assert/strict";
import {
  appendFileSync,
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { resolveChain, stamp } from "./daemon-worker.ts";

await test("resolveChain records every symlink hop across multi-hop and ancestor chains", (t) => {
  const root = mkdtempSync(join(tmpdir(), "ao-chain-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "releases", "v1"), { recursive: true });
  mkdirSync(join(root, "releases", "v2"), { recursive: true });
  mkdirSync(join(root, "skill"), { recursive: true });
  writeFileSync(join(root, "releases", "v1", "SKILL.md"), "v1\n");
  writeFileSync(join(root, "releases", "v2", "SKILL.md"), "v2\n");
  symlinkSync("v1", join(root, "releases", "active"));
  symlinkSync("active", join(root, "releases", "current"));
  symlinkSync("../releases/current/SKILL.md", join(root, "skill", "SKILL.md"));

  const chain = resolveChain(join(root, "skill", "SKILL.md"));
  assert.equal(chain.resolved, join(root, "releases", "v1", "SKILL.md"));
  assert.deepEqual(
    chain.hops.map((hop) => hop.name),
    ["SKILL.md", "current", "active"],
  );

  // Rotating an intermediate hop changes stamp even when v1 stays intact.
  const before = stamp(join(root, "skill", "SKILL.md"), true);
  chmodSync(join(root, "releases", "v1", "SKILL.md"), 0o600);
  assert.equal(stamp(join(root, "skill", "SKILL.md"), true), before);
  symlinkSync("v2", join(root, "releases", "active.next"));
  renameSync(join(root, "releases", "active.next"), join(root, "releases", "active"));
  const after = stamp(join(root, "skill", "SKILL.md"), true);
  assert.notEqual(after, before);
  assert.equal(
    resolveChain(join(root, "skill", "SKILL.md")).resolved,
    join(root, "releases", "v2", "SKILL.md"),
  );
});

await test("resolveChain throws actionable ELOOP naming the cycle on self and mutual loops", (t) => {
  const root = mkdtempSync(join(tmpdir(), "ao-loop-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const selfLoop = join(root, "self");
  symlinkSync("self", selfLoop);
  assert.throws(
    () => resolveChain(selfLoop),
    (error: NodeJS.ErrnoException) =>
      error.code === "ELOOP" &&
      error.message.includes(JSON.stringify(selfLoop)) &&
      error.message.includes("action:"),
  );

  const a = join(root, "a");
  const b = join(root, "b");
  symlinkSync("b", a);
  symlinkSync("a", b);
  assert.throws(
    () => resolveChain(a),
    (error: NodeJS.ErrnoException) =>
      error.code === "ELOOP" &&
      error.message.includes(JSON.stringify(a)) &&
      error.message.includes("action:"),
  );
});

await test("stamp handles missing entry, dangling symlink, regular file edit, and runtime cycle", (t) => {
  const root = mkdtempSync(join(tmpdir(), "ao-stamp-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.equal(stamp(join(root, "absent")), undefined);

  const file = join(root, "plain.txt");
  writeFileSync(file, "hello");
  const initial = stamp(file);
  chmodSync(file, lstatSync(file).mode);
  assert.equal(stamp(file), initial);
  appendFileSync(file, "!");
  assert.notEqual(stamp(file), initial);

  const dangling = join(root, "dangling");
  symlinkSync("missing-target", dangling);
  assert.ok(stamp(dangling)?.includes("|missing") === true);

  const loop = join(root, "loop");
  symlinkSync("loop", loop);
  assert.ok(stamp(loop)?.endsWith("|eloop") === true);
});
