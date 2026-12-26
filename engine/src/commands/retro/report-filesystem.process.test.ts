// The `retro-check` report beside files and folders the host does not let it read. Python catches those
// errors or reports them; the port answers the same or hands over cleanly, never as a failure.
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { snapshotAttempts } from "../ledger/audit-snapshots.ts";
import { root0 } from "../ledger/harness.process.test.ts";
import { holdLockDb } from "../shared/lock-db.ts";
import { Deferral } from "../shared/result.ts";
import {
  answers,
  APP,
  defers,
  DONE,
  ledger,
  QUIET,
  snapshot,
  type Case,
  type Host,
} from "./report-harness.process.test.ts";

const SUFFIX = Buffer.from(".threads.json");
const PLANS = "unreadable plans folder";
const UNLISTED = "the ledger folder cannot be listed";
const REFUSED = "action: pass an existing checkout with --repo-dir\n";
const at = (path: string): string[] => [...APP, "--repo-dir", path];
const UPSTREAM = "--claim one --upstream https://github.com/t/s/issues/1 --target-repo t/s".split(
  " ",
);

const loop = (path: string): void => symlinkSync(path, path);
const closed = (path: string): void => chmodSync(path, 0);
/** A closed folder `name` with a folder `inside` in it. */
const closedFolder = (name: string): void => {
  mkdirSync(join(name, "inside"), { recursive: true });
  closed(name);
};
const inWork = (make: (path: string) => void): Host => ({
  ...ledger(DONE),
  setup: ({ work }) => make(join(work, "given")),
});
const plans = (make: (path: string) => void): Host => ({
  ...ledger(DONE),
  setup: ({ home }) => make(join(home, "plans")),
});
/** `make` puts something in place of one snapshot; the one beside it is read. */
const besideSnapshot = (make: (path: string) => void): Host =>
  plans((dir) => {
    mkdirSync(dir);
    writeFileSync(join(dir, "road.threads.json"), snapshot({}));
    make(join(dir, "other.threads.json"));
  });
const READ = "ledger: 1 delegation(s) without a select\n  road: #5 (implementer)\n";

// Mode bits close nothing for root.
const notRoot = (cases: Case[]): Case[] => (root0 ? [] : cases);

await answers([
  ["a --repo-dir that links to itself", at("given"), inWork(loop), REFUSED],
  ["a --repo-dir below a link to itself", at("given/inside"), inWork(loop), REFUSED],
  ["a --repo-dir with too long a name", at("x".repeat(300)), ledger(DONE), REFUSED],
  ["a --repo-dir below a file", at("given/x"), inWork((path) => writeFileSync(path, "")), REFUSED],
  ["a --repo-dir that is a file", at("given"), inWork((path) => writeFileSync(path, "")), REFUSED],
  ["a folder named as a snapshot", APP, besideSnapshot((path) => mkdirSync(path)), READ],
  ["a snapshot that links to itself", APP, besideSnapshot(loop), READ],
  ["a dangling snapshot", APP, besideSnapshot((path) => symlinkSync("gone", path)), READ],
  ["a dangling plans folder", APP, plans((path) => symlinkSync("gone", path)), QUIET],
  ...notRoot([
    ["a --repo-dir below a closed folder", at("given/inside"), inWork(closedFolder), REFUSED],
    [
      "a closed snapshot",
      APP,
      besideSnapshot((path) => {
        writeFileSync(path, snapshot({}));
        closed(path);
      }),
      READ,
    ],
    [
      "a plans folder that lists but does not open",
      APP,
      plans((path) => {
        mkdirSync(path);
        writeFileSync(join(path, "road.threads.json"), snapshot({}));
        chmodSync(path, 0o400);
      }),
      QUIET,
    ],
  ]),
]);

await defers([
  ["a file as the plans folder", APP, plans((path) => writeFileSync(path, "")), PLANS],
  ["a plans folder that links to itself", APP, plans(loop), PLANS],
  ...notRoot([
    ["a closed plans folder", APP, plans(closedFolder), PLANS],
    ...[0o300, 0o100].map((mode): Case => [
      `an unlisted ledger folder, mode ${mode.toString(8)}`,
      APP,
      {
        ...ledger(DONE),
        setup: ({ home }) => {
          holdLockDb(join(home, "ledger.jsonl.write.lock.sqlite")).release();
          chmodSync(home, mode);
        },
      },
      UNLISTED,
    ]),
    [
      "an unlisted ledger folder on the way upstream",
      [...APP, ...UPSTREAM],
      { ...ledger(DONE), setup: ({ home }) => chmodSync(home, 0o300) },
      "assets directory unreadable",
    ],
  ]),
]);

// The harness lists a host by text names, so this one reads the plans folder alone.
await test("a snapshot name that is not UTF-8 keeps its own reason", () => {
  const dir = mkdtempSync(join(tmpdir(), "retro-plans-"));
  try {
    writeFileSync(Buffer.concat([Buffer.from(`${dir}/`), Buffer.from([0xff]), SUFFIX]), "{}");
    const read = () => snapshotAttempts(dir, new Set(), String, () => undefined);
    assert.throws(read, new Deferral("non-UTF-8 snapshot name"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
