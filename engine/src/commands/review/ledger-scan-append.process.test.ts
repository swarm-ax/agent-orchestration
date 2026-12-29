// What a scan makes of a ledger that another command writes to while the scan reads it.
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import fs, {
  appendFileSync,
  closeSync,
  linkSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { deferralReason } from "../shared/result.ts";
import {
  createInvalidates,
  createLedgerRecorder,
  DEFAULT_TAIL_MAX_BYTES,
  type LedgerRecorder,
} from "./entry-e1.ts";

const pull = "github.com/acme/orchard#7";
const invalidates = createInvalidates({ targetRepos: ["orchard"], targetRefs: [pull] });
const line = (row: Record<string, unknown>): string => `${JSON.stringify(row)}\n`;
const usage = line({ event: "usage", repo: "other", ref: "#99" });
const own = (event: string, extra: Record<string, unknown> = {}): string =>
  line({ event, repo: "orchard", ref: pull, ...extra });

type When = "first chunk" | "end of file";
type Files = { ledger: string; archive: string; dir: string };

/** Scans with `change` made at one point of the read. Returns the bytes read or the defer reason. */
function scan(
  at: Files,
  when: When,
  change: () => void,
  recorder: LedgerRecorder = createLedgerRecorder(),
): { text: string } | { reason: string } {
  try {
    const text = recorder.scanLedger(at.ledger, (view) => {
      const chunks: Buffer[] = [];
      for (const chunk of view.readActiveChunks()) {
        chunks.push(chunk);
        if (when === "first chunk" && chunks.length === 1) change();
      }
      if (when === "end of file") change();
      return Buffer.concat(chunks).toString("utf8");
    });
    return { text };
  } catch (error) {
    const reason = deferralReason(error);
    if (reason === undefined) throw error;
    return { reason };
  }
}

function withLedger(content: string, run: (at: Files) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "ledger-scan-append-"));
  const ledger = join(dir, "ledger.jsonl");
  const archive = `${ledger}.archive-0000000000000001`;
  try {
    writeFileSync(archive, usage);
    writeFileSync(ledger, content);
    run({ ledger, archive, dir });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const small = usage + own("select");
const large = usage.repeat(6_000);
const points: readonly When[] = ["first chunk", "end of file"];

for (const when of points)
  for (const [size, content] of [
    ["small", small],
    ["several chunks", large],
  ] as const) {
    void test(`irrelevant rows appended at ${when}, ${size}: the scan keeps the opening bytes`, () => {
      withLedger(content, (at) => {
        const recorder = createLedgerRecorder();
        const got = scan(at, when, () => appendFileSync(at.ledger, usage + usage), recorder);
        assert.deepEqual(got, { text: content });
        assert.equal(recorder.verify({ invalidates }), true);
      });
    });

    for (const [name, row] of [
      ["same ref round", own("review-round", { run_id: "r" })],
      ["same ref select", own("select")],
      ["same ref receipt", own("dispatch-check")],
      ["hold", own("dispatch-hold")],
      ["instance hold", line({ event: "instance-hold", instance: "claude" })],
      ["pause", line({ event: "plan", paused: true })],
      ["final-review slot", own("select-receipt", { final_review: true })],
      ["review cap", own("review-cap", { decision: "final-review" })],
      ["unknown event", line({ event: "future", repo: "other" })],
    ] as const)
      void test(`${name} appended at ${when}, ${size}: verify refuses it`, () => {
        withLedger(content, (at) => {
          const recorder = createLedgerRecorder();
          const got = scan(at, when, () => appendFileSync(at.ledger, usage + row), recorder);
          assert.deepEqual(got, { text: content });
          assert.equal(recorder.verify({ invalidates }), false);
        });
      });
  }

const rewrite = (path: string, position: number, text: string) => {
  const fd = openSync(path, "r+");
  try {
    writeSync(fd, Buffer.from(text), 0, Buffer.byteLength(text), position);
  } finally {
    closeSync(fd);
  }
};
const CHANGED = "ledger changed";
const LAYOUT = "ledger layout changed during scan";
type Abort = [name: string, change: (at: Files) => void, reason: string];
const aborts: Abort[] = [
  ["torn row", (at) => appendFileSync(at.ledger, usage.slice(0, -1)), CHANGED],
  ["whole row then torn row", (at) => appendFileSync(at.ledger, usage + '{"eve'), CHANGED],
  ["truncated JSON row", (at) => appendFileSync(at.ledger, '{"event":"usa\n'), CHANGED],
  [
    "invalid UTF-8",
    (at) => appendFileSync(at.ledger, Buffer.from([0x7b, 0xff, 0x7d, 0x0a])),
    CHANGED,
  ],
  [
    "more than the tail bound",
    (at) => appendFileSync(at.ledger, usage.repeat(DEFAULT_TAIL_MAX_BYTES / usage.length + 1)),
    CHANGED,
  ],
  ["truncation", (at) => truncateSync(at.ledger, 10), CHANGED],
  [
    "truncation and regrowth past the opening size",
    (at) => {
      const old = readFileSync(at.ledger, "utf8");
      truncateSync(at.ledger, 0);
      appendFileSync(at.ledger, own("review-round") + old);
    },
    CHANGED,
  ],
  [
    "rewritten prefix hidden by an append",
    (at) => {
      rewrite(at.ledger, 2, "EVENT");
      appendFileSync(at.ledger, usage);
    },
    CHANGED,
  ],
  [
    "new inode with the same bytes and one more row",
    (at) => {
      const next = join(at.dir, "next");
      writeFileSync(next, readFileSync(at.ledger, "utf8") + usage);
      renameSync(next, at.ledger);
    },
    CHANGED,
  ],
  [
    "append, then a new inode",
    (at) => {
      const next = join(at.dir, "next");
      appendFileSync(at.ledger, usage);
      writeFileSync(next, readFileSync(at.ledger));
      renameSync(next, at.ledger);
    },
    LAYOUT,
  ],
  [
    "append, then a symlink to the same file",
    (at) => {
      appendFileSync(at.ledger, usage);
      renameSync(at.ledger, join(at.dir, "moved"));
      symlinkSync(join(at.dir, "moved"), at.ledger);
    },
    LAYOUT,
  ],
  [
    "append, then removal",
    (at) => {
      appendFileSync(at.ledger, usage);
      unlinkSync(at.ledger);
    },
    LAYOUT,
  ],
  [
    "append, then rotation",
    (at) => {
      appendFileSync(at.ledger, usage);
      renameSync(at.ledger, `${at.ledger}.archive-0000000000000002`);
      writeFileSync(at.ledger, "");
    },
    LAYOUT,
  ],
  [
    "append and a new archive",
    (at) => {
      appendFileSync(at.ledger, usage);
      writeFileSync(`${at.ledger}.archive-0000000000000002`, usage);
    },
    LAYOUT,
  ],
  [
    "append and an archive removed",
    (at) => {
      appendFileSync(at.ledger, usage);
      unlinkSync(at.archive);
    },
    LAYOUT,
  ],
  [
    "append and an archive touched",
    (at) => {
      appendFileSync(at.ledger, usage);
      utimesSync(at.archive, 1, 1);
    },
    LAYOUT,
  ],
];
for (const when of points)
  for (const [name, change, reason] of aborts)
    void test(`${name} at ${when} aborts the scan`, () => {
      withLedger(small, (at) => {
        const recorder = createLedgerRecorder();
        assert.deepEqual(
          scan(at, when, () => change(at), recorder),
          { reason },
        );
        assert.equal(recorder.verify({ invalidates }), false);
      });
    });

void test("an append to a ledger that opened without its last newline aborts", () => {
  withLedger(usage.slice(0, -1), (at) => {
    const got = scan(at, "end of file", () => appendFileSync(at.ledger, "\n" + usage));
    assert.deepEqual(got, { reason: CHANGED });
  });
});

void test("rows appended to an empty ledger are left to verify", () => {
  for (const [row, fresh] of [
    [usage, true],
    [own("review-cap"), false],
  ] as const)
    withLedger("", (at) => {
      const recorder = createLedgerRecorder();
      const got = scan(at, "end of file", () => appendFileSync(at.ledger, row), recorder);
      assert.deepEqual(got, { text: "" });
      assert.equal(recorder.verify({ invalidates }), fresh);
    });
});

void test("an append past the hash bound aborts instead of trusting an unread prefix", () => {
  withLedger(small, (at) => {
    const recorder = createLedgerRecorder({ maxHashBytes: 8 });
    const got = scan(at, "end of file", () => appendFileSync(at.ledger, usage), recorder);
    assert.deepEqual(got, { reason: CHANGED });
  });
});

/** Runs `run` with one `fs` function replaced for every importer. */
function patched<K extends "readdirSync" | "readSync" | "lstatSync" | "fstatSync">(
  name: K,
  make: (real: (typeof fs)[K]) => (typeof fs)[K],
  run: () => void,
): void {
  const real = fs[name];
  fs[name] = make(real);
  syncBuiltinESMExports();
  try {
    run();
  } finally {
    fs[name] = real;
    syncBuiltinESMExports();
  }
}

void test("rows appended between the open and the first listing leave the scan running", () => {
  for (const [row, fresh] of [
    [usage, true],
    [own("review-cap"), false],
  ] as const)
    withLedger(small, (at) => {
      const recorder = createLedgerRecorder();
      // The path check lists the folder before the open; the second listing follows it.
      let listings = 0;
      patched(
        "readdirSync",
        (real) =>
          ((...args: Parameters<typeof real>) => {
            if (args[0] === at.dir && ++listings === 2) appendFileSync(at.ledger, row);
            return real(...args);
          }) as typeof real,
        () =>
          assert.deepEqual(
            scan(at, "end of file", () => {}, recorder),
            { text: small },
          ),
      );
      assert.ok(listings > 2);
      assert.equal(recorder.verify({ invalidates }), fresh);
    });
});

const wide = line({ event: "usage", pad: "x".repeat(1024 - usage.length) });
const overTwoMiB = wide.repeat(Math.ceil((2 * 1024 * 1024 + 1) / wide.length));
const midWindow = Math.floor((overTwoMiB.length - 4096) / 2);

void test("verify of a prefix over 2 MiB streams the whole active prefix and appended tail", () => {
  withLedger(overTwoMiB, (at) => {
    const recorder = createLedgerRecorder();
    scan(at, "end of file", () => {}, recorder);
    appendFileSync(at.ledger, usage);
    let bytes = 0;
    let maxRead = 0;
    patched(
      "readSync",
      (real) =>
        ((...args: Parameters<typeof real>) => {
          const n = real(...args);
          bytes += n;
          if (n > maxRead) maxRead = n;
          return n;
        }) as typeof real,
      () => assert.equal(recorder.verify({ invalidates }), true),
    );
    // The archive is fresh, so its content is read as well.
    assert.equal(bytes, overTwoMiB.length + 2 * usage.length);
    assert.ok(maxRead <= 64 * 1024, `expected bounded chunk reads, got ${maxRead}`);
  });
});

void test("over 2 MiB, a racy same-size rewrite outside the old sampled windows is rejected", () => {
  withLedger(overTwoMiB, (at) => {
    const openStat = fs.lstatSync(at.ledger, { bigint: true });
    const recorder = createLedgerRecorder();
    scan(at, "end of file", () => {}, recorder);
    rewrite(at.ledger, 4096 + 100, "Z");
    const keepStat = <T extends typeof fs.lstatSync | typeof fs.fstatSync>(real: T): T =>
      ((...args: unknown[]) => {
        const st = (real as (...a: unknown[]) => fs.BigIntStats | fs.Stats)(...args);
        if (typeof st.ino === "bigint" && st.ino === openStat.ino) return openStat;
        return st;
      }) as T;
    patched("lstatSync", keepStat, () =>
      patched("fstatSync", keepStat, () => assert.equal(recorder.verify({ invalidates }), false)),
    );
  });
});

for (const [name, change, fresh] of [
  ["an irrelevant row", (at) => appendFileSync(at.ledger, usage), true],
  ["a review cap", (at) => appendFileSync(at.ledger, own("review-cap")), false],
  ["a torn row", (at) => appendFileSync(at.ledger, usage.slice(0, -1)), false],
  [
    "a second link to the file",
    (at) => {
      appendFileSync(at.ledger, usage);
      linkSync(at.ledger, join(at.dir, "second"));
    },
    false,
  ],
  ["truncation", (at) => truncateSync(at.ledger, overTwoMiB.length - wide.length), false],
  [
    "a same-size rewrite outside the old sampled windows",
    (at) => rewrite(at.ledger, 4096 + 100, "Z"),
    false,
  ],
  [
    "inode replacement with identical bytes",
    (at) => {
      const next = join(at.dir, "next");
      writeFileSync(next, overTwoMiB);
      renameSync(next, at.ledger);
    },
    false,
  ],
  [
    "inode replacement with an appended row",
    (at) => {
      const next = join(at.dir, "next");
      writeFileSync(next, overTwoMiB + usage);
      renameSync(next, at.ledger);
    },
    false,
  ],
  ...[0, 4096 + 100, midWindow, midWindow + 4096 + 100, overTwoMiB.length - 4096].map(
    (position): [string, (at: Files) => void, boolean] => [
      `an append over a prefix rewritten at ${position}`,
      (at) => {
        rewrite(at.ledger, position + 100, "Z");
        appendFileSync(at.ledger, usage);
      },
      false,
    ],
  ),
] as [string, (at: Files) => void, boolean][])
  void test(`over 2 MiB, ${name} after the scan: verify is ${fresh}`, () => {
    withLedger(overTwoMiB, (at) => {
      const recorder = createLedgerRecorder();
      scan(at, "end of file", () => {}, recorder);
      change(at);
      assert.equal(recorder.verify({ invalidates }), fresh);
    });
  });
