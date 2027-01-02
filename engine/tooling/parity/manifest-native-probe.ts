// Native scriptc probe for dirty-tree candidate_manifest_sha256 parity and narrowed-catch escape safety.
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import process from "node:process";

import { attachManifest, ManifestError } from "../../src/commands/review/manifest.ts";
import { withReviewSnapshot } from "../../src/commands/review/record-snapshot.ts";
import { resetWrite, writeGuard } from "../../src/slice-router/wrote.ts";

function runEscapeCheck(repoDir: string, base: string, head: string, ledgerPath: string): void {
  const baseRow = { dirty: true, base, head, result: "clean" };
  const fromManifestErr = attachManifest(repoDir, baseRow, process.env, () => {
    throw new ManifestError("simulated manifest error");
  });
  const fromOsErr = attachManifest(repoDir, baseRow, process.env, () => {
    const err = new Error("simulated ENOENT") as NodeJS.ErrnoException;
    err.code = "ENOENT";
    throw err;
  });

  resetWrite();
  let lockCalled = false;
  let writeCalled = false;
  let escapedName = "";
  let escapedMessage = "";
  const target = {
    targetRepos: ["widget"],
    targetRefs: ["PR-7"],
    targetRunIds: ["r1"],
    aliases: new Map<string, string>(),
  };
  try {
    withReviewSnapshot(
      ledgerPath,
      {
        env: process.env,
        locks: {
          lock: (_lockPath, work) => {
            lockCalled = true;
            return work();
          },
        },
        realpath: (p) => realpathSync(p),
        makedirs: (dir) => {
          mkdirSync(dir, { recursive: true });
        },
        refresh: () => undefined,
      },
      target,
      () => {
        // Mirrors recordReview's prepare phase: hooks.manifest runs before lock() or finish().
        attachManifest(repoDir, baseRow, process.env, () => {
          throw new TypeError("unexpected manifest failure");
        });
        return () => {
          writeCalled = true;
          writeFileSync(ledgerPath, '{"event":"review-round"}\n');
        };
      },
    );
  } catch (err) {
    escapedName = err instanceof Error ? err.name : typeof err;
    escapedMessage = err instanceof Error ? err.message : String(err);
  }
  const guard = writeGuard(["review-round"]);
  resetWrite();
  process.stdout.write(
    `${JSON.stringify({
      fromManifestErr,
      fromOsErr,
      escapedName,
      escapedMessage,
      lockCalled,
      writeCalled,
      writeGuard: guard ?? null,
    })}\n`,
  );
}

const args = process.argv.slice(2);
if (args[0] === "--escape-check") {
  const [, repoDir = "", base = "", head = "", ledgerPath = ""] = args;
  runEscapeCheck(repoDir, base, head, ledgerPath);
} else {
  const [repoDir = "", base = "", head = "", outPath = ""] = args;
  const baseRow = { dirty: true, base, head, result: "clean" };
  const written = { ...baseRow, ...attachManifest(repoDir, baseRow, process.env) };
  writeFileSync(outPath, `${JSON.stringify(written)}\n`);
}
