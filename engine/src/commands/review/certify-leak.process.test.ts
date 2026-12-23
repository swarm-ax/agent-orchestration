// certifyRound over real git and a real store (the #1604 R1 design, B6 review of B4h1): a failure
// names a fixed cause, never git's or SQLite's text (absolute paths, line breaks, ESC, non-UTF-8
// names), and certifies nothing.
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { hermeticRange } from "../../review-pack/hermetic-git.ts";
import { collectMetrics } from "../../review-pack/lineage-section.ts";
import { observeBlobs } from "../../review-pack/observed-blobs.ts";
import { openStateStore } from "../../state-store/entry.ts";
import {
  gitEnv,
  repository,
  reviewRow,
  temp,
} from "../landing/forge/merged-lineage-harness.process.test.ts";
import type { Checkout } from "../landing/forge/merged-lineage-harness.process.test.ts";
import { certifyRound } from "./entry.ts";
import type { Certification, CertifyPorts, LineageWriter, Row } from "./entry.ts";

const REPAIR =
  "the round stands and its blobs stay uncertified; check or rebuild the state store, and a later clean round certifies them";

/** The warning names exactly `cause`: no temp path, no line break and no control byte. */
function assertWarning(outcome: Certification, cause: string, label = cause): void {
  const message = `certified blobs not recorded (${cause}); ${REPAIR}`;
  assert.deepEqual(outcome, { kind: "warning", message }, label);
  for (let at = 0; at < message.length; at++) {
    const code = message.charCodeAt(at);
    assert.ok(code >= 0x20 && (code < 0x7f || code > 0x9f), `${label}: control at ${at}`);
  }
  assert.ok(!message.includes(temp), label);
}

/** The production paths of `base...head` at head, as the round certifies them. */
const observe = (cwd: string) => (base: string, head: string) => {
  const range = hermeticRange(base, head, { cwd, env: gitEnv });
  const metrics = collectMetrics(range);
  return metrics === undefined ? undefined : observeBlobs(range, metrics.prodFiles);
};

const certifiedRows = (stateDb: string) => {
  const store = openStateStore(stateDb, { nowMs: 1 });
  try {
    return store.db.prepare("SELECT pr_ref, path FROM certified_blobs").all();
  } finally {
    store.close();
  }
};

function certify(stateDb: string, cwd: string, row: Row, overrides: Partial<CertifyPorts> = {}) {
  const ports: CertifyPorts = {
    writer: (): LineageWriter => ({
      ok: true,
      store: openStateStore(stateDb, { nowMs: 1, busyTimeoutMs: 10 }),
    }),
    observe: observe(cwd),
    nowMs: () => 2,
    ...overrides,
  };
  const input = { repo: String(row.repo), prRef: String(row.ref), outcome: "clean" } as const;
  const options = { max_rounds: 3, stop_on_regression: false, after_cap_blocking: [] };
  return certifyRound({ ...input, row, replayed: false, rows: [[0, row]], options }, ports);
}

type HostileGit = {
  readonly name: string;
  readonly change: (checkout: Checkout) => void;
  readonly after: (cwd: string) => void;
  readonly cause: string;
};
const diffAll = (cwd: string) => {
  mkdirSync(join(cwd, ".git/info"), { recursive: true });
  writeFileSync(join(cwd, ".git/info/attributes"), "* diff\n");
};
const badInclude = (cwd: string) => {
  const bad = join(temp, "certify-bad-include.config");
  writeFileSync(bad, "[[[ not a config\n");
  appendFileSync(join(cwd, ".git/config"), `[include]\n\tpath = ${bad}\n`);
};
const latin1 = ({ cwd }: Checkout) => {
  mkdirSync(join(cwd, "src"), { recursive: true });
  writeFileSync(
    Buffer.concat([Buffer.from(join(cwd, "src/")), Buffer.from([0xe9, 0x2e, 0x74])]),
    "x",
  );
};
const RANGE_FAILED = "the git range failed";
const HOSTILE_GIT: readonly HostileGit[] = [
  {
    name: "include",
    change: ({ write }) => write("src/a.ts", "export const a = 1;\n"),
    after: badInclude,
    cause: RANGE_FAILED,
  },
  {
    name: "newline",
    change: ({ write }) => write("a\nsecond-line.ts", "x\n"),
    after: diffAll,
    cause: RANGE_FAILED,
  },
  {
    name: "escape",
    change: ({ write }) => write("src/\u001b[31m.ts", "x\n"),
    after: diffAll,
    cause: RANGE_FAILED,
  },
  { name: "latin1", change: latin1, after: () => undefined, cause: "a changed path is not UTF-8" },
  { name: "latin1-diff", change: latin1, after: diffAll, cause: RANGE_FAILED },
];

void test("git's absolute paths, newlines, ESC and non-UTF-8 names never reach the warning", () => {
  const stateDb = join(temp, "certify-hostile-git.sqlite");
  openStateStore(stateDb, { nowMs: 1 }).close();
  for (const { name, change, after, cause } of HOSTILE_GIT) {
    const checkout = repository(`certify-git-${name}`);
    checkout.write("README.md", "# r\n");
    const base = checkout.commit("base");
    change(checkout);
    const head = checkout.commit("PR 12");
    after(checkout.cwd);
    assertWarning(certify(stateDb, checkout.cwd, reviewRow("o/r", name, base, head)), cause, name);
  }
  assert.deepEqual(certifiedRows(stateDb), []);
});

void test("a newer, locked or unopenable store names its fixed cause and certifies nothing", () => {
  const { cwd, write, commit } = repository("certify-store-failures");
  write("README.md", "# r\n");
  const base = commit("base");
  write("src/a.ts", "export const a = 1;\n");
  const head = commit("PR 12");
  const row = reviewRow("o/r", "12", base, head);
  const newer = join(temp, "certify-newer.sqlite");
  const locked = join(temp, "certify-locked.sqlite");
  for (const stateDb of [newer, locked]) openStateStore(stateDb, { nowMs: 1 }).close();
  const raw = openStateStore(newer, { nowMs: 1 });
  raw.db.exec("UPDATE meta SET schema_version = 5 WHERE singleton = 1");
  raw.close();
  assertWarning(certify(newer, cwd, row), "the state store has a newer or unknown schema");
  const holder = openStateStore(locked, { nowMs: 1 }).db;
  try {
    holder.exec("BEGIN EXCLUSIVE");
    assertWarning(certify(locked, cwd, row), "the state store is locked", "locked at open");
    holder.exec("ROLLBACK");
    // The lock is taken after the writer opened, so the write itself is refused.
    const lockFirst = (from: string, to: string) => {
      holder.exec("BEGIN EXCLUSIVE");
      return observe(cwd)(from, to);
    };
    const atWrite = certify(locked, cwd, row, { observe: lockFirst });
    assertWarning(atWrite, "the state store is locked", "locked at write");
    holder.exec("ROLLBACK");
  } finally {
    holder.close();
  }
  const directory = join(temp, "certify-store\n\u001b[31m");
  mkdirSync(directory);
  assertWarning(certify(directory, cwd, row), "the state store cannot be opened");
  // The newer store cannot be opened to look, and was never opened to write.
  assert.deepEqual(certifiedRows(locked), []);
});
