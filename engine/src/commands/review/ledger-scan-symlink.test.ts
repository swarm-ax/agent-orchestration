// Symlinked ledger invariants and M1-M3 negative controls for `ledger-scan.ts`.
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import {
  appendFileSync,
  chmodSync,
  closeSync,
  ftruncateSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { deferralReason } from "../shared/result.ts";
import {
  createInvalidates,
  createLedgerRecorder,
  DEFAULT_TAIL_MAX_BYTES,
  type LedgerRecorder,
  type LedgerScan,
} from "./entry-e1.ts";

const pull = "github.com/acme/orchard#7";
const inv = createInvalidates({ targetRepos: ["orchard"], targetRefs: [pull] });
const line = (row: Record<string, unknown>): string => `${JSON.stringify(row)}\n`;
const usage = line({ event: "usage", repo: "other", ref: "#99" });
const own = (event: string, extra: Record<string, unknown> = {}): string =>
  line({ event, repo: "orchard", ref: pull, ...extra });

type Box = { readonly dir: string; readonly dirA: string; readonly dirB: string };

function withBox(run: (box: Box) => void): void {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ao-ledger-symlink-")));
  const dirA = join(dir, "a");
  const dirB = join(dir, "b");
  mkdirSync(dirA);
  mkdirSync(dirB);
  try {
    run({ dir, dirA, dirB });
  } finally {
    for (const p of [dirA, dirB, dir]) {
      try {
        chmodSync(p, 0o700);
      } catch {
        // ignore if removed
      }
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

function drain(view: LedgerScan): Buffer {
  const chunks: Buffer[] = [];
  for (const chunk of view.readActiveChunks()) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

function scanAll(
  recorder: LedgerRecorder,
  ledger: string,
  during?: (view: LedgerScan) => void,
): { real: string; archives: readonly string[]; text: string } {
  return recorder.scanLedger(ledger, (view) => {
    const text = drain(view).toString("utf8");
    during?.(view);
    return { real: view.real, archives: view.archives, text };
  });
}

function assertDefers(fn: () => unknown, reason?: string): void {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  const got = deferralReason(caught);
  assert.notEqual(got, undefined, `expected deferral, got: ${String(caught)}`);
  if (reason !== undefined) assert.equal(got, reason);
}

void test("valid file symlinks (absolute, relative, multi-hop, symlinked parent) resolve to real target and archives", () => {
  withBox(({ dir, dirA, dirB }) => {
    const target = join(dirB, "real.jsonl");
    const arch = `${target}.archive-0000000000000001`;
    const seed = usage + own("select");
    writeFileSync(arch, usage);
    writeFileSync(target, seed);
    // An unrelated archive beside the symlink itself must not be read (matches Python realpath).
    writeFileSync(join(dirA, "abs.jsonl.archive-0000000000000099"), own("review-cap"));

    const absLink = join(dirA, "abs.jsonl");
    symlinkSync(target, absLink);
    const relLink = join(dirA, "rel.jsonl");
    symlinkSync("../b/real.jsonl", relLink);
    const midLink = join(dirA, "mid.jsonl");
    symlinkSync("../b/real.jsonl", midLink);
    const chainLink = join(dirA, "chain.jsonl");
    symlinkSync("mid.jsonl", chainLink);
    const parentLink = join(dir, "dir-link");
    symlinkSync(dirA, parentLink);
    const viaParentAndFile = join(parentLink, "rel.jsonl");

    for (const [label, path] of [
      ["absolute symlink", absLink],
      ["relative symlink", relLink],
      ["multi-hop chain", chainLink],
      ["symlinked parent + relative symlink", viaParentAndFile],
    ] as const) {
      const r = createLedgerRecorder();
      const got = scanAll(r, path);
      assert.equal(got.real, target, label);
      assert.deepEqual(got.archives, [arch], label);
      assert.equal(got.text, seed, label);
      assert.equal(r.verify({ invalidates: inv }), true, label);
    }

    // Scanning both the target and a symlink to it in the same recorder defers as duplicate.
    const rDup = createLedgerRecorder();
    scanAll(rDup, target);
    assertDefers(() => scanAll(rDup, absLink), "ledger already scanned");
    assert.equal(rDup.verify({ invalidates: inv }), false);
  });
});

void test("append through symlink or directly to target: irrelevant passes, relevant/torn/hardlinked fails", () => {
  withBox(({ dirA, dirB }) => {
    const target = join(dirB, "real.jsonl");
    const link = join(dirA, "ledger.jsonl");
    const seed = usage + own("select");
    writeFileSync(target, seed);
    symlinkSync(target, link);

    // Phase 1 (during scan) and Phase 2 (after scan) irrelevant appends via symlink & target.
    for (const writePath of [link, target]) {
      writeFileSync(target, seed);
      const r1 = createLedgerRecorder();
      const got = scanAll(r1, link, () => appendFileSync(writePath, usage));
      assert.equal(got.text, seed);
      assert.equal(r1.verify({ invalidates: inv }), true);

      writeFileSync(target, seed);
      const r2 = createLedgerRecorder();
      scanAll(r2, link);
      appendFileSync(writePath, usage);
      assert.equal(r2.verify({ invalidates: inv }), true);
    }

    // Relevant row appended through symlink at P1 and P2 fails verify.
    for (const phase of ["p1", "p2"] as const) {
      writeFileSync(target, seed);
      const r = createLedgerRecorder();
      scanAll(r, link, phase === "p1" ? () => appendFileSync(link, own("review-cap")) : undefined);
      if (phase === "p2") appendFileSync(link, own("review-cap"));
      assert.equal(r.verify({ invalidates: inv }), false, phase);
    }

    // Torn row appended through symlink fails closed.
    writeFileSync(target, seed);
    assertDefers(() => scanAll(createLedgerRecorder(), link, () => appendFileSync(link, '{"bad')));

    writeFileSync(target, seed);
    const rTorn = createLedgerRecorder();
    scanAll(rTorn, link);
    appendFileSync(link, '{"bad');
    assert.equal(rTorn.verify({ invalidates: inv }), false);

    // Adding a hardlink to target + append fails verify (nlink !== 1).
    writeFileSync(target, seed);
    const rHard = createLedgerRecorder();
    scanAll(rHard, link);
    linkSync(target, join(dirB, "hard-alias.jsonl"));
    appendFileSync(link, usage);
    assert.equal(rHard.verify({ invalidates: inv }), false);
  });
});

void test("negative controls: dangling, loop, directory, device, and forbidden suffix symlink targets defer", () => {
  withBox(({ dirA, dirB }) => {
    const dangling = join(dirA, "dangling.jsonl");
    symlinkSync(join(dirB, "does-not-exist.jsonl"), dangling);
    assertDefers(() => scanAll(createLedgerRecorder(), dangling), "unsupported ledger layout");

    const selfLoop = join(dirA, "self.jsonl");
    symlinkSync(selfLoop, selfLoop);
    assertDefers(() => scanAll(createLedgerRecorder(), selfLoop), "unsupported ledger layout");

    const loopA = join(dirA, "loop-a.jsonl");
    const loopB = join(dirA, "loop-b.jsonl");
    symlinkSync(loopB, loopA);
    symlinkSync(loopA, loopB);
    assertDefers(() => scanAll(createLedgerRecorder(), loopA), "unsupported ledger layout");

    const dirTargetLink = join(dirA, "dir-target.jsonl");
    symlinkSync(dirB, dirTargetLink);
    assertDefers(() => scanAll(createLedgerRecorder(), dirTargetLink), "unsupported ledger layout");

    const devNullLink = join(dirA, "dev-null.jsonl");
    symlinkSync("/dev/null", devNullLink);
    assertDefers(() => scanAll(createLedgerRecorder(), devNullLink), "unsupported ledger layout");

    for (const badName of [
      "real.jsonl.order",
      "real.jsonl.rollup",
      "real.jsonl.rollup-0000000000000001",
      "real.jsonl.rollup.pending",
      "real.jsonl.usage.jsonl",
      ".order",
      ".rollup",
      ".usage.jsonl",
    ]) {
      const target = join(dirB, badName);
      writeFileSync(target, usage);
      const link = join(dirA, `to-${badName.replaceAll(".", "_")}`);
      symlinkSync(target, link);
      assertDefers(() => scanAll(createLedgerRecorder(), link), "unsupported ledger layout");
    }

    // Forbidden side files beside the resolved target also defer.
    for (const suffix of [".order", ".rollup", ".rollup-0000000000000001", ".usage.jsonl"]) {
      const target = join(dirB, `side-${suffix.replaceAll(".", "_")}.jsonl`);
      writeFileSync(target, usage);
      writeFileSync(`${target}${suffix}`, "");
      const link = join(dirA, `link-${suffix.replaceAll(".", "_")}.jsonl`);
      symlinkSync(target, link);
      assertDefers(() => scanAll(createLedgerRecorder(), link), "unsupported ledger layout");
    }
  });
});

type Mutation = {
  readonly name: string;
  readonly mutate: (ctx: {
    dir: string;
    dirA: string;
    dirB: string;
    link: string;
    mid: string;
    targetA: string;
    targetB: string;
    dirLink: string;
  }) => void;
};

const symlinkMutations: readonly Mutation[] = [
  {
    name: "repoint symlink to another valid ledger with identical bytes",
    mutate: ({ link, targetB }) => {
      unlinkSync(link);
      symlinkSync(targetB, link);
    },
  },
  {
    name: "repoint intermediate hop in symlink chain",
    mutate: ({ mid, targetB }) => {
      unlinkSync(mid);
      symlinkSync(targetB, mid);
    },
  },
  {
    name: "replace symlink with regular file copy of target",
    mutate: ({ link }) => {
      unlinkSync(link);
      writeFileSync(link, usage);
    },
  },
  {
    name: "replace symlink with hardlink to target",
    mutate: ({ link, targetA }) => {
      unlinkSync(link);
      linkSync(targetA, link);
    },
  },
  {
    name: "turn symlink dangling by repointing to missing file",
    mutate: ({ dirB, link }) => {
      unlinkSync(link);
      symlinkSync(join(dirB, "missing.jsonl"), link);
    },
  },
  {
    name: "turn symlink dangling by unlinking target",
    mutate: ({ targetA }) => {
      unlinkSync(targetA);
    },
  },
  {
    name: "repoint symlink to directory",
    mutate: ({ dirB, link }) => {
      unlinkSync(link);
      symlinkSync(dirB, link);
    },
  },
  {
    name: "repoint symlink to forbidden .order target",
    mutate: ({ dirB, link }) => {
      const bad = join(dirB, "x.jsonl.order");
      writeFileSync(bad, usage);
      unlinkSync(link);
      symlinkSync(bad, link);
    },
  },
  {
    name: "replace target inode atomically with identical bytes",
    mutate: ({ dirB, targetA }) => {
      const tmp = join(dirB, "tmp.jsonl");
      writeFileSync(tmp, usage);
      renameSync(tmp, targetA);
    },
  },
  {
    name: "replace target with symlink to moved original inode",
    mutate: ({ dirB, targetA }) => {
      const moved = join(dirB, "moved.jsonl");
      renameSync(targetA, moved);
      symlinkSync(moved, targetA);
    },
  },
  {
    name: "rotate target into numbered archive and recreate active file",
    mutate: ({ targetA }) => {
      renameSync(targetA, `${targetA}.archive-0000000000000001`);
      writeFileSync(targetA, usage);
    },
  },
  {
    name: "truncate target to 0",
    mutate: ({ targetA }) => {
      const fd = openSync(targetA, "r+");
      try {
        ftruncateSync(fd, 0);
      } finally {
        closeSync(fd);
      }
    },
  },
  {
    name: "rewrite target in place with same size",
    mutate: ({ targetA }) => {
      const fd = openSync(targetA, "r+");
      try {
        const replacement = Buffer.from(usage.replace("#99", "#88"), "utf8");
        writeSync(fd, replacement, 0, replacement.length, 0);
      } finally {
        closeSync(fd);
      }
    },
  },
  {
    name: "add forbidden .order side file beside target",
    mutate: ({ targetA }) => {
      writeFileSync(`${targetA}.order`, "");
    },
  },
  {
    name: "add new archive beside target",
    mutate: ({ targetA }) => {
      writeFileSync(`${targetA}.archive-0000000000000002`, usage);
    },
  },
  {
    name: "repoint parent directory symlink to directory with link to same target",
    mutate: ({ dir, dirB, dirLink, targetA }) => {
      const dirC = join(dir, "c");
      mkdirSync(dirC);
      symlinkSync(targetA, join(dirC, "ledger.jsonl"));
      unlinkSync(dirLink);
      symlinkSync(dirC, dirLink);
      assert.ok(statSync(dirB).isDirectory());
    },
  },
];

for (const { name, mutate } of symlinkMutations) {
  void test(`M1-M3 negative control across P1, P2, P3: ${name}`, () => {
    for (const phase of ["p1", "p2", "p3"] as const) {
      withBox(({ dir, dirA, dirB }) => {
        const targetA = join(dirB, "a.jsonl");
        const targetB = join(dirB, "b.jsonl");
        writeFileSync(targetA, usage);
        writeFileSync(targetB, usage);
        const mid = join(dirA, "mid.jsonl");
        symlinkSync(targetA, mid);
        const link = join(dirA, "ledger.jsonl");
        symlinkSync(mid, link);
        const dirLink = join(dir, "parent-link");
        symlinkSync(dirA, dirLink);
        const viaParent = join(dirLink, "ledger.jsonl");
        const ctx = { dir, dirA, dirB, link, mid, targetA, targetB, dirLink };

        if (phase === "p1") {
          const r = createLedgerRecorder();
          assertDefers(() => scanAll(r, viaParent, () => mutate(ctx)));
          assert.equal(r.verify({ invalidates: inv }), false, `${name} (${phase})`);
        } else if (phase === "p2") {
          const r = createLedgerRecorder();
          scanAll(r, viaParent);
          mutate(ctx);
          assert.equal(r.verify({ invalidates: inv }), false, `${name} (${phase})`);
        } else {
          const r = createLedgerRecorder();
          scanAll(r, viaParent);
          assert.equal(
            r.verify({ invalidates: inv, beforeLedgerOpen: () => mutate(ctx) }),
            false,
            `${name} (${phase})`,
          );
        }
      });
    }
  });
}

void test("M2 negative control: >256 KiB non-racy fast path still rejects repointed symlink and parent link", () => {
  withBox(({ dir, dirA, dirB }) => {
    const big = usage.repeat(Math.ceil((DEFAULT_TAIL_MAX_BYTES + 4096) / usage.length));
    const targetA = join(dirB, "big-a.jsonl");
    const targetB = join(dirB, "big-b.jsonl");
    writeFileSync(targetA, big);
    writeFileSync(targetB, big);
    const link = join(dirA, "ledger.jsonl");
    symlinkSync(targetA, link);
    const dirLink = join(dir, "parent-link");
    symlinkSync(dirA, dirLink);
    const viaParent = join(dirLink, "ledger.jsonl");

    const origNow = Date.now;
    Date.now = () => origNow() + 10_000;
    try {
      const r1 = createLedgerRecorder();
      scanAll(r1, viaParent);
      unlinkSync(link);
      symlinkSync(targetB, link);
      assert.equal(r1.verify({ invalidates: inv }), false);

      unlinkSync(link);
      symlinkSync(targetA, link);
      const r2 = createLedgerRecorder();
      scanAll(r2, viaParent);
      const dirC = join(dir, "c");
      mkdirSync(dirC);
      symlinkSync(targetA, join(dirC, "ledger.jsonl"));
      unlinkSync(dirLink);
      symlinkSync(dirC, dirLink);
      assert.equal(r2.verify({ invalidates: inv }), false);
    } finally {
      Date.now = origNow;
    }
  });
});
