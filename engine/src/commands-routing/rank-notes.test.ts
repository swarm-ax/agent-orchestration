import assert from "node:assert/strict";
import { test } from "node:test";

import { noteLines } from "./rank.ts";

type Note = [string, string];

for (const size of [10, 11]) {
  const labels = Array.from({ length: size }, (_, i) => `pool${i}:offered`);
  const more = size === 11 ? ["… 1 more (rerun with --full)"] : [];

  void test(`caps distinct labels after grouping (${size} labels)`, () => {
    const notes: Note[] = labels.map((label) => [label, "filtered"]);
    notes.push(["pool0:offered", "filtered"]);
    const items = ["pool0:offered (2)", ...labels.slice(1, 10), ...more];
    assert.deepEqual(noteLines(notes), [`note: filtered: ${items.join(", ")}`]);
  });

  void test(`caps distinct reasons after moving pacing advisories (${size} reasons)`, () => {
    const notes: Note[] = labels.map((label, i) => [label, `reason ${i}`]);
    const first = "advisory: quota pacing first pool: detail";
    const second = "advisory: quota pacing second pool";
    notes.splice(2, 0, ["advisory: quota pacing first pool", "detail"]);
    assert.deepEqual(noteLines(notes, [second]), [
      first,
      second,
      ...labels.slice(0, 10).map((label, i) => `note: reason ${i}: ${label}`),
      ...more,
    ]);
  });
}

const providerReasons = [
  "provider exhausted",
  "pay-per-use/avoid, skipped",
  "unreadable groups; run check --assets <path> to repair",
  "unreadable policy; run check --assets <path> to repair",
  "previous exhaustion expired -> treating provider as ok",
  "provider low (blocked by pre-flight threshold)",
];

void test("only provider-level reasons combine offers under the provider", () => {
  const notes = providerReasons.flatMap((reason): Note[] => [
    ["pool:first", reason],
    ["other:first", reason],
    ["pool:second", reason],
  ]);
  assert.deepEqual(
    noteLines(notes),
    providerReasons.map((reason) => `note: ${reason}: pool (2), other`),
  );
});

void test("preserves the first delimiter and omits empty labels", () => {
  assert.deepEqual(
    noteLines([["pool: offered", "skipped: detail"]], ["standalone", ": standalone", ": other"]),
    ["note: offered: skipped: detail: pool", "note: standalone", "note: other"],
  );
});
