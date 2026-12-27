import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { pythonRegex } from "../../parity/regex.ts";
import { close, pick, ref, rub } from "./builders.process.test.ts";
import {
  args,
  c,
  checkCli,
  checkout,
  d,
  fin,
  git,
  play,
  root,
  runCases,
  rx,
  tree,
  type Box,
} from "./harness.process.test.ts";

function otherCheckout(box: Box): void {
  checkout(box);
  const work = join(box.work, "other");
  mkdirSync(work);
  checkout({ ...box, work });
  git({ ...box, work }, "commit", "-q", "--allow-empty", "-m", "different head");
  git({ ...box, work }, "remote", "add", "origin", "https://github.com/sample/remote-name.git");
  mkdirSync(join(work, "nested"));
  mkdirSync(join(work, ".agents"));
  writeFileSync(join(work, ".agents/orchestration.md"), "- Repo-name: policy-name\n");
  symlinkSync(work, join(box.home, "linked"));
}

const repoDir = ["--repo-dir", "other/nested"];
const KEY = pythonRegex(String.raw`"idempotency_key":"([0-9a-f]{32})"`, "g");
const selection = args({}, ...ref(), ...repoDir);
const cases = [
  c("select anchors the other checkout with an explicit repo", [selection], {
    setup: otherCheckout,
    has: rx`"checkout_head":"[0-9a-f]{40}"`,
  }),
  c(
    "complete derives the repo from the checkout policy through a home symlink",
    [fin({ repo: null, reviewer: "sample" }, ...ref(), "--repo-dir=~/linked")],
    { setup: otherCheckout, has: rx`"repo":"policy-name"` },
  ),
  c(
    "complete derives the repo from the origin when policy is absent",
    [fin({ repo: null }, ...ref(), ...repoDir)],
    {
      setup: (box) => {
        otherCheckout(box);
        rmSync(join(box.work, "other/.agents"), { recursive: true });
      },
      has: rx`"repo":"remote-name"`,
    },
  ),
  c(
    "a linked worktree derives its name from the common Git directory",
    [pick({ repo: null }, "--repo-dir", "linked")],
    {
      setup: (box) => {
        otherCheckout(box);
        const work = join(box.work, "other");
        rmSync(join(work, ".agents"), { recursive: true });
        git({ ...box, work }, "remote", "remove", "origin");
        git(
          { ...box, work },
          "worktree",
          "add",
          "-q",
          "--no-checkout",
          "--detach",
          "../linked",
          "HEAD",
        );
      },
      has: rx`"repo":"other"`,
    },
  ),
  c(
    "standalone directory is used when there is no checkout",
    [pick({ repo: null }, "--repo-dir", "standalone")],
    {
      setup: (box) => mkdirSync(join(box.work, "standalone")),
      has: rx`"repo":"standalone"`,
    },
  ),
  c(
    "suspicious standalone directory refuses an attempt",
    [pick({ repo: null }, "--repo-dir", "wt-test")],
    { setup: (box) => mkdirSync(join(box.work, "wt-test")) },
  ),
  c(
    "explicit --repo-dir supplies fetch evidence for a shorthand forge ref",
    [fin({}, "--ref", "sample/remote-name#4", ...repoDir)],
    { setup: otherCheckout, has: rx`"proof":\{"fetch":"github.com/sample/remote-name"` },
  ),
  c(
    "complete inherits a select with ignored friction fields",
    [pick(), close({ findings: "0", note: "Ignored — note", category: "typo", severity: "typo" })],
    { has: rx`"event":"complete".*"findings":0` },
  ),
  c(
    "select ignores friction text and complete reads its alternate ledger",
    [
      pick({ ledger: "alternate.jsonl", note: "Ignored note" }, ...repoDir),
      close({ ledger: "alternate.jsonl", note: "Ignored too" }, ...repoDir),
    ],
    { setup: otherCheckout },
  ),
  c(
    "named ledger in friction stays relative to the caller",
    [rub({ ledger: "friction.jsonl", issue: "#4", "run-id": "fixture:turn" }, ...repoDir)],
    { setup: otherCheckout },
  ),
  c(
    "friction uses the selected project's defaults only for that repository",
    [
      rub({ repo: null, category: null, severity: null }, ...repoDir),
      rub({ category: null, severity: null }, ...repoDir),
    ],
    {
      setup: (box) => {
        otherCheckout(box);
        writeFileSync(
          join(box.work, "other/.agents/orchestration.md"),
          '- Repo-name: policy-name\n- Ledger: {"friction_default_category":"tool-economy","friction_default_severity":"P1"}\n',
        );
      },
      has: rx`"category":"tool-economy","severity":"P1"`,
    },
  ),
  c("nonexistent checkout refuses a complete", [close({}, "--repo-dir", "missing")]),
  c(
    "a regular file refuses as a checkout on revert",
    [
      [
        "log",
        "--event",
        "revert",
        ...ref(),
        "--repo-dir",
        "file",
        "--now",
        "2026-01-01T00:00:00+00:00",
      ],
    ],
    { work: { file: "fixture" } },
  ),
  c(
    "a missing checkout still logs named friction",
    [rub({ category: null, issue: "#4" }, "--repo-dir", "missing")],
    { has: rx`"repo":"r"` },
  ),
  c(
    "a missing checkout still logs unnamed friction",
    [rub({ repo: null }, "--repo-dir", "missing")],
    { has: rx`"repo":"unknown"` },
  ),
  c("a missing checkout prints the repository note before refusing a category", [
    rub({ repo: null, category: "invalid" }, "--repo-dir", "missing"),
  ]),
  c("component is refused before a missing checkout", [
    pick({ component: "project" }, "--repo-dir", "missing"),
  ]),
  c("issue and unlinked are only accepted on friction", [
    close({ issue: "#4" }),
    pick({}, "--unlinked"),
  ]),
];

