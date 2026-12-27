// The checkout, the ledger folder, the arguments and the locales `retro-check` meets on an ordinary
// host, beside the assets of `report-ordinary-assets`: Python's bytes, or a hand-over pinned to its
// reason.
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { root } from "../ledger/harness.process.test.ts";
import {
  answers,
  APP,
  ARCHIVE,
  type Case,
  cleared,
  close,
  complete,
  days,
  defers,
  dispatch,
  DONE,
  EXAMPLE,
  exempt,
  friction,
  FULL,
  gate,
  HERE,
  type Host,
  ledger,
  line,
  LIVE,
  planned,
  policy,
  QUIET,
  RANKING,
  RUNNING,
  select,
  snapshot,
  start,
  withAssets,
} from "./report-harness.process.test.ts";

const GAPS = (count: number): string => `action: backfill ${count} ledger gap(s)`;
const APP_URL = "https://github.com/team/app";
const checkout = (name: string, text: string): Host => ({
  ...ledger(DONE),
  origin: APP_URL,
  work: { [name]: text },
});
const plain = (text: string, origin = APP_URL): Host => policy(text, origin, ledger(DONE));
const own = readFileSync(join(root, ".agents/orchestration.md"), "utf8");
const ORCHESTRATION = `# Orchestration\n\n- Merge-queue: on\n- Retro: {"min_gap_hours": 12}\n`;

const CHECKOUTS: Record<string, Host> = {
  "no policy": { ...ledger(DONE), origin: APP_URL },
  "a plain AGENTS.md": checkout("AGENTS.md", "# Agents\n\nBe kind.\n"),
  "an empty AGENTS.md": checkout("AGENTS.md", ""),
  "a Unicode AGENTS.md": checkout("AGENTS.md", "# Guía — año\n\n🚀\n"),
  "a CLAUDE.md": checkout("CLAUDE.md", "# x\n"),
  "a policy file": checkout(".agents/orchestration.md", ORCHESTRATION),
  "this repository's own policy": checkout(".agents/orchestration.md", own),
  "no origin": { ...ledger(DONE), work: { "AGENTS.md": "# x\n" } },
  "a merge queue": plain("- Merge-queue: on"),
  "an SSH origin": plain("- Merge-queue: on", "git@github.com:team/app.git"),
  "a landing rule": plain("- Land: squash merge after green checks."),
  "review options": plain('- Review-options: {"max_rounds": 3}'),
  "a skill version": plain("- Skill-version: >=0.100.0"),
  "retro lanes": plain('- Retro lanes: {"default": "reviewed-pr", "docs/**": "direct"}'),
  "a retro gap": plain('- Retro: {"min_gap_hours": 12}'),
  "retro gate limits": plain('- Retro: {"gate_manual_clear_ratio": 0.5, "gate_min_resolved": 4}'),
  "another repository's policy": plain(ORCHESTRATION, "https://github.com/team/other"),
};

const ITEMS =
  "# Road\n\n## Items\n\n| Item | State | Ref |\n| --- | --- | --- |\n| #1 one | x | |\n";
const files = (more: Record<string, string>): Host => ({ home: { "ledger.jsonl": DONE, ...more } });
const finished = (progress: string): Host =>
  planned(snapshot({}, { state: "done", progress_at: progress }), DONE);
const thread = {
  title: "año 🚀",
  progress_at: "2026-01-09T00:00:00.123456+00:00",
  work_type: "code",
};

