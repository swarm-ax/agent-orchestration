import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { parseManifest } from "../src/installer/manifest.ts";
import { releaseFiles, TARGETS } from "./release-manifest.ts";

const VERSION = "1.2.3";
const TREE = "c".repeat(40);
const BASE = `https://example.test/releases/download/engine-v${VERSION}`;

/** One file per target, each with its own content. */
function release(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "release-manifest-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const binaries = new Map<string, string>();
  for (const target of TARGETS) {
    const path = join(root, `agent-orchestration-${target}`);
    writeFileSync(path, `binary of ${target}\n`);
    binaries.set(target, path);
  }
  return {
    root,
    binaries,
    options: { version: VERSION, sourceTree: TREE, baseUrl: BASE, binaries },
  };
}

await test("the generated files pin every target with its exact size and digest", (t) => {
  const { binaries, options } = release(t);
  const { manifest, pins } = releaseFiles(options);
  const parsed = parseManifest(JSON.parse(manifest));
  assert.deepEqual([parsed.version, parsed.sourceTree], [VERSION, TREE]);
  assert.deepEqual([...parsed.assets.keys()], TARGETS);
  const lines: string[] = [];
  for (const [target, path] of binaries) {
    const content = readFileSync(path);
    const sha256 = createHash("sha256").update(content).digest("hex");
    const url = `${BASE}/agent-orchestration-${target}`;
    assert.deepEqual(parsed.assets.get(target), { url, sha256, bytes: content.length });
    lines.push(`${VERSION} ${target} ${sha256}\n`);
  }
  assert.equal(pins, lines.join(""));
});

await test("an incomplete or inconsistent release is refused", (t) => {
  const { root, binaries, options } = release(t);
  const host = TARGETS[0] ?? "";
  const other = binaries.get(TARGETS[1] ?? "") ?? "";
  const partial = new Map(binaries);
  partial.delete(host);
  const empty = join(root, "empty");
  writeFileSync(empty, "");
  const cases: [object, RegExp][] = [
    [{ binaries: partial }, /missing targets: \[linux-x64-gnu\]/u],
    [{ binaries: new Map([...binaries, ["win32-x64", other]]) }, /Unknown targets: \[win32-x64\]/u],
    [{ binaries: new Map([...binaries, [host, other]]) }, /not a unique, plain asset name/u],
    [{ binaries: new Map([...binaries, [host, empty]]) }, /assets\.linux-x64-gnu\.bytes/u],
    [{ version: "1.2.4" }, /must end in \/engine-v1\.2\.4/u],
    [{ version: "v1", baseUrl: "https://example.test/engine-vv1" }, /engine_version/u],
    [{ sourceTree: "main" }, /source_tree/u],
    [{ baseUrl: BASE.replace("https:", "http:") }, /assets\.linux-x64-gnu\.url/u],
    [{ baseUrl: BASE.replace("example", "EXAMPLE") }, /Not a canonical URL/u],
  ];
  for (const [change, message] of cases)
    assert.throws(() => releaseFiles({ ...options, ...change }), message);
});

await test("an optional node bundle goes into manifest.json while engine.txt stays five rows", (t) => {
  const { root, options } = release(t);
  const bundle = join(root, "agent-orchestration-node.mjs");
  writeFileSync(bundle, "export const bundled = true;\n");
  const { manifest, pins } = releaseFiles({ ...options, node: bundle });
  const raw = JSON.parse(manifest) as Record<string, unknown>;
  const parsed = parseManifest(raw);
  assert.deepEqual([...parsed.assets.keys()], TARGETS);
  const content = readFileSync(bundle);
  assert.deepEqual(raw.node, {
    url: `${BASE}/agent-orchestration-node.mjs`,
    sha256: createHash("sha256").update(content).digest("hex"),
    bytes: content.length,
  });
  const pinLines = pins.trim().split("\n");
  assert.equal(pinLines.length, TARGETS.length);
  assert.equal(
    pinLines.some((line) => line.includes(" node ")),
    false,
  );
  const empty = join(root, "empty.mjs");
  writeFileSync(empty, "");
  assert.throws(() => releaseFiles({ ...options, node: empty }), /node\.bytes/u);
  const collision = join(root, `agent-orchestration-${TARGETS[0]}`);
  assert.throws(
    () => releaseFiles({ ...options, node: collision }),
    /not a unique, plain asset name/u,
  );
});

await test("content manifests retain release pins but replace the tree with the full seal", (t) => {
  const { binaries, options } = release(t);
  const sealed = { version: VERSION, baseUrl: BASE, binaries, sourceHash: "a".repeat(64) };
  const { manifest, pins } = releaseFiles(sealed);
  const parsed = parseManifest(JSON.parse(manifest));
  assert.equal(parsed.sourceTree, undefined);
  assert.equal(parsed.sourceHash, sealed.sourceHash);
  assert.equal(pins, releaseFiles(options).pins);
  assert.throws(() => releaseFiles({ ...sealed, sourceHash: "abc" }), /source_hash/u);
});
