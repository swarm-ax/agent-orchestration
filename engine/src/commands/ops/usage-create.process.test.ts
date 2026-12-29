import assert from "node:assert/strict";
import fs, { constants } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test, { mock } from "node:test";

import { resetWrite, writeGuard } from "../../slice-router/wrote.ts";
import { appendBulk, appendUsage, skillVersion } from "./usage-store.ts";

function fixture(beforeOpen?: (ledger: string, create: boolean) => void) {
  const dir = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), "usage-create-"));
  const ledger = join(dir, "ledger.jsonl");
  const env = { HOME: dir, AO_HOST_ID: "fixture" };
  const marked = () => Boolean(writeGuard(["usage"])?.includes(ledger));
  const opens: boolean[][] = [];
  const open = fs.openSync;
  resetWrite();
  mock.method(fs, "openSync", (...args: Parameters<typeof open>) => {
    const [file, flags] = args;
    if (file === ledger && (Number(flags) & constants.O_APPEND) !== 0) {
      const create = (Number(flags) & constants.O_CREAT) !== 0;
      opens.push([create, marked()]);
      beforeOpen?.(ledger, create);
    }
    return open(...args);
  });
  syncBuiltinESMExports();
  const append = () => appendUsage(ledger, env, "one", () => "{}\n");
  return { dir, ledger, env, opens, marked, append };
}

test.afterEach(() => {
  resetWrite();
  mock.restoreAll();
  syncBuiltinESMExports();
});

await test("usage marks only the create retry and appends to an existing ledger without create", () => {
  const box = fixture();
  try {
    assert.equal(box.append().added, 1);
    assert.deepEqual(box.opens, [
      [false, false],
      [false, false],
      [true, true],
    ]);
    resetWrite();
    box.opens.length = 0;
    const rows = [{ key: "two", line: () => '{"second":true}\n' }];
    assert.equal(appendBulk(box.ledger, box.env, rows, 10).added, 1);
    assert.deepEqual(box.opens, [
      [false, false],
      [false, false],
    ]);
    assert.ok(box.marked());
    assert.equal(fs.readFileSync(box.ledger, "utf8"), '{}\n{"second":true}\n');
  } finally {
    fs.rmSync(box.dir, { recursive: true, force: true });
  }
});

await test("a link appearing before usage creation defers with fallback guarded", () => {
  const box = fixture((ledger, create) => {
    if (create) fs.symlinkSync("target", ledger);
  });
  try {
    assert.throws(box.append, { message: "a ledger path is a link or unreadable" });
    assert.ok(box.marked());
    assert.ok(!fs.existsSync(join(box.dir, "target")));
  } finally {
    fs.rmSync(box.dir, { recursive: true, force: true });
  }
});

await test("a refused append under lock defers without marking or retrying", () => {
  let attempts = 0;
  const box = fixture(() => {
    if (++attempts === 2) throw Object.assign(new Error("denied"), { code: "EACCES" });
  });
  try {
    fs.writeFileSync(box.ledger, "{}\n");
    assert.throws(box.append, { message: "a ledger path is a link or unreadable" });
    assert.deepEqual(box.opens, [
      [false, false],
      [false, false],
    ]);
    assert.equal(box.marked(), false);
    assert.equal(fs.readFileSync(box.ledger, "utf8"), "{}\n");
  } finally {
    fs.rmSync(box.dir, { recursive: true, force: true });
  }
});

await test("skillVersion returns unknown on unreadable, invalid UTF-8, or missing version and reads universal newlines", () => {
  const original = fs.readFileSync;
  const mockSkill = (value: Buffer | string | Error): string => {
    mock.restoreAll();
    mock.method(fs, "readFileSync", (...args: Parameters<typeof original>) => {
      if (basename(String(args[0])) !== "SKILL.md") return original(...args);
      if (value instanceof Error) throw value;
      return value;
    });
    syncBuiltinESMExports();
    return skillVersion();
  };
  assert.equal(mockSkill(Object.assign(new Error("missing"), { code: "ENOENT" })), "unknown");
  assert.equal(mockSkill(Buffer.from([0x2d, 0x2d, 0x2d, 0x0a, 0xff])), "unknown");
  assert.equal(mockSkill(Buffer.from("---\nname: agent-orchestration\n---\n")), "unknown");
  assert.equal(
    mockSkill(Buffer.from('---\r\nmetadata:\r\n  version: "1.2.3"\r\n---\r\n')),
    "1.2.3",
  );
  assert.equal(mockSkill(Buffer.from('---\rmetadata:\r  version: "4.5.6"\r---\r')), "4.5.6");
  assert.equal(mockSkill(Buffer.from('---\nmetadata:\n  version: "7.8.9"\n---\n')), "7.8.9");
});