const HOSTS: Record<string, [host: Host, expected: string]> = {
  "nothing yet": [{}, QUIET],
  "an empty ledger": [ledger(""), QUIET],
  "only assets": [{ home: { "assets.yaml": "version: 1\n" } }, QUIET],
  "a closed retro": [ledger(DONE), QUIET],
  "a stale start": [ledger(start("2026-01-08T01:00:00+00:00")), QUIET],
  "a running retro": [ledger(LIVE), RUNNING],
  "friction before a running retro": [ledger(friction(), LIVE), RUNNING],
  "a filing before a running retro": [
    ledger(line({ event: "filing", ref: "g", rows: [1] }), LIVE),
    RUNNING,
  ],
  "a dispatch in a running retro": [ledger(LIVE, dispatch()), RUNNING],
  "an exempt dispatch in a running retro": [ledger(LIVE, exempt()), RUNNING],
  // Plans and thread snapshots
  "a plan": [files({ "plans/road.md": ITEMS }), QUIET],
  "a plan with a log": [files({ "plans/road.md": ITEMS, "plans/road.log.md": "- one\n" }), QUIET],
  "a Unicode plan": [files({ "plans/año.md": ITEMS.replace("one", "año — 🚀") }), QUIET],
  "an archived plan": [files({ "plans/archive/old.md": ITEMS }), QUIET],
  "a snapshot": [planned(snapshot({}), DONE), GAPS(1)],
  "a full snapshot": [
    planned(snapshot({ owner_thread: "t1", signals: ["one"], generated_at: 5 }, thread), DONE),
    GAPS(1),
  ],
  "a snapshot with a Unicode name": [files({ "plans/año.threads.json": snapshot({}) }), GAPS(1)],
  "a snapshot with a space": [files({ "plans/my road.threads.json": snapshot({}) }), GAPS(1)],
  "a thread done long after the retro, in milliseconds": [
    finished("2026-01-09T00:00:00.123Z"),
    GAPS(1),
  ],
  "a thread done after the retro, in microseconds": [
    finished("2026-01-08T02:00:00.000001+00:00"),
    GAPS(1),
  ],
  "a thread done with the retro, in milliseconds": [finished("2026-01-08T02:00:00.000Z"), QUIET],
  "a thread done before the retro, in milliseconds": [finished("2026-01-08T01:59:59.999Z"), QUIET],
  "a thread done after the retro in its own zone": [
    finished("2026-01-08T04:30:00.5+02:30"),
    GAPS(1),
  ],
  "a thread done at no date": [finished("n.a. 1.5"), QUIET],
  // Ledger rows
  "an item selected and completed": [ledger(DONE, select("#5"), complete("#5")), QUIET],
  "an item left open": [ledger(DONE, select("#5")), GAPS(1)],
  "a URL as a reference": [
    ledger(DONE, select(`${APP_URL}/issues/5`), complete(`${APP_URL}/issues/5`)),
    QUIET,
  ],
  "a row with every field": [
    ledger(DONE, select("#5", { host: "h1", idempotency_key: "k1", rubric: { a: 1 }, cost: 1.5 })),
    GAPS(1),
  ],
  "friction of a past retro": [ledger(friction({ ts: "2026-01-07T00:00:00+00:00" }), DONE), QUIET],
  "friction elsewhere": [ledger(DONE, friction({ repo: "b", note: "año — 🚀" })), QUIET],
  "a filing elsewhere": [ledger(DONE, line({ event: "filing", ref: "g", repo: "b" })), QUIET],
  "a dispatch elsewhere": [ledger(DONE, dispatch({ repo: "b" })), QUIET],
  "a signature": [ledger(DONE, friction({ repo: "b", signature: "a:b:c" })), QUIET],
  telemetry: [
    ledger(DONE, ...["usage", "capacity", "quota-sample"].map((event) => line({ event }))),
    QUIET,
  ],
  "gate rows": [ledger(DONE, gate("preflight", "1"), gate("resolved", "1")), QUIET],
  "gate friction": [ledger(DONE, cleared("1", "2", "3")), "action: no retro for app yet"],
  "a daily drop": [ledger(DONE, days(20, 9)), "action: investigate 1 daily ledger drop(s)"],
  "a worktree's name": [ledger(DONE, line({ event: "note", repo: "t3-abcdef12" })), GAPS(1)],
  "a row of no repository": [ledger(DONE, line({ event: "note", repo: undefined })), GAPS(1)],
  "stamps in Z": [ledger((DONE + select("#5")).replaceAll("+00:00", "Z")), GAPS(1)],
  "stamps in a zone": [ledger((DONE + select("#5")).replaceAll("+00:00", "-05:00")), GAPS(1)],
  "a fraction in a row's stamp": [
    ledger(DONE, select("#5", { ts: "2026-01-09T00:00:00.123456+00:00" })),
    GAPS(1),
  ],
  // Lines and files of the ledger folder
  "a partial last row": [ledger(DONE, '{"event":"no'), QUIET],
  "no last newline": [ledger(DONE.trimEnd()), QUIET],
  "a blank line": [ledger(DONE, "\n", select("#5")), GAPS(1)],
  "CRLF rows": [ledger(DONE.replaceAll("\n", "\r\n")), QUIET],
  "a malformed row": [ledger(DONE, "not json\n"), QUIET],
  "an archive": [files({ "ledger.jsonl": "", [`${ARCHIVE}1`]: DONE }), QUIET],
  "a lock file": [files({ "ledger.jsonl.write.lock.sqlite": "" }), QUIET],
  "an old lock": [files({ "ledger.jsonl.lock": "" }), QUIET],
  "the gates' state": [files({ "ledger.jsonl.gates.json": "{}\n" }), QUIET],
  "the other files of the folder": [
    files({ "host-id": "abc\n", "board.json": "{}", "catalog.yaml": "models: []\n" }),
    QUIET,
  ],
};

const at = (now: string | false): Host => ({ ...ledger(DONE), now });
const CALLS: Case[] = [
  ["--full", FULL, ledger(DONE, select("#5"), select("#6")), GAPS(2)],
  ["--repo=app", ["--repo=app"], ledger(DONE), QUIET],
  ["a team and a name", ["--repo", "team/app"], ledger(DONE), QUIET],
  ["a name in capitals", ["--repo", "App"], ledger(DONE), "ok: no retro for App yet"],
  ["a dotted name", ["--repo", "app.js"], ledger(DONE), "ok: no retro for app.js yet"],
  ["the wall clock", APP, at(false), QUIET],
  ["--now in Z", APP, at("2026-01-10T12:00:00Z"), QUIET],
  ["--now in a zone", APP, at("2026-01-10T12:00:00-05:00"), QUIET],
  ["--repo-dir .", HERE, ledger(DONE), QUIET],
  [
    "--repo-dir . with another repository's policy",
    HERE,
    plain(ORCHESTRATION, `${APP_URL}2`),
    QUIET,
  ],
];

