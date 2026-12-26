import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import {
  appendFileSync,
  chmodSync,
  closeSync,
  ftruncateSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { deferralReason } from "../shared/result.ts";
import {
  captureLedgerRevision,
  createInvalidates,
  createLedgerRecorder,
  DEFAULT_TAIL_MAX_BYTES,
  INVALID_STAMP,
  sameStamp,
  segmentStamp,
  type LedgerRecorder,
  type LedgerScan,
} from "./entry-e1.ts";

function withDir(run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "ao-rj-ledger-"));
  try {
    run(dir);
  } finally {
    try {
      chmodSync(dir, 0o700);
    } catch {
      // ignore if removed
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

function drain(view: LedgerScan): Buffer {
  const chunks: Buffer[] = [];
  for (const chunk of view.readActiveChunks()) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

function assertDefers(fn: () => unknown): void {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  assert.notEqual(deferralReason(caught), undefined, `expected deferral, got: ${String(caught)}`);
}

const inv = createInvalidates({
  targetRepos: ["orchard"],
  targetRefs: ["github.com/acme/orchard#7"],
});
const jsonLine = (row: Record<string, unknown>): string => `${JSON.stringify(row)}\n`;
const provenRound = (at: number): Record<string, unknown> => ({
  event: "review-round",
  ts: `2026-03-01T1${at}:00:00+00:00`,
  repo: "orchard",
  ref: "github.com/acme/orchard#7",
  run_id: `run-${at}0`,
  ref_identity: {
    version: 1,
    authority: "github.com",
    repo_path: "acme/orchard",
    kind: "pr",
    item_id: "7",
    proof: { fetch: "github.com/acme/orchard" },
  },
  round: at + 1,
  outcome: "findings",
});

function scanAll(r: LedgerRecorder, ledger: string, during?: () => void): Buffer {
  return r.scanLedger(ledger, (view) => {
    const buf = drain(view);
    during?.();
    return buf;
  });
}

function truncAt(path: string, len: number): void {
  const fd = openSync(path, "r+");
  try {
    ftruncateSync(fd, len);
  } finally {
    closeSync(fd);
  }
}

void test("L1: truncate to 0 at P1, P2 (+append), P3 fails closed", () => {
  withDir((dir) => {
    const ledger = join(dir, "ledger.jsonl");
    const row = '{"event":"usage","n":1}\n';

    writeFileSync(ledger, row);
    assertDefers(() => scanAll(createLedgerRecorder(), ledger, () => truncAt(ledger, 0)));

    for (const tail of ["", '{"event":"usage","n":2}\n']) {
      writeFileSync(ledger, row);
      const r2 = createLedgerRecorder();
      scanAll(r2, ledger);
      truncAt(ledger, 0);
      if (tail !== "") appendFileSync(ledger, tail);
      assert.equal(r2.verify({ invalidates: inv }), false);
    }

    writeFileSync(ledger, row);
    const r3 = createLedgerRecorder();
    scanAll(r3, ledger);
    assert.equal(
      r3.verify({ invalidates: inv, beforeLedgerOpen: () => truncAt(ledger, 0) }),
      false,
    );
  });
});

void test("L2 & L3: partial truncate and truncate+regrow same inode at P1, P2, P3", () => {
  withDir((dir) => {
    const ledger = join(dir, "ledger.jsonl");
    const initial = '{"event":"usage","pad":"1234567890"}\n{"event":"usage","pad":"abcdefghij"}\n';

    writeFileSync(ledger, initial);
    assertDefers(() => scanAll(createLedgerRecorder(), ledger, () => truncAt(ledger, 10)));
    writeFileSync(ledger, initial);
    const r2 = createLedgerRecorder();
    scanAll(r2, ledger);
    truncAt(ledger, 10);
    assert.equal(r2.verify({ invalidates: inv }), false);
    writeFileSync(ledger, initial);
    const r2p3 = createLedgerRecorder();
    scanAll(r2p3, ledger);
    assert.equal(
      r2p3.verify({ invalidates: inv, beforeLedgerOpen: () => truncAt(ledger, 10) }),
      false,
    );

    const regrow = () => {
      const fd = openSync(ledger, "r+");
      try {
        ftruncateSync(fd, 0);
        const bigger = Buffer.from(
          '{"event":"usage","pad":"xxxxxxxxxx"}\n{"event":"usage","pad":"yyyyyyyyyyyyyyyy"}\n',
        );
        writeSync(fd, bigger, 0, bigger.length, 0);
      } finally {
        closeSync(fd);
      }
    };
    writeFileSync(ledger, initial);
    assertDefers(() => scanAll(createLedgerRecorder(), ledger, regrow));
    writeFileSync(ledger, initial);
    const ino = statSync(ledger, { bigint: true }).ino;
    const r3 = createLedgerRecorder();
    scanAll(r3, ledger);
    regrow();
    assert.equal(statSync(ledger, { bigint: true }).ino, ino);
    assert.equal(r3.verify({ invalidates: inv }), false);
    writeFileSync(ledger, initial);
    const r3p3 = createLedgerRecorder();
    scanAll(r3p3, ledger);
    assert.equal(r3p3.verify({ invalidates: inv, beforeLedgerOpen: regrow }), false);
  });
});

void test("L4 & L5: same-inode same-size rewrite (>256 KiB, +2.5 s, racy/utimes) at P1, P2, P3", () => {
  withDir((dir) => {
    const ledger = join(dir, "ledger.jsonl");
    const rowA = '{"event":"usage","repo":"other","ref":"#99","pad":"aaaaaaaaaaaaaaaaaaaaaaaaa"}\n';
    const rowB = '{"event":"review-round","repo":"orchard","ref":"#7","pad":"bbbbbbbbbbbbbbbbb"}\n';
    assert.equal(Buffer.byteLength(rowA), Buffer.byteLength(rowB));
    const big = rowA.repeat(4_000);
    assert.ok(Buffer.byteLength(big) > DEFAULT_TAIL_MAX_BYTES);

    const pwriteMid = () => {
      const fd = openSync(ledger, "r+");
      try {
        const b = Buffer.from(rowB, "utf8");
        writeSync(fd, b, 0, b.length, Buffer.byteLength(rowA) * 2_000);
      } finally {
        closeSync(fd);
      }
    };

    writeFileSync(ledger, big);
    assertDefers(() => scanAll(createLedgerRecorder(), ledger, pwriteMid));

    writeFileSync(ledger, big);
    const r4 = createLedgerRecorder();
    scanAll(r4, ledger);
    pwriteMid();
    assert.equal(r4.verify({ invalidates: inv }), false);
    const origNow = Date.now;
    Date.now = () => origNow() + 2_500;
    try {
      assert.equal(r4.verify({ invalidates: inv }), false);
    } finally {
      Date.now = origNow;
    }

    writeFileSync(ledger, big);
    const r4p3 = createLedgerRecorder();
    scanAll(r4p3, ledger);
    assert.equal(r4p3.verify({ invalidates: inv, beforeLedgerOpen: pwriteMid }), false);

    for (const content of [rowA, big]) {
      writeFileSync(ledger, content);
      const st0 = statSync(ledger);
      const r5 = createLedgerRecorder();
      scanAll(r5, ledger);
      const fd = openSync(ledger, "r+");
      writeSync(fd, Buffer.from(rowB, "utf8"), 0, Buffer.byteLength(rowB), 0);
      closeSync(fd);
      utimesSync(ledger, st0.atime, st0.mtime);
      assert.equal(r5.verify({ invalidates: inv }), false);
    }
  });
});

void test("L6: same-inode prefix rewrite + append usage (>256 KiB, +2.5 s, d69ff6cd3 fixture)", () => {
  withDir((dir) => {
    const ledger = join(dir, "ledger.jsonl");
    const rounds = [0, 1, 2].map((i) => jsonLine(provenRound(i))).join("");
    const pad = jsonLine({
      event: "usage",
      x: " ".repeat(rounds.length - jsonLine({ event: "usage", x: "" }).length),
    });
    const filler =
      '{"event":"usage","pad":"01234567890123456789012345678901234567890123456789"}\n'.repeat(
        4_000,
      );
    writeFileSync(ledger, pad + filler);
    const ino = statSync(ledger, { bigint: true }).ino;
    const r = createLedgerRecorder();
    scanAll(r, ledger);

    const fd = openSync(ledger, "r+");
    writeSync(fd, Buffer.from(rounds, "utf8"), 0, Buffer.byteLength(rounds), 0);
    closeSync(fd);
    appendFileSync(ledger, jsonLine({ event: "usage" }));
    assert.equal(statSync(ledger, { bigint: true }).ino, ino);

    const origNow = Date.now;
    Date.now = () => origNow() + 2_500;
    try {
      assert.equal(r.verify({ invalidates: inv }), false);
    } finally {
      Date.now = origNow;
    }
  });
});

void test("L7 & L8: atomic rename replacement and rotation at P1, P2, P3", () => {
  withDir((dir) => {
    const ledger = join(dir, "ledger.jsonl");
    const row = '{"event":"usage"}\n';
    const swap = () => {
      const tmp = join(dir, "tmp.jsonl");
      writeFileSync(tmp, row);
      renameSync(tmp, ledger);
    };
    writeFileSync(ledger, row);
    assertDefers(() => scanAll(createLedgerRecorder(), ledger, swap));
    writeFileSync(ledger, row);
    const r7 = createLedgerRecorder();
    scanAll(r7, ledger);
    swap();
    assert.equal(r7.verify({ invalidates: inv }), false);
    writeFileSync(ledger, row);
    const r7p3 = createLedgerRecorder();
    scanAll(r7p3, ledger);
    assert.equal(r7p3.verify({ invalidates: inv, beforeLedgerOpen: swap }), false);

    const arch = `${ledger}.archive-0000000000000001`;
    const rotate = () => {
      renameSync(ledger, arch);
      writeFileSync(ledger, row);
    };
    writeFileSync(ledger, row);
    assertDefers(() => scanAll(createLedgerRecorder(), ledger, rotate));
    rmSync(arch, { force: true });
    writeFileSync(ledger, row);
    const r8 = createLedgerRecorder();
    scanAll(r8, ledger);
    rotate();
    assert.equal(r8.verify({ invalidates: inv }), false);
    rmSync(arch, { force: true });
    writeFileSync(ledger, row);
    const r8p3 = createLedgerRecorder();
    scanAll(r8p3, ledger);
    assert.equal(r8p3.verify({ invalidates: inv, beforeLedgerOpen: rotate }), false);
  });
});

void test("L9, L10, L11, L12, L13: disappear, chmod 0, appear (0 or rows), missingParent", () => {
  withDir((dir) => {
    const ledger = join(dir, "ledger.jsonl");
    for (const initial of ['{"event":"usage"}\n', ""]) {
      writeFileSync(ledger, initial);
      assertDefers(() => scanAll(createLedgerRecorder(), ledger, () => unlinkSync(ledger)));
      writeFileSync(ledger, initial);
      const r = createLedgerRecorder();
      scanAll(r, ledger);
      unlinkSync(ledger);
      assert.equal(r.verify({ invalidates: inv }), false);
    }
    writeFileSync(ledger, '{"event":"usage"}\n');
    const r9p3 = createLedgerRecorder();
    scanAll(r9p3, ledger);
    assert.equal(
      r9p3.verify({ invalidates: inv, beforeLedgerOpen: () => unlinkSync(ledger) }),
      false,
    );

    const sub = join(dir, "locked");
    mkdirSync(sub);
    const subLedger = join(sub, "ledger.jsonl");
    writeFileSync(subLedger, '{"event":"usage"}\n');
    const r10 = createLedgerRecorder();
    scanAll(r10, subLedger);
    chmodSync(sub, 0o000);
    try {
      assert.deepEqual(captureLedgerRevision(subLedger), [[subLedger, INVALID_STAMP]]);
      assert.equal(r10.verify({ invalidates: inv }), false);
    } finally {
      chmodSync(sub, 0o700);
    }

    for (const created of ["", '{"event":"usage"}\n', jsonLine(provenRound(0))]) {
      rmSync(ledger, { force: true });
      const r = createLedgerRecorder();
      scanAll(r, ledger);
      writeFileSync(ledger, created);
      assert.equal(r.verify({ invalidates: inv }), false);
    }

    const nested = join(dir, "no-such", "deep", "ledger.jsonl");
    const r13 = createLedgerRecorder();
    scanAll(r13, nested);
    assert.equal(r13.verify({ invalidates: inv }), true);
    mkdirSync(join(dir, "no-such"));
    assert.equal(r13.verify({ invalidates: inv }), false);
  });
});

void test("L14, L15, L16, L17: relevant, malformed/boundary, valid append, >maxHashBytes", () => {
  withDir((dir) => {
    const ledger = join(dir, "ledger.jsonl");
    const base = '{"event":"usage"}\r\n';

    for (const row of [
      jsonLine(provenRound(0)).replace("\n", "\r\n"),
      '{"event":"select-receipt","repo":"orchard","ref":"github.com/acme/orchard#7"}\n',
      '{"event":"review-cap","repo":"orchard","ref":"github.com/acme/orchard#7"}\n',
      '{"event":"identity-correction","repo":"orchard"}\n',
      '{"event":"unknown-future-event","repo":"other"}\n',
    ]) {
      writeFileSync(ledger, base);
      const r = createLedgerRecorder();
      scanAll(r, ledger);
      appendFileSync(ledger, row);
      assert.equal(r.verify({ invalidates: inv }), false, row);
    }

    const deep = `${"{".repeat(205)}${"}".repeat(205)}\n`;
    const bigIntLine = `{"event":"usage","n":${"9".repeat(4301)}}\n`;
    for (const bad of [
      Buffer.from('{"event":"usage"}'),
      Buffer.from('{"event":"usage"}\r'),
      Buffer.from('{"event":\r"usage"}\r\n'),
      Buffer.from('\ufeff{"event":"usage"}\r\n'),
      Buffer.from([0x7b, 0xff, 0x7d, 0x0a]),
      Buffer.from('{"event":"usage","event":"usage"}\n'),
      Buffer.from(deep),
      Buffer.from("[1,2,3]\n"),
      Buffer.from("123\n"),
      Buffer.from(bigIntLine),
      Buffer.from('{"event":"usage","s":"a\\u0000b"}\n'),
      Buffer.from(`${'{"event":"usage","p":"'}${"x".repeat(DEFAULT_TAIL_MAX_BYTES + 16)}"}\n`),
    ]) {
      writeFileSync(ledger, base);
      const r = createLedgerRecorder();
      scanAll(r, ledger);
      appendFileSync(ledger, bad);
      assert.equal(r.verify({ invalidates: inv }), false);
    }
    writeFileSync(ledger, '{"event":"usage"}');
    const rNoNl = createLedgerRecorder();
    scanAll(rNoNl, ledger);
    appendFileSync(ledger, '\n{"event":"usage"}\n');
    assert.equal(rNoNl.verify({ invalidates: inv }), false);

    for (const prefix of [base, base.repeat(16_000)]) {
      writeFileSync(ledger, prefix);
      const rOk = createLedgerRecorder();
      scanAll(rOk, ledger);
      appendFileSync(
        ledger,
        '{"event":"usage"}\r\n\r\n{"event":"review-round","repo":"other","ref":"#99"}\n',
      );
      assert.equal(rOk.verify({ invalidates: inv }), true);
    }

    writeFileSync(ledger, base.repeat(10));
    const rCap = createLedgerRecorder();
    scanAll(rCap, ledger);
    appendFileSync(ledger, base);
    assert.equal(rCap.verify({ invalidates: inv, maxHashBytes: 32 }), false);
  });
});

void test("L18 & L21(a,c): symlinks, racy archive, side files, double scan, undrained stream", () => {
  withDir((dir) => {
    const [dirA, dirB] = [join(dir, "a"), join(dir, "b")];
    mkdirSync(dirA);
    mkdirSync(dirB);
    const [ledgerA, ledgerB] = [join(dirA, "ledger.jsonl"), join(dirB, "ledger.jsonl")];
    writeFileSync(ledgerA, '{"event":"usage"}\n');
    writeFileSync(ledgerB, '{"event":"usage"}\n');

    const rA = createLedgerRecorder();
    scanAll(rA, ledgerA);
    unlinkSync(ledgerA);
    symlinkSync(ledgerB, ledgerA);
    assert.deepEqual(segmentStamp(ledgerA), INVALID_STAMP);
    assert.equal(rA.verify({ invalidates: inv }), false);
    unlinkSync(ledgerA);
    writeFileSync(ledgerA, '{"event":"usage"}\n');

    const active = join(dir, "active");
    symlinkSync(dirA, active);
    const viaLink = join(active, "ledger.jsonl");
    const rB = createLedgerRecorder();
    scanAll(rB, viaLink);
    unlinkSync(active);
    symlinkSync(dirB, active);
    assert.equal(rB.verify({ invalidates: inv }), false);
    unlinkSync(active);

    const arch1 = `${ledgerA}.archive-0000000000000001`;
    const target = join(dir, "arch-target.jsonl");
    const [archRow1, archRow2] = [
      '{"event":"usage","a":"1111"}\n',
      '{"event":"usage","a":"2222"}\n',
    ];
    writeFileSync(arch1, archRow1);
    writeFileSync(target, archRow1);
    const rC = createLedgerRecorder();
    scanAll(rC, ledgerA);
    unlinkSync(arch1);
    symlinkSync(target, arch1);
    assert.deepEqual(segmentStamp(arch1), INVALID_STAMP);
    assert.equal(rC.verify({ invalidates: inv }), false);

    unlinkSync(arch1);
    writeFileSync(arch1, archRow1);
    const stArch = statSync(arch1);
    const rD = createLedgerRecorder();
    scanAll(rD, ledgerA);
    const fd = openSync(arch1, "r+");
    writeSync(fd, Buffer.from(archRow2, "utf8"), 0, Buffer.byteLength(archRow2), 0);
    closeSync(fd);
    utimesSync(arch1, stArch.atime, stArch.mtime);
    assert.equal(rD.verify({ invalidates: inv }), false);

    for (const suffix of [".archive-0000000000000002", ".rollup-001", ".order", ".usage.jsonl"]) {
      const rE = createLedgerRecorder();
      scanAll(rE, ledgerA);
      const side = ledgerA + suffix;
      writeFileSync(side, "");
      assert.equal(rE.verify({ invalidates: inv }), false, suffix);
      unlinkSync(side);
    }

    // L21(a,c): double scanLedger, post-verify scanLedger, and undrained stream defer.
    const rDup = createLedgerRecorder();
    scanAll(rDup, ledgerA);
    assertDefers(() => rDup.scanLedger(ledgerA, () => undefined));
    assert.equal(rDup.verify({ invalidates: inv }), false);
    assertDefers(() => rDup.scanLedger(ledgerB, () => undefined));
    assertDefers(() => createLedgerRecorder().scanLedger(ledgerA, () => "stopped-early"));

    // A re-entered or failed scan leaves nothing to vouch for, even if the caller swallows it.
    const rNested = createLedgerRecorder();
    rNested.scanLedger(ledgerA, (view) => {
      assertDefers(() => rNested.scanLedger(ledgerB, () => undefined));
      return [...view.readActiveChunks()].length;
    });
    assert.equal(rNested.verify({ invalidates: inv }), false);
    const rFailed = createLedgerRecorder();
    assertDefers(() => rFailed.scanLedger(ledgerA, () => "stopped-early"));
    assert.equal(rFailed.verify({ invalidates: inv }), false);

    // normStamp / sameStamp parity on null, bigint, safe int, negative, float, NaN, Infinity, unsafe int.
    assert.equal(sameStamp(null, null), true);
    assert.equal(sameStamp([1n, 2n, 3n, 4n, 5n], [1, 2, 3, 4, 5]), true);
    assert.equal(sameStamp(INVALID_STAMP, INVALID_STAMP), false);
    for (const bad of [
      [-1, 2, 3, 4, 5],
      [1, 2.5, 3, 4, 5],
      [1, 2, Number.NaN, 4, 5],
      [1, 2, Number.POSITIVE_INFINITY, 4, 5],
      [1, 2, Number.MAX_SAFE_INTEGER + 1, 4, 5],
    ] as const)
      assert.equal(sameStamp(bad, bad), false);
  });
});
