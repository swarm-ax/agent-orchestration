import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { linkSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { watchReads } from "../../tooling/parity/ledger-read-watch.ts";
import { fixture, jsonLine, type Box } from "../../tooling/parity/select-journal-fixture.ts";
import { appendLine } from "../commands/ledger/store.ts";
import { createReadJournal, ReadJournal } from "../commands/review/entry-e1.ts";
import { runSelect } from "./entry.ts";

const MIB = 1024 * 1024;
const offer = ["--available", "claude:claude-opus-5-5,codex:gpt-6-2-sol"];
const rated = [...offer, "--complexity", "standard", "--risk", "low"];
const reviewer = [...rated, "--role", "reviewer", "--implementer", "claude-opus-5-5"];
const orchestrator = [
  ...offer,
  "--role",
  "orchestrator",
  "--coordination",
  "1",
  "--ref",
  "orchestrator-self-journal",
];
const usage = jsonLine({ event: "usage", pad: "x".repeat(1000) });
const archiveOf = (b: Box) => `${b.ledger}.archive-0000000000000001`;
const padded = (mib: number) => usage.repeat(Math.ceil((mib * MIB) / usage.length));

function journal(ledger: string): ReadJournal {
  const snapshot = createReadJournal();
  snapshot.scanLedger(ledger, (scan) => {
    for (const chunk of scan.readActiveChunks()) assert.ok(chunk.length > 0);
  });
  return snapshot;
}

for (const writer of ["Python", "TypeScript"]) {
  void test(`${writer} rotation invalidates the old snapshot without reading ledger bytes and retries`, () =>
    fixture((b) => {
      writeFileSync(b.ledger, usage);
      const snapshot = journal(b.ledger);
      const attempts: number[] = [];
      const result = runSelect([...orchestrator, "--run-id", "auto"], {
        ...b.env,
        selectHooks: {
          beforeLock(attempt) {
            attempts.push(attempt);
            if (attempt !== 0) return;
            if (writer === "TypeScript")
              appendLine(b.ledger, usage, false, undefined, undefined, 1);
            else {
              const scripts = join(
                import.meta.dirname,
                "../../../skills/agent-orchestration/scripts",
              );
              const rotated = spawnSync(
                "python3",
                [
                  "-B",
                  "-c",
                  "import orch_ledger, sys; assert orch_ledger._rotate_ledger(sys.argv[1], 1)",
                  b.ledger,
                ],
                { cwd: scripts, encoding: "utf8" },
              );
              assert.equal(rotated.status, 0, rotated.stderr);
              writeFileSync(b.ledger, usage);
            }
            assert.equal(
              watchReads(
                b.ledger,
                () => assert.fail("read after rotation"),
                () => snapshot.verify(),
              ),
              false,
            );
          },
        },
      });
      assert.equal(result.kind, "handled", JSON.stringify(result));
      assert.equal(result.exitCode, 0);
      assert.deepEqual(attempts, [0, 1]);
      assert.equal(readFileSync(archiveOf(b), "utf8"), usage);
      assert.equal(readFileSync(b.ledger, "utf8").split('"event":"select-receipt"').length, 2);
    }));
}

void test("orchestrator verifies once under lock and samples a racy, hard-linked 11 MiB archive", (t) =>
  fixture((b) => {
    const archive = archiveOf(b);
    writeFileSync(archive, padded(11));
    linkSync(archive, join(b.root, "archive-link"));
    const samples: number[] = [];
    let bytes = 0;
    let inLock = false;
    let verifies = 0;
    const verify = t.mock.method(ReadJournal.prototype, "verifySnapshot");
    const outcome = watchReads(
      archive,
      (n) => {
        if (inLock) bytes += n;
      },
      () =>
        runSelect([...orchestrator, "--run-id", "auto"], {
          ...b.env,
          selectHooks: {
            beforeLock() {
              inLock = true;
              verifies = verify.mock.callCount();
            },
            onLockMs(ms) {
              samples.push(ms);
              verifies = verify.mock.callCount() - verifies;
              inLock = false;
            },
          },
        }),
    );
    assert.equal(outcome.kind, "handled", JSON.stringify(outcome));
    assert.equal(outcome.exitCode, 0);
    assert.equal(verifies, 1);
    assert.equal(bytes, 3 * 4096);
    assert.equal(samples.length, 1);
    const [held] = samples;
    assert.ok(held !== undefined && held < 50, `reviews lock held for ${held} ms`);
  }));

const paths = [
  ["reviewer", [...reviewer, "--ref", "cut-a"]],
  ["implementer", [...rated, "--role", "implementer", "--surface-rule", "stacked"]],
  ["untracked", reviewer],
  ["orchestrator", [...orchestrator, "--run-id", "auto"]],
] as const;

for (const [role, args] of paths) {
  void test(`${role} saves a cooled archive on the first call and hits on the second`, (t) =>
    fixture((b) => {
      const archive = archiveOf(b);
      writeFileSync(archive, usage.repeat(500));
      const cacheRoot = b.env.env.XDG_CACHE_HOME;
      assert.ok(cacheRoot !== undefined);
      const cache = join(cacheRoot, "agent-orchestration", "ledger-summary");
      const realNow = Date.now;
      let offset = 0;
      t.mock.method(Date, "now", () => realNow() + offset);
      // The first scan sees racy metadata. Cooling before persistence must make it cacheable.
      let read = 0;
      const archiveBytes = usage.length * 500;
      const first = watchReads(
        archive,
        (n) => {
          read += n;
          if (read >= 2 * archiveBytes + 2 * 4096) offset = 10_000;
        },
        () => runSelect(args, b.env),
      );
      assert.equal(first.kind, "handled", JSON.stringify(first));
      assert.equal(first.exitCode, 0);
      assert.equal(readdirSync(cache).length, 1);
      let bytes = 0;
      const second = watchReads(
        archive,
        (n) => (bytes += n),
        () => runSelect(args, b.env),
      );
      assert.equal(second.kind, "handled", JSON.stringify(second));
      assert.equal(second.exitCode, 0);
      assert.equal(bytes, 2 * 4096, "zero summary misses: only the cache key is sampled");
    }));
}