const LOCALES: Record<string, Record<string, string>> = {
  "LC_ALL=C": { LC_ALL: "C" },
  "LC_ALL=POSIX": { LC_ALL: "POSIX" },
  "LANG=C": { LANG: "C" },
  "an empty LANG": { LANG: "" },
  "en_US.UTF-8": { LANG: "en_US.UTF-8" },
  "LC_ALL=C.UTF-8": { LC_ALL: "C.UTF-8" },
  "PYTHONUTF8=1": { PYTHONUTF8: "1" },
  "PYTHONIOENCODING=utf-8": { PYTHONIOENCODING: "utf-8" },
  "a terminal's variables": { TERM: "xterm-256color", FORCE_COLOR: "1" },
  "a harness's variables": { T3CODE_THREAD_ID: "t", CODEX_THREAD_ID: "c", CLAUDECODE: "1" },
};
/** Two gaps, which the report without `--full` cuts with an ellipsis. */
const cut = withAssets("# año\n", DONE, select("#5"), select("#6"));

await answers([
  ...Object.entries(CHECKOUTS).map(([name, host]): Case => [name, APP, host, QUIET]),
  ...Object.entries(HOSTS).map(([name, [host, text]]): Case => [name, APP, host, text]),
  ...CALLS,
  [
    "the shipped example in a harness",
    APP,
    { ...withAssets(EXAMPLE, DONE), env: { T3CODE_THREAD_ID: "t" } },
    QUIET,
  ],
  ...Object.entries(LOCALES).flatMap(([name, env]): Case[] => [
    [`${name}, in ASCII`, APP, { ...withAssets("version: 1\n", DONE), env }, QUIET],
    [`${name}, with an ellipsis`, APP, { ...cut, env }, "…"],
  ]),
]);

const SPLIT = "split or ordered ledger";
await defers([
  // The ranking of the backlog, which this command does not reach yet
  ["new friction", APP, ledger(DONE, friction()), RANKING],
  ["a dispatch", APP, ledger(DONE, dispatch()), RANKING],
  ["an old filing", APP, ledger(line({ event: "filing", ref: "g" }), DONE), RANKING],
  [
    "a filed issue",
    APP,
    ledger(
      friction(),
      close("2026-01-09T02:00:00+00:00"),
      line({ event: "filing", ref: "g", issue: "#7", rows: [1] }),
    ),
    RANKING,
  ],
  // Names and stamps another part of the audit leaves to Python
  [
    "a path as a repository",
    APP,
    ledger(DONE, line({ event: "note", repo: "/srv/app" })),
    "repository name needs Python",
  ],
  [
    "a team in a stored name",
    APP,
    ledger(DONE, line({ event: "note", repo: "team/app" })),
    "repository name needs Python",
  ],
  [
    "a thread done in nanoseconds",
    APP,
    finished("2026-01-09T00:00:00.123456789Z"),
    "row stamp needs Python",
  ],
  ["an ordered ledger", APP, files({ "ledger.jsonl.order": "" }), SPLIT],
  ["a split ledger", APP, files({ "ledger.jsonl.usage.jsonl": "" }), SPLIT],
  [
    "daily thresholds of the policy",
    APP,
    plain('- Ledger: {"daily_min_ratio": 0.5}'),
    "daily thresholds need Python",
  ],
  [
    "a policy outside a checkout",
    APP,
    { ...ledger(DONE), work: { "AGENTS.md": "## Orchestration\n\n- Merge-queue: on\n" } },
    "repository name needs the derivation rules",
  ],
  // Arguments
  ["a Unicode name", ["--repo", "año"], ledger(DONE), "flag value needs argparse"],
  ["--now without a zone", APP, at("2026-01-10T12:00:00"), "--now needs argparse"],
  ["--now with a fraction", APP, at("2026-01-10T12:00:00.123456+00:00"), "--now needs argparse"],
  ["--repo-dir ..", [...APP, "--repo-dir", ".."], ledger(DONE), "checkout path needs Python"],
  ["--plans-dir", [...APP, "--plans-dir", "plans"], ledger(DONE), "flag needs argparse"],
  ["--closed-issue", [...APP, "--closed-issue", "#1"], ledger(DONE), "flag needs argparse"],
  ["--claim", [...APP, "--claim", "one"], ledger(LIVE), "not an upstream route"],
  [
    "LC_CTYPE=UTF-8, with an ellipsis",
    APP,
    { ...cut, env: { LANG: "", LC_CTYPE: "UTF-8" } },
    "non-ASCII output outside a UTF-8 locale",
  ],
]);
