// What the `retro-check` report leaves to Python: the pinned reason of each hand-over.
import { rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";

import {
  APP,
  ARCHIVE,
  cleared,
  close,
  defers,
  dispatch,
  DONE,
  friction,
  ledger,
  line,
  LIVE,
  ODD_ASSETS,
  planned,
  policy,
  prefs,
  RANKING,
  retro,
  snapshot,
  start,
  withAssets,
  type Case,
} from "./report-harness.process.test.ts";

const SETTING = "a retro setting needs Python";

/** Two gaps, whose second line holds an ellipsis. */
const GAPS = line({ event: "select", ref: "#5" }) + line({ event: "select", ref: "#6" });
const LATIN = { LC_ALL: "en_US.iso88591" };
const LOCALE = "non-ASCII output outside a UTF-8 locale";
const ENCODING = "Python output is not UTF-8";
const UPSTREAM = "--claim one --upstream https://github.com/t/s/issues/1 --target-repo t/s".split(
  " ",
);

// Python writes its output in the encoding of its environment, or fails to.
await defers([
  ["an ellipsis in a Latin-1 locale", APP, { ...ledger(GAPS), env: LATIN }, LOCALE],
  [
    "an ellipsis in a Latin-1 locale without UTF-8 mode",
    APP,
    { ...ledger(GAPS), env: { ...LATIN, PYTHONUTF8: "0" } },
    LOCALE,
  ],
  [
    "a cut name in a Latin-1 locale",
    APP,
    { ...ledger(line({ event: "note", repo: `${"n".repeat(50)}-0123abcd` })), env: LATIN },
    LOCALE,
  ],
  [
    "a cut signature in a Latin-1 locale",
    APP,
    {
      ...ledger(
        ...["x", "y"].map((ref) =>
          friction({ ref, signature: `a:b:${"c".repeat(140)}`, repo: "b" }),
        ),
      ),
      env: LATIN,
    },
    LOCALE,
  ],
  [
    "an ellipsis in a Latin-1 stream",
    APP,
    { ...ledger(GAPS), env: { PYTHONIOENCODING: "latin-1" } },
    ENCODING,
  ],
  ["a report in UTF-16", APP, { ...ledger(LIVE), env: { PYTHONIOENCODING: "utf-16" } }, ENCODING],
  ["an empty host in UTF-16", APP, { env: { PYTHONIOENCODING: "utf-16" }, now: false }, ENCODING],
  [
    "a refusal in UTF-16",
    [...APP, "--repo-dir", "gone"],
    { ...ledger(LIVE), env: { PYTHONIOENCODING: "utf-16" } },
    ENCODING,
  ],
  [
    "a routing refusal in UTF-16",
    [...APP, ...UPSTREAM],
    { ...ledger(LIVE), env: { PYTHONIOENCODING: "utf-16" } },
    ENCODING,
  ],
] satisfies Case[]);

await defers([
  ["friction", APP, ledger(friction()), RANKING],
  [
    "friction routed here",
    APP,
    withAssets(retro("upstream_auto: [team/app]"), friction({ repo: "b", component: "skill:app" })),
    RANKING,
  ],
  [
    "deferred friction",
    APP,
    ledger(
      friction(),
      start("2026-01-08T01:00:00Z"),
      close("2026-01-08T02:00:00Z", { deferred: [1] }),
    ),
    RANKING,
  ],
  ["a dispatch", APP, ledger(dispatch()), RANKING],
  [
    "a progress that is a number",
    APP,
    planned(snapshot({}, { state: "done", progress_at: 20260109 }), DONE),
    "a timestamp that is not text",
  ],
  ["a held dispatch", APP, ledger(dispatch({ event: "dispatch-hold" })), RANKING],
  [
    "a filing in an archive",
    APP,
    { home: { [`${ARCHIVE}1`]: line({ event: "filing", ref: "g" }), "ledger.jsonl": "" } },
    RANKING,
  ],
  // Later slices: reservations and filing upstream
  ["a claim", [...APP, "--claim", "one"], ledger(LIVE), "not an upstream route"],
  ["a dispatch flag", [...APP, "--dispatch", "#1"], ledger(LIVE), "flag needs argparse"],
  ["a closed issue", [...APP, "--closed-issue", "#1"], ledger(LIVE), "flag needs argparse"],
  ["--ledger", [...APP, "--ledger", "l"], ledger(LIVE), "flag needs argparse"],
  // Settings
  [
    "a harness overlay",
    APP,
    withAssets("harnesses: {codex: {version: 1}}\n", LIVE),
    "harness overlays need Python",
  ],
  ["an unknown retro key", APP, withAssets(retro("gap: 1"), LIVE), SETTING],
  ["an invalid gate count", APP, withAssets(retro("gate_min_resolved: 0"), LIVE), SETTING],
  ...["cap_exempt_severity", "default_lane"].flatMap((key) =>
    ["null", "1", "true", "1.5", "[x]", "{a: 1}"].map((value): Case => [
      `${key}: ${value}`,
      APP,
      withAssets(retro(`${key}: ${value}`), LIVE),
      SETTING,
    ]),
  ),
  ...["cap_exempt_severity", "bypass_severity"].flatMap((key) =>
    ["1", "true", '["high"]'].map((value): Case => [
      `a policy with ${key}: ${value}`,
      APP,
      policy(`- Retro: {"${key}": ${value}}`, undefined, ledger(LIVE)),
      "an invalid Retro policy value",
    ]),
  ),
  // The repository policy has this key; assets.yaml does not (`PREFERENCE_KEYS`).
  ["a key only a policy has", APP, withAssets(retro("hold_dedupe_minutes: 5"), LIVE), SETTING],
  ["a count with a fraction", APP, withAssets(retro("gate_min_resolved: 2.0"), LIVE), ODD_ASSETS],
  ["an invalid lane", APP, withAssets(retro("default_lane: x"), LIVE), SETTING],
  ["an invalid upstream", APP, withAssets(retro("upstream_auto: [x]"), LIVE), SETTING],
  ["a nested upstream", APP, withAssets(retro("upstream_auto: [[t/a]]"), LIVE), SETTING],
  [
    "retro settings that are no map",
    APP,
    withAssets(prefs("  retro: 1\n"), LIVE),
    "retro settings need Python",
  ],
  [
    "preferences that are no map",
    APP,
    withAssets("preferences: 1\n", LIVE),
    "preferences need Python",
  ],
  [
    "misplaced settings",
    APP,
    withAssets("retro: {min_gap_hours: 1}\n", LIVE),
    "misplaced retro settings need Python",
  ],
  [
    "misplaced preferences",
    APP,
    withAssets(prefs("  retros: 1\n"), LIVE),
    "misplaced retro settings need Python",
  ],
  [
    "a repeated key",
    APP,
    withAssets(retro("min_gap_hours: 1", "min_gap_hours: 2"), LIVE),
    ODD_ASSETS,
  ],
  ["a tab in the indentation", APP, withAssets("version: 1\n \tupdated: x\n", LIVE), ODD_ASSETS],
  [
    "a flow map on its own line",
    APP,
    withAssets("preferences:\n  {retro: {min_gap_hours: 1}}\n", LIVE),
    ODD_ASSETS,
  ],
  [
    "daily thresholds in the assets",
    APP,
    withAssets(prefs("  ledger:\n    daily_min_ratio: 0.2\n"), LIVE),
    "daily thresholds need Python",
  ],
  [
    "daily thresholds in the policy",
    APP,
    policy('- Ledger: {"daily_min_ratio": 0.2}', undefined, ledger(LIVE)),
    "daily thresholds need Python",
  ],
  [
    "an invalid policy value",
    APP,
    policy('- Retro: {"gate_min_resolved": 0}', undefined, ledger(LIVE)),
    "an invalid Retro policy value",
  ],
  [
    "an unreadable policy field",
    APP,
    policy("- Retro: x", undefined, ledger(LIVE)),
    "an unreadable Retro policy",
  ],
  [
    "an evidence store",
    APP,
    withAssets(prefs("  evidence_store: {enabled: true}\n"), LIVE),
    "the evidence store may act",
  ],
  [
    "a checkout above",
    [...APP, "--repo-dir", "../app"],
    ledger(LIVE),
    "checkout path needs Python",
  ],
  [
    "a checkout below the home folder",
    [...APP, "--repo-dir", "~"],
    ledger(LIVE),
    "checkout path needs Python",
  ],
  // Environment and clock
  [
    "another time zone",
    APP,
    { ...ledger(LIVE), env: { TZ: "Asia/Tokyo" } },
    "TZ differs from process TZ",
  ],
  [
    "a git directory variable",
    APP,
    {
      ...ledger(LIVE),
      origin: "https://x.org/t/app",
      work: { "AGENTS.md": '## Orchestration\n\n- Retro: {"gate_min_resolved": 1}\n' },
      env: { GIT_INDEX_FILE: "/x" },
    },
    "GIT_* variables need Python",
  ],
  ["a date as the clock", APP, { ...ledger(LIVE), now: "2026-01-10" }, "--now needs argparse"],
  [
    "a repository name outside ASCII",
    ["--repo", "straße"],
    ledger(LIVE),
    "flag value needs argparse",
  ],
  // The ledger
  [
    "a bare carriage return",
    APP,
    ledger(`{"a":1}\r{"b":2}\n`, LIVE),
    "ledger has carriage returns",
  ],
  [
    "text that is not UTF-8",
    APP,
    { home: { "ledger.jsonl": Buffer.from([0xff, 0x0a]) } },
    "the ledger is not UTF-8",
  ],
  [
    "an integer past Python's limit",
    APP,
    ledger(`{"event":"note","n":${"9".repeat(4400)}}\n`),
    "non-finite JSON number",
  ],
  [
    "a constant JSON has no word for",
    APP,
    ledger('{"event":"note","n":NaN}\n'),
    "non-finite JSON number",
  ],
  [
    "deep nesting",
    APP,
    ledger(`{"event":"note","n":${"[".repeat(250)}${"]".repeat(250)}}\n`),
    "ledger row needs Python",
  ],
  ["an event that is a fraction", APP, ledger(line({ event: 1.5 })), "ledger row needs Python"],
  ["an event that is no text", APP, ledger(line({ event: ["note"] })), "ledger row needs Python"],
  [
    "a ledger that is a link",
    APP,
    {
      setup: ({ home }) => {
        rmSync(join(home, "ledger.jsonl"), { force: true });
        symlinkSync("elsewhere", join(home, "ledger.jsonl"));
      },
    },
    "ledger path is not a regular file",
  ],
  [
    "a rolled-up ledger",
    APP,
    { home: { "ledger.jsonl": LIVE, "ledger.jsonl.rollup": "{}" } },
    "rotated ledger segments",
  ],
  [
    "a stored path as the name",
    APP,
    ledger(line({ event: "note", repo: "/x/app" })),
    "repository name needs Python",
  ],
  [
    "a name past the shown length",
    ["--repo", "n".repeat(60)],
    ledger(line({ event: "select", ref: "#5", repo: "n".repeat(60) })),
    "label truncation needs Python",
  ],
  [
    "a stored name outside ASCII",
    APP,
    ledger(line({ event: "note", repo: "straße" })),
    "repository name needs Python",
  ],
  [
    "a fraction in a retro's time",
    APP,
    ledger(start("2026-01-10T07:00:00.5+00:00")),
    "a timestamp needs Python",
  ],
  [
    "a retro's time that is no text",
    APP,
    ledger(start("", { ts: 20260110 })),
    "a timestamp that is not text",
  ],
  [
    "a reservation without an expiry",
    APP,
    ledger(LIVE, dispatch({ reservation_state: "reserved" })),
    "a reservation without an expiry",
  ],
  [
    "a reservation signature that is no text",
    APP,
    ledger(LIVE, dispatch({ reservation_state: "confirmed", signature: 7 })),
    "a reservation signature needs Python",
  ],
  [
    "a friction signature that is no text",
    APP,
    ledger(friction({ signature: 7 })),
    "a friction signature needs Python",
  ],
  [
    "a lone surrogate",
    APP,
    ledger(LIVE, cleared("#1", "#2", "#3").replaceAll('"land-check"', String.raw`"land-\ud800"`)),
    "lone surrogate",
  ],
] satisfies Case[]);
