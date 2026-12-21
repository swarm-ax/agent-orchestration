import assert from "node:assert/strict";
import test from "node:test";

import { detectPrOverlaps, type CachedPrEntry } from "./overlap.ts";

void test("detectPrOverlaps returns deterministic sorted overlaps across open PRs only", () => {
  const entries: CachedPrEntry[] = [
    { repo: "org/beta", number: 12, state: "open", files: ["src/z.ts", "src/a.ts"] },
    { repo: "org/beta", number: 5, state: "open", files: ["./src/a.ts", "src/z.ts"] },
    { repo: "org/beta", number: 9, state: "closed", files: ["src/a.ts"] },
    { repo: "org/beta", number: 10, state: "merged", files: ["src/a.ts", "src/z.ts"] },
    { repo: "org/alpha", number: 3, state: "open", files: ["README.md"] },
    { repo: "org/alpha", number: 1, state: "open", files: ["README.md", ""] },
    { repo: "org/alpha", number: 2, state: "open", files: [] },
  ];

  const report = detectPrOverlaps(entries);
  assert.equal(report.apiCalls, 0);
  assert.deepEqual(report.overlaps, [
    { repo: "org/alpha", file: "README.md", pullRequests: [1, 3] },
    { repo: "org/beta", file: "src/a.ts", pullRequests: [5, 12] },
    { repo: "org/beta", file: "src/z.ts", pullRequests: [5, 12] },
  ]);
});

void test("detectPrOverlaps handles renamed files and deduplicates within a PR", () => {
  const entries: CachedPrEntry[] = [
    {
      repo: "org/repo",
      number: 7,
      state: "open",
      files: [{ path: "src/new.ts", previousPath: "src/old.ts" }, "src/new.ts"],
    },
    {
      repo: "org/repo",
      number: 8,
      state: "open",
      files: ["src\\old.ts"],
    },
    {
      repo: "org/repo",
      number: 11,
      state: "open",
      files: ["src/new.ts"],
    },
  ];

  const report = detectPrOverlaps(entries);
  assert.equal(report.apiCalls, 0);
  assert.deepEqual(report.overlaps, [
    { repo: "org/repo", file: "src/new.ts", pullRequests: [7, 11] },
    { repo: "org/repo", file: "src/old.ts", pullRequests: [7, 8] },
  ]);
});

void test("detectPrOverlaps returns empty overlaps for disjoint or empty input", () => {
  assert.deepEqual(detectPrOverlaps([]), { overlaps: [], apiCalls: 0 });
  assert.deepEqual(
    detectPrOverlaps([
      { repo: "org/repo", number: 1, state: "open", files: ["a.ts"] },
      { repo: "org/repo", number: 2, state: "open", files: ["b.ts"] },
    ]),
    { overlaps: [], apiCalls: 0 },
  );
});
