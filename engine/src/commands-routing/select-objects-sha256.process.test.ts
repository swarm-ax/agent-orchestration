import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { ReadJournal } from "../commands/review/entry-e1.ts";
import type { Git } from "../commands/review/refs.ts";
import { objectProbe } from "./select-objects.ts";

await test("F7: SHA-256 repo defers on 40-char prefix OID and tracks full 64-char OID arrival", () => {
  const root = mkdtempSync(join(tmpdir(), "select-objects-sha256-"));
  try {
    const git: Git = (args, input) => {
      const r = spawnSync("git", args, { cwd: root, input, encoding: null });
      const stdoutBytes = Buffer.from(r.stdout);
      const stdout = stdoutBytes.toString("utf8");
      return {
        code: r.status ?? -1,
        stdout,
        stderr: Buffer.from(r.stderr).toString("utf8"),
        text: stdout,
        stdoutBytes,
      };
    };
    const init = git(["init", "--object-format=sha256"]);
    assert.equal(init.code, 0);
    rmSync(join(root, ".git", "objects", "pack"), { recursive: true, force: true });
    const file = join(root, "blob.txt");
    writeFileSync(file, "concurrent-sha256-object\n");
    const fullOid = git(["hash-object", file]).stdout.trim();
    assert.equal(fullOid.length, 64);
    const prefix40 = fullOid.slice(0, 40);

    const journal = new ReadJournal();
    const probe = objectProbe(git, {}, journal);
    assert.throws(() => probe(prefix40), { message: "unsupported Git object format" });

    assert.equal(probe(fullOid), false);
    assert.equal(journal.verify(), true);
    const written = git(["hash-object", "-w", file]);
    assert.equal(written.code, 0);
    assert.equal(written.stdout.trim(), fullOid);
    assert.equal(journal.verify(), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
