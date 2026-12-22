import assert from "node:assert/strict";
import test from "node:test";

import { isExecutableTmpfs } from "./scratch-root.ts";

const root = "/mnt/scratch";
const tmpfs = `tmpfs ${root} tmpfs rw,nosuid,nodev 0 0`;

for (const [name, coveringMount] of [
  ["noexec tmpfs", `tmpfs ${root} tmpfs rw,nosuid,nodev,noexec 0 0`],
  ["ext4", `/dev/sda1 ${root} ext4 rw,relatime 0 0`],
] as const) {
  await test(`rejects an executable tmpfs covered by ${name}`, () => {
    assert.equal(isExecutableTmpfs([tmpfs, coveringMount], root), false);
  });
}

await test("an executable tmpfs can be mounted over an unsuitable scratch root", () => {
  const ext4 = `/dev/sda1 ${root} ext4 rw,noexec 0 0`;
  assert.equal(
    isExecutableTmpfs([ext4, tmpfs, "tmpfs /mnt/other tmpfs rw,noexec 0 0"], root),
    true,
  );
});
