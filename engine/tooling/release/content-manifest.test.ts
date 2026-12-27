import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { TARGETS } from "../release-manifest.ts";
import { contentManifest } from "./content-manifest.ts";

const sourceHash = "a".repeat(64);
const headSha = "b".repeat(40);
const tag = `engine-src-${sourceHash}`;
const baseUrl = `https://example.test/download/${tag}`;

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "content-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  function file(name: string) {
    const path = join(root, `agent-orchestration-${name}`);
    writeFileSync(path, name);
    return path;
  }
  const binaries = TARGETS.map((target) => ({ target, path: file(target) }));
  return { sourceHash, headSha, baseUrl, mergeGroupRunId: "42", binaries, node: file("node.mjs") };
}

await test("schema 2 records the queue identity and exact six assets", (t) => {
  function entry(name: string) {
    return {
      url: `${baseUrl}/agent-orchestration-${name}`,
      sha256: createHash("sha256").update(name).digest("hex"),
      bytes: Buffer.byteLength(name),
    };
  }
  assert.deepEqual(JSON.parse(contentManifest(fixture(t))), {
    schema: 2,
    release_tag: tag,
    source_hash: sourceHash,
    head_sha: headSha,
    merge_group_run_id: "42",
    assets: Object.fromEntries(TARGETS.map((target) => [target, entry(target)])),
    node: entry("node.mjs"),
  });
});

await test("reject invalid identity, URL, targets and asset names or sizes", (t) => {
  const input = fixture(t);
  const [first, ...rest] = input.binaries;
  assert.ok(first);
  for (const patch of [
    {
      sourceHash: sourceHash.toUpperCase(),
      baseUrl: baseUrl.replace(sourceHash, sourceHash.toUpperCase()),
    },
    { headSha: "b".repeat(39) },
    { mergeGroupRunId: "4.2" },
    { mergeGroupRunId: "0" },
    { baseUrl: baseUrl + "x" },
    { baseUrl: baseUrl.replace("https:", "http:") },
    { baseUrl: baseUrl.replace("//", "//user:pass@") },
    { baseUrl: `https://example.test/?q=/${tag}` },
    { binaries: rest },
    { binaries: [...rest, { ...first, target: "unknown" }] },
    { binaries: [...input.binaries, first] },
    { binaries: [...rest, { ...first, path: input.node }] },
    { node: first.path },
  ])
    assert.throws(() => contentManifest({ ...input, ...patch }));
  truncateSync(first.path, 256 * 1024 * 1024 + 1);
  assert.throws(() => contentManifest(input));
  truncateSync(first.path, 0);
  assert.throws(() => contentManifest(input));
});
