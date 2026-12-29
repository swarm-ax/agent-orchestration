import assert from "node:assert/strict";
import {
  appendFileSync,
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { fileIdentity as identityOf } from "./daemon-worker.ts";

const fileIdentity = (path: string): string => identityOf(path) ?? "unreadable";

await test("fileIdentity tracks canonical path, content, and inode while ignoring chmod", (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ao-id-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const file = join(root, "plain.txt");
  const fixed = new Date(1_700_000_000_000);
  writeFileSync(file, "hello");
  utimesSync(file, fixed, fixed);
  const initial = fileIdentity(file);
  assert.ok(initial.startsWith(file + "\0"), initial);

  chmodSync(file, 0o640);
  assert.equal(fileIdentity(file), initial);

  // Atomic replacement with equal byte length and bit-identical mtimeNs changes only ino.
  const next = join(root, "plain.next");
  writeFileSync(next, "world");
  utimesSync(next, fixed, fixed);
  renameSync(next, file);
  assert.notEqual(fileIdentity(file), initial);

  const afterReplace = fileIdentity(file);
  appendFileSync(file, "!");
  assert.notEqual(fileIdentity(file), afterReplace);
  assert.ok(lstatSync(file).isFile());
});

await test("each fileIdentity field detects a change that leaves the others equal", (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ao-field-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "plain.txt");
  const at = (content: string, seconds: number) => {
    writeFileSync(file, content);
    utimesSync(file, seconds, seconds);
    return fileIdentity(file);
  };
  const initial = at("abcd", 1);
  assert.notEqual(at("dcba", 2), initial, "equal length, other mtime");
  assert.notEqual(at("abcde", 1), initial, "other length, equal mtime");
  const { dev, ino } = lstatSync(file, { bigint: true });
  assert.ok(fileIdentity(file).startsWith(`${file}\0${dev}:${ino}:`), "device and inode");
});

await test("fileIdentity follows 4+ symlink hops and detects intermediate rotation", (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ao-hops-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  mkdirSync(join(root, "r", "v1"), { recursive: true });
  mkdirSync(join(root, "r", "v2"), { recursive: true });
  writeFileSync(join(root, "r", "v1", "SKILL.md"), "v1\n");
  writeFileSync(join(root, "r", "v2", "SKILL.md"), "v2\n");
  symlinkSync("v1", join(root, "r", "h4"));
  symlinkSync("h4", join(root, "r", "h3"));
  symlinkSync("h3", join(root, "r", "h2"));
  symlinkSync("h2", join(root, "r", "h1"));
  symlinkSync("r/h1/SKILL.md", join(root, "SKILL.md"));

  const before = fileIdentity(join(root, "SKILL.md"));
  assert.ok(before.startsWith(join(root, "r", "v1", "SKILL.md") + "\0"), before);

  symlinkSync("v2", join(root, "r", "h4.next"));
  renameSync(join(root, "r", "h4.next"), join(root, "r", "h4"));
  const after = fileIdentity(join(root, "SKILL.md"));
  assert.ok(after.startsWith(join(root, "r", "v2", "SKILL.md") + "\0"), after);
  assert.notEqual(after, before);
});

await test("fileIdentity throws actionable ELOOP on terminal and ancestor symlink cycles", (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ao-eloop-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const selfLoop = join(root, "self");
  symlinkSync("self", selfLoop);
  assert.throws(
    () => fileIdentity(selfLoop),
    (error: NodeJS.ErrnoException) =>
      error.code === "ELOOP" &&
      error.message.includes(JSON.stringify(selfLoop)) &&
      error.message.includes("action:"),
  );

  const cur = join(root, "cur");
  symlinkSync("cur", cur);
  const ancestorLoop = join(cur, "SKILL.md");
  assert.throws(
    () => fileIdentity(ancestorLoop),
    (error: NodeJS.ErrnoException) =>
      error.code === "ELOOP" &&
      error.message.includes(JSON.stringify(ancestorLoop)) &&
      error.message.includes("action:"),
  );
});
