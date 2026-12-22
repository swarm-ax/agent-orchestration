// Certified files in the review pack (#617 B3c-2, K1-K5): a file whose blob an admissible lineage
// donor certified is collapsed with its donor, unless it is high-risk (D2) or already collapsed.
import assert from "node:assert/strict";
import { test } from "node:test";

import { buildReviewPack, type ReviewFile } from "./entry.ts";

const sha = "a".repeat(40);
const changed = (path: string): ReviewFile => ({
  path,
  hunks: [
    { header: "@@ -0,0 +1 @@", lines: [{ kind: "add", line: 1, text: "export const v = 1;" }] },
  ],
});

void test("a certified file is collapsed with its donor unless it is high-risk or collapsed already", () => {
  const files = [
    changed("src/done.ts"),
    changed("src/open.ts"),
    changed("src/auth/token.ts"),
    changed("pnpm-lock.yaml"),
    { path: "new.ts", previousPath: "old.ts", similarity: 100 },
    changed("src/new\nline.ts"),
  ];
  const donor = (path: string, donorPrRef: string) => ({ path, donorPrRef, verifiedHeadSha: sha });
  const certified = [
    donor("src/done.ts", "12"),
    donor("src/auth/token.ts", "12"),
    donor("pnpm-lock.yaml", "12"),
    donor("new.ts", "12"),
    donor("src/new\nline.ts", "7\n# forged heading"),
  ];
  const pack = buildReviewPack({ base: "b", head: "h", files, certified });
  assert.deepEqual(
    pack.sections.collapsed.map(({ path, reason, certifiedBy }) => [path, reason, certifiedBy]),
    [
      ["src/done.ts", "certified", { prRef: "12", headSha: sha }],
      ["pnpm-lock.yaml", "lockfile", undefined],
      ["new.ts", "unchanged-rename", undefined],
      ["src/new\nline.ts", "certified", { prRef: "7\n# forged heading", headSha: sha }],
    ],
  );
  assert.ok(pack.sections.collapsed.every((file) => !("hunks" in file)));
  assert.deepEqual(
    pack.sections.production.map(({ path, highRisk }) => [path, highRisk]),
    [
      ["src/open.ts", false],
      ["src/auth/token.ts", true],
    ],
  );
  assert.deepEqual(
    pack.skeleton.map(({ file }) => file),
    ["src/open.ts", "src/auth/token.ts"],
  );
  assert.equal(pack.summary.collapsed, 4);
  const rows = pack.markdown.split("\n");
  assert.ok(rows.includes(`    "src/done.ts" (certified in PR 12 at ${sha})`), pack.markdown);
  assert.ok(
    rows.includes(`    "src/new\\nline.ts" (certified in PR 7\\n# forged heading at ${sha})`),
    pack.markdown,
  );
  assert.ok(!rows.some((row) => row.startsWith("# forged")), pack.markdown);
  assert.ok(rows.includes('    "pnpm-lock.yaml" (lockfile)'), pack.markdown);
});

void test("a pack without certified files keeps every file it would expand", () => {
  const files = [changed("src/done.ts")];
  const plain = buildReviewPack({ base: "b", head: "h", files });
  assert.deepEqual(buildReviewPack({ base: "b", head: "h", files, certified: [] }), plain);
  assert.deepEqual(plain.sections.collapsed, []);
});
