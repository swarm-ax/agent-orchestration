// `retro-check` answers only where Python surely reads and writes UTF-8 and prints no notice of its
// own (`pythonOutputIsUtf8`, whose own table is in selection/encoding). Elsewhere it hands over
// before it reads anything, whatever the call asks for.
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { mock } from "node:test";

import { runRetroUpstream } from "./entry.ts";
import {
  answers,
  APP,
  binary,
  type Case,
  defers,
  friction,
  FULL,
  type Host,
  ledger,
  line,
  LIVE,
  RUNNING,
  select,
} from "./report-harness.process.test.ts";

type Vars = Record<string, string>;
const NOT_UTF8 = "Python output is not UTF-8";
const LATIN = "en_US.iso88591";
const UTF8 = { LANG: "C.UTF-8", TZ: "UTC" };

/** One row for each rule of the predicate; the harness itself sets `LANG=C.UTF-8`. */
const ANSWERED: Vars[] = [
  // An unset, C or POSIX locale turns Python's UTF-8 mode on.
  { LANG: "" },
  { LANG: "C" },
  { LANG: "POSIX" },
  { LANG: "en_US.UTF-8" },
  { LANG: "", LC_CTYPE: "C.utf8" },
  // The first of LC_ALL, LC_CTYPE and LANG that is not empty counts.
  { LC_ALL: "C.UTF-8", LC_CTYPE: LATIN, LANG: LATIN },
  { LC_ALL: "", LC_CTYPE: "C", LANG: LATIN },
  { LANG: LATIN, PYTHONUTF8: "1" },
  { ...UTF8, PYTHONUTF8: "" },
  { PYTHONIOENCODING: "UTF_8" },
  { PYTHONIOENCODING: "utf-8:replace" },
  { PYTHONIOENCODING: ":strict" },
  { LANG: "C", PYTHONCOERCECLOCALE: "0" },
  { PYTHONUNBUFFERED: "1", PYTHONDONTWRITEBYTECODE: "1", PYTHONNOUSERSITE: "1" },
  { PYTHONHASHSEED: "0" },
  { PYTHON: "/usr/bin/python3" },
];
const HANDED: Vars[] = [
  { LANG: LATIN },
  { LC_ALL: LATIN, LANG: "C.UTF-8" },
  { LC_CTYPE: LATIN },
  { LC_CTYPE: "UTF-8" },
  { LC_ALL: LATIN, PYTHONUTF8: "0" },
  { PYTHONUTF8: "0" },
  { PYTHONUTF8: "2" },
  { PYTHONIOENCODING: "latin-1" },
  { PYTHONIOENCODING: "utf-16" },
  { PYTHONIOENCODING: "utf-8:replcae" },
  { PYTHONCOERCECLOCALE: "warn" },
  { PYTHONWARNINGS: "error" },
  { PYTHONFOO: "" },
  { PYTHONHASHSEED: "abc" },
];

/** Two gaps, whose second line holds an ellipsis. */
const GAPS = ledger(select("#5"), select("#6"));
const UPSTREAM = "--claim one --upstream https://github.com/t/s/issues/1 --target-repo t/s";
/** What each form of the call meets first; ASCII, and answered in UTF-8 but for the last. */
const FORMS: [name: string, args: string[], host: Host][] = [
  ["a report", APP, GAPS],
  ["a full report", FULL, GAPS],
  ["a cut name", APP, ledger(line({ event: "note", repo: `${"n".repeat(50)}-0123abcd` }))],
  [
    "a cut signature",
    APP,
    ledger(
      ...["x", "y"].map((ref) => friction({ ref, signature: `a:b:${"c".repeat(140)}`, repo: "b" })),
    ),
  ],
  ["a running retro, in ASCII", APP, ledger(LIVE)],
  ["an empty host", APP, { now: false }],
  ["a usage error", [], { now: false }],
  ["a missing checkout", [...APP, "--repo-dir", "gone"], ledger(LIVE)],
  ["a routing refusal", [...APP, ...UPSTREAM.split(" ")], ledger(LIVE)],
  ["another flag", [...APP, "--dispatch", "#1"], ledger(LIVE)],
];

await answers([
  ...ANSWERED.map((env): Case => [`gaps under ${JSON.stringify(env)}`, APP, { ...GAPS, env }, "…"]),
  ["a running retro in UTF-8", APP, ledger(LIVE), RUNNING],
]);
await defers([
  ...HANDED.map((env): Case => [
    `gaps under ${JSON.stringify(env)}`,
    APP,
    { ...GAPS, env },
    NOT_UTF8,
  ]),
  ...FORMS.map(([name, args, host]): Case => [
    `${name} in a Latin-1 locale`,
    args,
    { ...host, env: { LC_ALL: LATIN } },
    NOT_UTF8,
  ]),
]);

type Call = (...args: unknown[]) => unknown;
/** The synchronous `node:fs` and `node:child_process` calls `body` makes. */
function calls(body: () => void): string[] {
  const seen: string[] = [];
  for (const host of [fs, childProcess] as unknown as Record<string, Call>[])
    for (const [name, original] of Object.entries(host)) {
      if (!name.endsWith("Sync") || typeof original !== "function") continue;
      mock.method(host, name, (...args: unknown[]) => {
        seen.push(name);
        return original(...args);
      });
    }
  syncBuiltinESMExports();
  try {
    body();
  } finally {
    mock.restoreAll();
    syncBuiltinESMExports();
  }
  return seen;
}

if (binary === "")
  void test("retro-check reads nothing before it hands over another encoding", (t) => {
    const cwd = fs.mkdtempSync(join(tmpdir(), "retro-encoding-"));
    t.after(() => fs.rmSync(cwd, { recursive: true }));
    const host = { cwd, assetsPath: join(cwd, "assets.yaml") };
    const told = { status: "defer", reason: NOT_UTF8 };
    for (const [name, args] of FORMS) {
      const run = (env?: Vars) =>
        runRetroUpstream("retro-check", args, env === undefined ? host : { ...host, env });
      if (args.length > 0)
        assert.notDeepEqual(
          calls(() => run(UTF8)),
          [],
          name,
        );
      for (const vars of HANDED)
        assert.deepEqual(
          calls(() => assert.deepEqual(run({ ...UTF8, ...vars }), told)),
          [],
          name,
        );
      // Without variables of its own, a call goes by the process environment.
      const { PYTHONIOENCODING: before } = process.env;
      try {
        process.env.PYTHONIOENCODING = "latin-1";
        assert.deepEqual(run(), told);
      } finally {
        if (before === undefined) delete process.env.PYTHONIOENCODING;
        else process.env.PYTHONIOENCODING = before;
      }
    }
  });
