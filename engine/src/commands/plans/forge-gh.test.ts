import assert from "node:assert/strict";
import test from "node:test";

import { githubStates } from "./forge-gh.ts";

function states(stdout: Uint8Array) {
  return githubStates(
    {
      cwd: "/",
      env: { PATH: "/bin" },
      assetsPath: "assets.yaml",
      exec: () => ({ kind: "exit", status: 0, stdout, stderr: new Uint8Array() }),
      probe: () => "runs",
    },
    { ttlSeconds: 0, batchSize: 1, timeoutSeconds: 1 },
    "o/r",
    [1],
  );
}

void test("forge replies shorter than four bytes contain no issue states", () => {
  for (const text of ["", "{", "{}", " {}"]) {
    assert.equal(states(new TextEncoder().encode(text)).size, 0, text);
  }
  assert.equal(states(Uint8Array.of(0xff, 0xfe, 0x7b)).size, 0);
});

void test("forge replies decode UTF-8, UTF-16 and UTF-32 JSON", () => {
  const json = '{"data":{"repository":{"r1":{"issueState":"CLOSED"}}}}';
  const utf16le = Buffer.from(json, "utf16le");
  const utf16be = Buffer.from(utf16le).swap16();
  const utf32le = Buffer.alloc(json.length * 4);
  for (let i = 0; i < json.length; i++) utf32le.writeUInt32LE(json.charCodeAt(i), i * 4);
  const utf32be = Buffer.from(utf32le).swap32();
  const cases = [
    ["UTF-8", Buffer.from(json)],
    ["UTF-8 BOM", Buffer.from("\ufeff" + json)],
    ["UTF-16LE", utf16le],
    ["UTF-16BE", utf16be],
    ["UTF-16LE BOM", Buffer.concat([Buffer.of(255, 254), utf16le])],
    ["UTF-16BE BOM", Buffer.concat([Buffer.of(254, 255), utf16be])],
    ["UTF-32LE", utf32le],
    ["UTF-32BE", utf32be],
    ["UTF-32LE BOM", Buffer.concat([Buffer.of(255, 254, 0, 0), utf32le])],
    ["UTF-32BE BOM", Buffer.concat([Buffer.of(0, 0, 254, 255), utf32be])],
  ] as const;
  for (const [encoding, bytes] of cases) {
    assert.equal(states(bytes).get(1)?.get("state"), "closed", encoding);
  }
  assert.equal(states(Buffer.concat([utf32le, Buffer.of(0)])).size, 0);
});
