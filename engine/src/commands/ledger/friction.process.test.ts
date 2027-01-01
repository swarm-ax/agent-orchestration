import { symlinkSync, chmodSync } from "node:fs";
import { join } from "node:path";

import { pythonRegex } from "../../parity/regex.ts";
import { close, ledger, pick, row, routes, rub } from "./builders.process.test.ts";
import {
  c,
  checkCli,
  checkout,
  d,
  fifo,
  git,
  root0,
  runCases,
  rx,
  type Case,
} from "./harness.process.test.ts";

// `log --event friction`, and the state around the write of the friction, select --ref and
// complete --ref routes, each against the real orch.py. A `d` case defers and writes nothing.
const cases: Case[] = [
  ...["WT-self", "WT-a"].flatMap((repo) =>
    [false, true].map((explicit) =>
      c(
        `friction policy for ${repo}, explicit directory ${explicit}`,
        [
          rub(
            { repo: null, category: null, severity: null },
            ...(explicit ? ["--repo-dir", "."] : []),
          ),
        ],
        {
          setup(box) {
            checkout(box);
            git(box, "remote", "add", "origin", `git@h:${repo}.git`);
          },
          home: {
            "assets.yaml":
              "preferences:\n  ledger:\n    repo_aliases:\n      WT-self: WT-self\n      WT-a: WT-b\n      WT-b: WT-a\n",
          },
          work: {
            "AGENTS.md":
              '## Orchestration\n\n- Ledger: {"friction_default_category":"agents-md","friction_default_severity":"P1"}\n',
          },
          has: rx`"category":"agents-md","severity":"P1"`,
        },
      ),
    ),
  ),
  c("friction with the required flags", [rub()], {
    has: rx`^\{"ts":"2026-01-01T00:00:00\+00:00","event":"friction","repo":"r","component":"project","ref":"item-1","category":"navigation","severity":"P2","note":"A short note","ref_identity":\{"version":1,"kind":"local","namespace":"r","local_id":"item-1"\},"host_id":"0123456789abcdef0123456789abcdef","idempotency_key":"[0-9a-f]{32}","skill_version":"\d+\.\d+\.\d+"\}\n\Z`,
  }),
  c("friction linked to an issue", [rub({}, "--issue", "#7")], {
    has: rx`"note":"A short note","issue":"#7","ref_identity"`,
  }),
  c("friction with the largest issue number it takes", [rub({}, "--issue", "#999999999")]),
  c("friction that is unlinked", [rub({}, "--unlinked")], {
    has: rx`"note":"A short note","unlinked":true,"ref_identity"`,
  }),
  d("friction with an issue and unlinked clash", [rub({}, "--issue", "#3", "--unlinked")]),
  c("friction with flags glued by =", [
    [
      "log",
      "--event=friction",
      "--repo=r",
      "--ref=a.b",
      "--note=hello there",
      "--category=refusal",
      "--severity=P0",
      "--now=2026-03-04T05:06:07Z",
      "--surface=conversation",
    ],
  ]),
  ...[
    "navigation",
    "automated-checks",
    "coding-standards",
    "agents-md",
    "tool-economy",
    "no-ops",
    "information-access",
    "refusal",
    "unknown",
  ].map((category) => c(`friction category ${category}`, [rub({ category })])),
  ...["P0", "P1", "P2", "P3"].map((severity) =>
    c(`friction severity ${severity}`, [rub({ severity })]),
  ),
  ...[
    "x",
    "error: the gate failed",
    "a=b and c=d",
    "it's fine (really)",
    "assistant says no",
    'quoted "words", here; and there!',
    "what? a_b-c",
    "tests pass without a separator",
    [...Array<string>(19).fill("w".repeat(7)), "w".repeat(8)].join(" "),
    "a".repeat(39) + " " + "b".repeat(39),
  ].map((note, index) => c(`friction note ${String(index)}`, [rub({ note })])),
  c("friction twice appends twice", [rub(), rub()]),
  c("friction after a select and a complete", [pick(), close(), rub()]),
  c("friction in a ledger that lacks its final newline", [rub()], {
    home: { "ledger.jsonl": '{"half":' },
  }),
  c("friction next to an existing lock file", [rub()], {
    home: { "ledger.jsonl.write.lock.sqlite": "" },
  }),
  c("friction by a repo that is not the checkout's", [rub({ repo: "other.repo-1" })], {
    setup: checkout,
  }),
  c("friction with the named surface", [rub({ surface: "conversation" })]),
  // friction: the refusals Python decides before it writes
  c("friction without a ref", [rub({ ref: null })]),
  c("friction without a note", [rub({ note: null })]),
  c("friction without either", [rub({ ref: null, note: null })]),
  c("friction with a blank note", [rub({ note: "   " })]),
  c("friction with a blank ref", [rub({ ref: " " })]),
  c("friction without a ref still needs no host identity", [rub({ ref: null })], { state: false }),
  c("a friction refusal leaves an existing ledger alone", [rub({ note: null })], {
    ...ledger(row({})),
  }),
  c("friction refusals read the ledger path no further", [rub({ note: null })], {
    setup: (box) => fifo(join(box.home, "ledger.jsonl")),
  }),
  // defer: friction defaults, redaction and everything the port does not decide
  c("friction without a category", [rub({ category: null })]),
  c("friction without a severity", [rub({ severity: null })]),
  c("friction with neither default", [rub({ category: null, severity: null })]),
  ...["instructions", "Navigation", "nav", "other", "P2"].map((category) =>
    c(`friction category ${category}`, [rub({ category })]),
  ),
  ...["P4", "p2", "high", "2", "P9"].map((severity) =>
    c(`friction severity ${severity}`, [rub({ severity })]),
  ),
  // `_clean_note`: each rewrite, the order they run in, and the cut after them
  ...[
    "see /etc/passwd now",
    "run ./build.sh then ../x/y/ and ~/z/w",
    "in C:\\tmp\\a.txt or \\\\host\\share",
    "a/b stays, and a lone / does not",
    "token: abc",
    "password=hunter2 here",
    "my session: expired",
    "user: please do it",
    "prompt: be brief",
    "keep this. System Prompt = all of this",
    "ghp_" + "a".repeat(12),
    "key sk-abcdefghijkl",
    "AKIA" + "A".repeat(12),
    "xoxb-" + "1".repeat(12),
    "a".repeat(40),
    "a_b-c=" + "d".repeat(36),
    "w".repeat(160),
    "w ".repeat(100),
    "w".repeat(161),
    "word ".repeat(31) + "/a/long/path/at/the/end/of/the/note.txt",
    " leading",
    "trailing ",
    "two  spaces",
    "100% & more {x} at@sign back`tick",
  ].map((note, index) => c(`friction cleaned note ${String(index)}`, [rub({ note })])),
  c("friction with a cleaned note and no category", [rub({ note: "see /a/b", category: null })]),
  // Replay both engines from the same tree. A supported note uses the usual writer and redactor.
  c("friction with a URL in the note", [rub({ note: "see https://me:pw@example.test/a" })], {
    has: rx`"note":"see https:me:<redacted>@example\.test/a"`,
  }),
  c(
    "friction with a URL in a glued note and policy defaults",
    [rub({ note: null, category: null, severity: null }, "--note=see https://example.test/jobs/2")],
    { has: rx`"note":"see https:2"` },
  ),
  d("friction with a URL note and a ref whose credentials need Python", [
    rub({ ref: "https://me:pw@github.com/o/r/pull/5", note: "see https://example.test/jobs/2" }),
  ]),
  d("friction with a tab in the note", [rub({ note: "a\tb" })]),
  c("friction with a non-ASCII note", [rub({ note: "caf\u00e9" })]),
  ...[
    ["Owner/Repo.Name#7", "owner/repo.name#7"],
    ["https://GitHub.com/Owner/Repo/issues/7/", "owner/repo#7"],
    ["https://redirect.github.com/Owner/Repo/issues/7", "owner/repo#7"],
    [" #7 ", "#7"],
    ["#2147483647", "#2147483647"],
  ].map(([issue = "", normalized = ""]) =>
    c(`friction normalizes --issue ${issue}`, [rub({}, "--issue", issue)], {
      has: pythonRegex(`"issue":"${normalized.replaceAll(".", "[.]")}"`),
    }),
  ),
  ...[
    "7",
    "#0",
    "#07",
    "#2147483648",
    "#-1",
    "# 7",
    "issue-7",
    "#x",
    "owner/..#7",
    "owner/repo/sub#7",
  ].map((issue) => c(`friction refuses --issue ${issue}`, [rub({}, "--issue", issue)])),
  c(
    "friction normalizes an issue URL passed with =",
    [rub({}, "--issue=https://github.com/owner/repo/issues/7")],
    { has: rx`"issue":"owner/repo#7"` },
  ),
  d("friction defers an unrecognized issue URL", [
    rub({}, "--issue", "https://github.com/owner/repo/pull/7"),
  ]),
  c("friction prints defaults and redaction before refusing an invalid issue", [
    rub({ category: null, note: "see /a/b" }, "--issue", "7"),
  ]),
  d("friction leaves Unicode issue repository matching to Python", [
    rub({}, "--issue", "owner/K#7"),
  ]),
  c("friction without a repo", [rub({ repo: null })]),
  ...["a/b", "o/widget/", "/x/y/widget", "a/b/..", "./b", "a\\b"].map((repo) =>
    c(`friction repo ${JSON.stringify(repo)}`, [rub({ repo })]),
  ),
  ...[".hidden", "o/.hidden", "o/a b", "/", "a b", "a".repeat(81)].map((repo) =>
    c(`friction repo ${JSON.stringify(repo)}`, [rub({ repo })]),
  ),
  // Route                              Answer                    Forbidden effects
  // Parsed attempt-only metadata       Append friction fields    Copying the ignored metadata
  // Event-incompatible stage/revert    Refuse before checkout    Opening a ledger or lock
  // Invalid syntax or unported options Defer unchanged           Creating any artifact
  ...[
    ["--complexity", "trivial"],
    ["--outcome", "incomplete"],
    ["--role", "reviewer"],
    ["--handback"],
    ["--ui"],
  ].map((flags) => c(`friction ignores ${flags.join(" ")}`, [rub({}, ...flags)])),
  c(
    "friction keeps its own fields alongside ignored attempt flags",
    [
      rub(
        { component: "skill:other", "run-id": "turn-1" },
        "--issue",
        "#7",
        "--catalog",
        "unused",
        "--findings",
        "3",
        "--unflagged",
        "2",
        "--risk",
        "high",
        "--provider",
        "pool-a",
        "--model",
        "m",
        "--effort",
        "low",
        "--requested",
        "invalid",
        "--effective",
        "invalid",
        "--service-tier",
        "ignored",
        "--surface-rule",
        "bounded-work",
        "--reviewer",
        "r",
        "--failure-class",
        "infra",
        "--rubric",
        "invalid",
        "--provisional",
      ),
    ],
    { has: rx`"component":"skill:other"[^\n]*"issue":"#7","run_id":"turn-1"` },
  ),
  ...[
    ["--failure-stage", "dispatch"],
    ["--pr-head", "abc1234"],
    ["--revert-sha", "abc1234"],
    ["--pr-head", "abc1234", "--failure-stage", "delegate", "--outcome", "failed"],
  ].map((flags) =>
    c(`friction refuses ${flags.join(" ")} before opening the ledger`, [rub({}, ...flags)], {
      setup: (box) => fifo(join(box.home, "ledger.jsonl")),
    }),
  ),
  ...[["--dry-run"], ["--full"], ["--phase", "start"]].map((flags) =>
    d(`friction with ${flags.join(" ")}`, [rub({}, ...flags)]),
  ),
  c("argparse rejects invalid friction metadata", [rub({}, "--role", "invalid")]),
  c("friction with a relative --assets", [rub({}, "--assets", "a.yaml")]),
  d("friction with a note that starts with a dash", [rub({ note: "-x" })]),
  d("friction with a value that is empty", [rub({ note: "" })]),
  d("friction with a NUL in the note", [rub({ note: "a\u0000b" })]),
  d("friction with a prototype name as a flag", [rub({}, "--__proto__", "x")]),
  c("friction with an unknown category", [rub({ category: "constructor" })]),
  c("an attempt ignores a friction category", [pick({}, "--category", "navigation")]),
  ...[
    ["--note", "x"],
    ["--severity", "P2"],
    ["--issue", "#7"],
    ["--unlinked"],
    ["--component", "project"],
  ].map((flags) => c(`a select with ${flags[0] ?? ""}`, [pick({}, ...flags)])),
  c("revert derives the repo outside a checkout", [
    ["log", "--event", "revert", "--ref", "x", "--now", "2026-01-01T00:00:00+00:00"],
  ]),
  d("a retro is not ported", [["log", "--event", "retro", "--repo", "r"]]),
  ...routes.map(({ name, run, more }) =>
    c(`${name}: an AO_HOST_ID with spaces and non-ASCII`, [run], {
      ...more,
      env: () => ({ AO_HOST_ID: "hôte local" }),
    }),
  ),
  // defer: state around the write, for the friction and the ref routes alike
  ...routes.flatMap(({ name, run, more, anchored, also }) => [
    d(`${name}: a ledger that is a dangling link`, [run], {
      setup: (box) => symlinkSync("gone", join(box.home, "ledger.jsonl")),
    }),
    d(`${name}: a lock file that is a link`, [run], {
      ...more,
      setup: (box) => symlinkSync("gone", join(box.home, "ledger.jsonl.write.lock.sqlite")),
    }),
    d(`${name}: a lock file that is a FIFO`, [run], {
      ...more,
      setup: (box) => fifo(join(box.home, "ledger.jsonl.write.lock.sqlite")),
    }),
    d(`${name}: a read-only assets directory`, [run], {
      ...more,
      skip: root0,
      setup: (box) => chmodSync(box.home, 0o555),
    }),
    c(`${name}: no explicit ledger location with --now`, [run], {
      ...more,
      assetsAt: ".config/agent-orchestration/assets.yaml",
      unset: ["AGENT_ORCHESTRATION_ASSETS"],
    }),
    ...(anchored === undefined
      ? []
      : [
          d(`${name}: GIT_OBJECT_DIRECTORY would be dropped`, [anchored], {
            ...(also ?? more),
            env: () => ({ GIT_OBJECT_DIRECTORY: "/nonexistent" }),
          }),
        ]),
  ]),
];

await runCases(cases);

await checkCli(
  c("friction with attempt metadata takes the native CLI path", [
    rub({ component: "skill:other" }, "--outcome", "failed", "--unlinked"),
  ]),
);
await checkCli(
  c(
    "friction rejects an incompatible flag through the CLI",
    [rub({}, "--failure-stage", "dispatch")],
    { setup: (box) => fifo(join(box.home, "ledger.jsonl")) },
  ),
  { pythonExit: 1 },
);
