import assert from "node:assert/strict";
import test from "node:test";

import { checkGlibcFloor } from "./glibc-floor.ts";

const versionNeeds = (...versions: string[]): string =>
  [
    "Version needs section '.gnu.version_r' contains 1 entry:",
    ...versions.map((version) => `  0x0050:   Name: ${version}  Flags: none  Version: 3`),
  ].join("\n");

await test("compares required glibc symbol versions numerically", () => {
  assert.doesNotThrow(() =>
    checkGlibcFloor(versionNeeds("GLIBC_2.2.5", "GLIBC_2.9", "GLIBC_2.34"), "2.34"),
  );
  assert.throws(
    () => checkGlibcFloor(versionNeeds("GLIBC_2.35", "GLIBC_2.9"), "2.34"),
    /requires GLIBC_2\.35.*declared floor.*2\.34/u,
  );
  assert.throws(
    () => checkGlibcFloor(versionNeeds("GLIBC_2.34.1"), "2.34"),
    /requires GLIBC_2\.34\.1/u,
  );
});

await test("fails closed for missing and nonnumeric glibc version requirements", () => {
  assert.throws(() => checkGlibcFloor("No version information found", "2.34"), /no GLIBC_/u);
  assert.throws(() => checkGlibcFloor(versionNeeds("GLIBC_PRIVATE"), "2.34"), /GLIBC_PRIVATE/u);
});