const snapshot: typeof tree = (dir) =>
  tree(dir, (path, bytes) => {
    if (!path.endsWith(".lock.sqlite")) return bytes;
    assert.ok(bytes.startsWith("SQLite format 3\0"));
    // The last four bytes of the header record the SQLite library version that wrote it.
    return bytes.slice(0, 96) + bytes.slice(100);
  });

for (const spec of cases) {
  await test(spec.name, () => {
    const base = mkdtempSync(join(tmpdir(), "log-repo-dir-"));
    try {
      const box = join(base, "box");
      const native = play(spec, box, true, { snapshot });
      const keys = Object.entries(native.files).flatMap(([name, data]) =>
        name.endsWith(".jsonl") ? [...data.matchAll(KEY)].map((key) => key[1]) : [],
      );
      let offset = 0;
      // Replay the engine's generated UUIDs so both ledgers can be compared without masking bytes.
      const python = () => {
        const key = native.results[offset++]?.code === 0 ? keys.shift() : undefined;
        return {
          file: "python3",
          lead: [
            "-c",
            "import os, runpy, sys, uuid; key = sys.argv.pop(1); sys.argv.pop(0); " +
              "uuid.uuid4 = (lambda: uuid.UUID(key)) if key else uuid.uuid4; " +
              "sys.path.insert(0, os.path.dirname(sys.argv[0])); runpy.run_path(sys.argv[0], run_name='__main__')",
            key ?? "",
            join(root, "skills/agent-orchestration/scripts/orch.py"),
          ],
        };
      };
      const expected = play(spec, box, false, { python, snapshot });
      assert.deepEqual(native.results, expected.results);
      assert.deepEqual(Object.keys(native.files), Object.keys(expected.files));
      for (const [path, value] of Object.entries(native.files))
        assert.equal(value, expected.files[path], path);
      assert.deepEqual(keys, []);
      if (spec.has !== undefined) assert.match(expected.files["home/ledger.jsonl"] ?? "", spec.has);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
}

await runCases([
  d(
    "tier outside the native slice with an explicit checkout and ignored note",
    [args({ note: "Ignored", "service-tier": "fast" }, ...ref(), ...repoDir)],
    { setup: otherCheckout, state: false },
  ),
  d(
    "alternate ledger with an unported spelling",
    [pick({ ledger: "other/../alternate.jsonl", note: "Ignored" }, ...repoDir)],
    { setup: otherCheckout, state: false },
  ),
  d("an unported named-user expansion", [rub({}, "--repo-dir", "~fixture-user/checkout")], {
    state: false,
  }),
  d(
    "a bad findings count beats a missing checkout",
    [close({ findings: "abc" }, "--repo-dir", "no")],
    {
      state: false,
    },
  ),
  d(
    "a bad unflagged count beats a missing checkout",
    [close({ unflagged: "1.5" }, "--repo-dir", "no")],
    {
      state: false,
    },
  ),
]);

await checkCli(
  d(
    "no output on handoff after accepting --repo-dir and --note",
    [args({ note: "Ignored", "service-tier": "fast" }, ...ref(), ...repoDir)],
    { setup: otherCheckout },
  ),
);

await checkCli(
  c("released log anchors an explicit checkout", [selection], { setup: otherCheckout }),
);
