// #618 L4a: the review snapshot reads archives through the governance loader, which throws plain
// errors; a caller takes only deferrals.
import assert from "node:assert/strict";
import fs, { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";

import { scratchRoot } from "../../../tooling/scratch-root.ts";
import { withReviewSnapshot } from "./record-snapshot.ts";
import { Defer } from "./report-text.ts";

const box = realpathSync(mkdtempSync(join(scratchRoot(), "snapshot-archives-")));
after(() => rmSync(box, { recursive: true, force: true }));

function ledgerAt(name: string) {
  const dir = join(box, name);
  mkdirSync(dir);
  const ledger = join(dir, "ledger.jsonl");
  writeFileSync(ledger, "");
  return { ledger, env: { HOME: dir, XDG_STATE_HOME: join(dir, "state"), AO_LEDGER_CACHE: "0" } };
}

function snapshot(path: string, env: Record<string, string>) {
  return withReviewSnapshot(
    path,
    { env, realpath: (p) => realpathSync(p), makedirs: () => undefined, refresh: () => undefined },
    { targetRepos: ["demo"], targetRefs: ["topic"], aliases: new Map() },
    (lines) => () => lines.length,
  );
}

const archiveOf = (ledger: string) => ledger + ".archive-0000000000000001";

for (const [name, bytes] of [
  ["is not UTF-8", Buffer.from([0xff, 0xfe, 0x0a])],
  ["has a bare carriage return", Buffer.from('{"event":"usage"}\r{}\n')],
  ["is not a plain file", undefined],
] as const) {
  void test(`a review snapshot defers when an archive ${name}`, () => {
    const sb = ledgerAt(name.replaceAll(" ", "-"));
    if (bytes === undefined) mkdirSync(archiveOf(sb.ledger));
    else writeFileSync(archiveOf(sb.ledger), bytes);
    assert.throws(() => snapshot(sb.ledger, sb.env), Defer);
  });
}

/** Fails the archive's first `times` opens as a rotation removing it mid-scan would. */
function vanishing(t: TestContext, archive: string, times: number) {
  const original = fs.openSync;
  let left = times;
  t.mock.method(fs, "openSync", (...args: Parameters<typeof fs.openSync>) => {
    if (args[0] === archive && left-- > 0)
      throw Object.assign(new Error("ENOENT: no such file"), { code: "ENOENT" });
    return original(...args);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
}

void test("a review snapshot retries an archive that disappears mid-scan", (t) => {
  const sb = ledgerAt("vanish-once");
  writeFileSync(archiveOf(sb.ledger), '{"event":"gate"}\n');
  vanishing(t, archiveOf(sb.ledger), 1);
  assert.equal(snapshot(sb.ledger, sb.env), 1);
});

void test("a review snapshot defers when an archive keeps disappearing", (t) => {
  const sb = ledgerAt("vanish-always");
  writeFileSync(archiveOf(sb.ledger), '{"event":"gate"}\n');
  vanishing(t, archiveOf(sb.ledger), Infinity);
  assert.throws(() => snapshot(sb.ledger, sb.env), {
    constructor: Defer,
    message: "the ledger changed meanwhile",
  });
});
