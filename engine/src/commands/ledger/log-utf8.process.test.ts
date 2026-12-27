import assert from "node:assert/strict";
import crypto from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { NOW, rub } from "./builders.process.test.ts";
import {
  c,
  checkCli,
  d,
  ledgerText,
  play,
  root,
  runCases,
  type Run,
} from "./harness.process.test.ts";

const PROSE = "áéíóúñ—«»";
const UUID = "00000000-0000-4000-8000-000000000001";
const ORACLE = join(root, "skills/agent-orchestration/scripts/orch.py");
const revert = (note: string, ...extra: string[]): Run => [
  "log",
  "--event",
  "revert",
  "--ref",
  "item-1",
  "--repo",
  "r",
  "--note",
  note,
  "--now",
  NOW,
  ...extra,
];
const oracle = () => ({
  file: "python3",
  lead: [
    "-c",
    "import os, runpy, sys, uuid; sys.argv.pop(0); sys.path.insert(0, os.path.dirname(sys.argv[0])); key = uuid.UUID(sys.argv.pop(1)); uuid.uuid4 = lambda: key; runpy.run_path(sys.argv[0], run_name='__main__')",
    ORACLE,
    UUID,
  ],
});

for (const spec of [
  c("friction stores non-ASCII prose", [rub({ note: PROSE })]),
  c("friction uses Python word boundaries and truncates BMP text", [
    rub({ note: `cafésecret: value; see /a/niño.txt. ${PROSE.repeat(20)}` }),
  ]),
  c("revert stores non-ASCII prose", [revert(PROSE)]),
]) {
  await test(spec.name, (t) => {
    const base = mkdtempSync(join(tmpdir(), "log-utf8-"));
    t.mock.method(crypto, "randomUUID", () => UUID);
    syncBuiltinESMExports();
    try {
      const native = play(spec, join(base, "box"), true);
      const python = play(spec, join(base, "box"), false, { python: oracle });
      assert.equal(native.results[0]?.code, 0, JSON.stringify(native.results));
      assert.deepEqual(native.results, python.results);
      assert.deepEqual(native.files, python.files);
      assert.ok(
        ledgerText(native.files).includes(String.raw`\u00e1\u00e9\u00ed\u00f3\u00fa\u00f1`),
      );
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
      rmSync(base, { recursive: true, force: true });
    }
  });
}

await runCases(
  ["İ", "ı", "ſ", "K", "\u1c89", "\u9ffd", "🌱", "\u00a0", "\u2028"].map((note) =>
    d(`log defers ${JSON.stringify(note)}`, [rub({ note })]),
  ),
);
await runCases([
  d(
    "revert defers a note that needs redaction before invoking git",
    [revert("cafésecret: synthetic", "--repo-dir", ".")],
    {
      env: (box) => ({ PATH: join(box.work, "bin") }),
      setup: ({ work }) => {
        mkdirSync(join(work, "bin"));
        writeFileSync(join(work, "bin", "git"), "#!/bin/sh\n: > ./git-was-called\nexit 1\n", {
          mode: 0o755,
        });
      },
    },
  ),
]);
await checkCli(
  d("log defers a note in a non-UTF-8 locale", [rub({ note: PROSE })], {
    env: () => ({ LANG: "en_US.ISO-8859-1" }),
  }),
);
await checkCli(
  d("log defers a note with a non-UTF-8 output encoding", [rub({ note: PROSE })], {
    env: () => ({ PYTHONIOENCODING: "latin-1" }),
  }),
);
