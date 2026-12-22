import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { detectTarget, isAllowedUrl, isVersion, parseManifest } from "./manifest.ts";

const SHA = "a".repeat(64);
const asset = { url: "https://example.test/engine/orch-linux", sha256: SHA, bytes: 4 };
const valid = {
  engine_version: "1.2.3",
  release_tag: "engine-v1.2.3",
  source_tree: "b".repeat(40),
  assets: { "linux-x64-gnu": asset },
};
const withAsset = (change: object) => ({
  ...valid,
  assets: { "linux-x64-gnu": { ...asset, ...change } },
});

await test("a complete manifest parses, with and without a provenance reference", () => {
  const manifest = parseManifest(valid);
  assert.equal(manifest.version, "1.2.3");
  assert.equal(manifest.provenance, undefined);
  assert.deepEqual(manifest.assets.get("linux-x64-gnu"), asset);
  assert.equal(parseManifest({ ...valid, provenance: "sha256:abc" }).provenance, "sha256:abc");
});

await test("versions that could leave the cache or are not releases are refused", () => {
  for (const good of ["0.0.1", "1.2.3-rc.1"]) assert.ok(isVersion(good), good);
  for (const bad of [
    "",
    "..",
    "1.2",
    "../1.2.3",
    "1.2.3/..",
    "1.2.3\n",
    "v1.2.3",
    "01.2.3",
    "1.2.3-",
  ])
    assert.ok(!isVersion(bad), JSON.stringify(bad));
});

await test("each malformed field is named", () => {
  const cases: [string, unknown][] = [
    ["document", null],
    ["document", []],
    ["engine_version", { ...valid, engine_version: "../../etc" }],
    ["release_tag", { ...valid, release_tag: "engine-v9.9.9" }],
    ["source_tree", { ...valid, source_tree: "main" }],
    ["provenance", { ...valid, provenance: "two words" }],
    ["assets", { ...valid, assets: null }],
    ["assets.../../x", { ...valid, assets: { "../../x": asset } }],
    ["assets.win32-x64", { ...valid, assets: { "win32-x64": asset } }],
    ["assets.linux-x64-gnu.sha256", withAsset({ sha256: "A".repeat(64) })],
    ["assets.linux-x64-gnu.sha256", withAsset({ sha256: SHA + "\n" })],
    ["assets.linux-x64-gnu.sha256", withAsset({ sha256: SHA.slice(1) })],
    ["assets.linux-x64-gnu.url", withAsset({ url: "http://example.test/orch" })],
    ["assets.linux-x64-gnu.url", withAsset({ url: "file:///bin/sh" })],
    ["assets.linux-x64-gnu.url", withAsset({ url: "https://user:pw@example.test/orch" })],
    ["assets.linux-x64-gnu.bytes", withAsset({ bytes: 0 })],
    ["assets.linux-x64-gnu.bytes", withAsset({ bytes: 2 ** 40 })],
  ];
  for (const [field, value] of cases)
    assert.throws(() => parseManifest(value), {
      reason: "error",
      message: `Invalid manifest field: ${field}`,
    });
});

await test("a URL with credentials is never allowed, not even as a loopback redirect", () => {
  for (const [url, allowed] of [
    ["https://example.test/orch", true],
    ["http://127.0.0.1:8080/orch", true],
    ["http://example.test/orch", false],
    ["https://user:pw@example.test/orch", false],
    ["https://user@example.test/orch", false],
    ["https://:pw@example.test/orch", false],
    ["http://user:pw@127.0.0.1/orch", false],
  ] as const)
    assert.equal(isAllowedUrl(new URL(url), true), allowed, url);
});

await test("the detected targets are exactly the published npm platforms", () => {
  const packages = JSON.parse(
    readFileSync(new URL("../../npm/packages.json", import.meta.url), "utf8"),
  ) as { platforms: { name: string; os: string[]; cpu: string[]; libc?: string[] }[] };
  for (const { name, os, cpu, libc } of packages.platforms) {
    const host = {
      platform: String(os[0]),
      arch: String(cpu[0]),
      glibc: libc?.[0] === "glibc" ? "2.39" : undefined,
    };
    const target = detectTarget(host);
    assert.ok(name.endsWith(`-${target}`), `${name} -> ${target}`);
    parseManifest({ ...valid, assets: { [target]: asset } });
  }
  assert.throws(() => detectTarget({ platform: "win32", arch: "x64" }), {
    reason: "unsupported",
    message: "Windows is not supported; supported platforms are Linux and macOS",
  });
  for (const host of [
    { platform: "freebsd", arch: "x64" },
    { platform: "linux", arch: "riscv64", glibc: "2.39" },
    { platform: "darwin", arch: "x64" },
  ])
    assert.throws(() => detectTarget(host), { reason: "unsupported" });
});
