import {
  board,
  emptyPage,
  emptyThreads,
  longId,
  pad,
  runCases,
  snap,
  tick,
  type Case,
} from "./harness.process.test.ts";

const OWNED =
  "## Current state\n\n| ID | Item | State | PR / issue | Needs owner | Asked at | Rejected decisions |\n" +
  "|-|-|-|-|-|-|-|\n" +
  '| q1 | Q | pending | #4 | yes: which? | 2026-03-01T00:00:00+00:00 | ["0f"] |\n';
const jsonTime = ["--now", "2026-03-01T03:30:00+00:00"];
const planMtime = Date.parse("2026-03-01T00:00:00+00:00") / 1000;

const cases: Case[] = [
  board("no arguments", []),
  board("owner conversation", ["--mine", "owner-1"]),
  board("owner conversation glued", ["--mine=owner-1"]),
  board("longest owner id", ["--mine", longId]),
  board("claim nudges", ["--nudge"]),
  board("missing plans folder", ["--plans-dir", "missing"]),
  board("missing plans folder glued", ["--plans-dir=missing"]),
  board("missing plans folder with a slash", ["--plans-dir", "missing/"]),
  board("missing plans folder below home", ["--plans-dir", "../home/nested/plans"]),
  board("missing plans folder is home's child", ["--plans-dir", "../home/plans/../other"]),
  board("default assets location", [], { defaultAssets: true }),
  board("assets outside home", [], { assetsAt: "work/elsewhere/assets.yaml" }),
  board("invalid owner id with a space", ["--mine", "two words"]),
  board("empty owner id", ["--mine="]),
  board("owner id with a comma", ["--mine", "a,b"]),
  board("owner id with a pipe", ["--mine", "a|b"]),
  board("owner id too long", ["--mine", longId + "x"]),
  board("all without models", ["--all"]),
  board("all beats the owner check", ["--all", "--mine", "two words"]),
  board("nudge and publish", ["--nudge", "--publish", "board.json"]),
  board("nudge and publish glued", ["--nudge", "--publish=board.json"]),
  board("owner check beats nudge and publish", [
    "--mine",
    "two words",
    "--nudge",
    "--publish",
    "board.json",
  ]),

  board("json without a plans folder", ["--json"]),
  board("json refusal for a malformed owner ID defers", ["--json", "--mine", "bad id"], {
    defers: true,
  }),
  board("json refusal for an empty owner ID defers", ["--json", "--mine="], {
    defers: true,
  }),
  board("json with owner questions", ["--json", "--mine", "owner-1", ...jsonTime], {
    home: { "plans/asked.md": "Owner thread: owner-1\n\n" + OWNED, "plans/note.md": "# Brief\n" },
    planMtime,
  }),
  board("json exceptions", ["--json", "--exceptions", ...jsonTime], {
    home: {
      "plans/asked.md": '<!-- orch:paused {"item q1":"waiting"} -->\n' + OWNED,
      "plans/empty.md": "## Current state\n",
      "plans/ready.md": OWNED.replace("yes: which?", "no"),
    },
    planMtime,
  }),
  board("json requires Python before a paginated response", ["--json", ...jsonTime], {
    home: { "plans/wide.md": OWNED.replace("which?", "x".repeat(17_000)) },
    planMtime,
    defers: true,
    reason: "board JSON pagination needs Python",
  }),
  board("json reserves cursor space at the page limit", ["--json", ...jsonTime], {
    home: {
      "plans/wide.md":
        "## Current state\n\n| ID | Item | State | Needs owner | Note |\n" +
        "| --- | --- | --- | --- | --- |\n" +
        `| a1 | A | pending | no | ${"x".repeat(15_599)} |\n`,
    },
    planMtime,
    defers: true,
    reason: "board JSON pagination needs Python",
  }),
  board("json with a configured language", ["--json"], {
    home: { "assets.yaml": "preferences: {board: {language: fr-CA}}\n" },
  }),
  board(
    "json defers before owner acknowledgement",
    ["--json", "--mine", "owner-1", "--ack-version", "1.0.0"],
    {
      home: { "plans/asked.md": OWNED },
      defers: true,
    },
  ),
  board("full", ["--full"]),
  board("models", ["--models"]),
  board("version acknowledgement without a plans folder", [
    "--mine",
    "o",
    "--ack-version",
    "1.0.0",
  ]),
  board("version acknowledgement without an owner", ["--ack-version", "1.0.0"]),
  board("version acknowledgement over a plans folder", ["--mine", "o", "--ack-version", "1.0.0"], {
    files: { "p/x.md": "# x\n" },
    home: { "plans/x.md": "# x\n" },
    mutates: true,
  }),
  board("real host: version acknowledgement without an owner", ["--ack-version", "1.0.0"], {
    home: { "assets.yaml": "providers: []\n" },
  }),
  board("real host: all without models", ["--all"], {
    home: { "assets.yaml": 'followups:\n  - note: "!later"\n', "ledger.jsonl": "{}\n" },
  }),
  board("real host: invalid owner id", ["--mine", "a b"], {
    home: { "assets.yaml": "providers: []\n" },
  }),
  board("real host: nudge and publish", ["--nudge", "--publish", "board.json"], {
    home: { "assets.yaml": "providers: []\n" },
  }),
  board("real host: policy overrides Board", ["--all"], {
    home: { "assets.yaml": "providers: []\n" },
    files: { ".agents/orchestration.md": "- Board: {language: es}\n" },
    defers: true,
  }),
  board("real host: another owner id length", ["--all"], {
    home: { "assets.yaml": "preferences: {board: {thread_id_max_chars: 5}}\n" },
    defers: true,
  }),
  board("repo filter", ["--repo", "work"], { defers: true }),
  board("available", ["--available", "a:b"], { defers: true }),
  board("hidden now", ["--now", "2026-01-01T00:00:00Z"]),
  board("abbreviated flag", ["--min", "o"], { defers: true }),
  board("help", ["--help"], { defers: true }),
  board("short help", ["-h"], { defers: true }),
  board("positional", ["plan"], { defers: true }),
  board("repeated flag", ["--mine", "a", "--mine", "b"]),
  board("repeated flag glued", ["--mine", "two words", "--mine=owner-1"]),
  board("repeated switch", ["--full", "--full"]),
  board("repeated json switch", ["--json", "--json"]),
  board(
    "repeated now keeps last",
    ["--json", "--mine", "owner-1", "--now", "2026-01-01T00:00:00+00:00", ...jsonTime],
    {
      home: { "plans/asked.md": "Owner thread: owner-1\n\n" + OWNED, "plans/note.md": "# Brief\n" },
      planMtime,
    },
  ),
  board("repeated plans-dir keeps last", [
    "--plans-dir",
    "first-missing",
    "--plans-dir",
    "second-missing",
  ]),
  board("repeated plans-dir empty earlier defers", ["--plans-dir", "", "--plans-dir", "missing"], {
    defers: true,
  }),
  board("repeated unported repo flag defers", ["--repo", "a", "--repo", "b"], { defers: true }),
  board("non-ASCII owner id", ["--mine", "caf\u00e9"], { defers: true }),
  board("owner id that starts with a dash", ["--mine", "-x"], { defers: true }),
  board("owner id missing", ["--mine"], { defers: true }),
  board("publish alone writes a file", ["--publish", "board.json"]),
  board("empty publish path", ["--nudge", "--publish", ""], { defers: true }),
  board("empty plans path", ["--plans-dir", ""], { defers: true }),
  board("tilde plans path", ["--plans-dir", "~/plans"], { defers: true }),
  board("double slash plans path", ["--plans-dir", "//tmp/none"], { defers: true }),
  board("existing plans folder", ["--plans-dir", "."], { defers: true }),
  board("plans folder is a file", ["--plans-dir", "file"], { files: { file: "x" }, defers: true }),
  board("plans folder below a file", ["--plans-dir", "file/x"], {
    files: { file: "x" },
    defers: true,
  }),
  board("dangling plans folder", ["--plans-dir", "gone"], {
    links: { gone: "no-such-target" },
    defers: true,
  }),
  board("long plans folder name", ["--plans-dir", "n".repeat(130)], { defers: true }),
  board("non-ASCII plans folder name", ["--plans-dir", "caf\u00e9"], { defers: true }),
  board("assets file present", [], { home: { "assets.yaml": "providers: []\n" } }),
  board("linked plans", ["--full"], {
    home: { "notes/shared.md": OWNED },
    homeLinks: { "plans/first.md": "../notes/shared.md", "plans/second.md": "first.md" },
    // Python indexes two names of one plan once.
    defers: true,
    reason: "linked plans need Python",
  }),
  board("linked plan", ["--full"], {
    home: { "notes/shared.md": OWNED, "plans/plain.md": "# brief\n" },
    homeLinks: { "plans/first.md": "../notes/shared.md" },
  }),
  board("dangling linked plan", [], {
    home: { "plans/plain.md": "# brief\n" },
    homeLinks: { "plans/gone.md": "../notes/none.md" },
    defers: true,
    reason: "plan is a dangling link or unreadable",
  }),
  board("owner-question columns", ["--full"], { home: { "plans/asked.md": OWNED } }),
  board("plans folder present", [], { home: { "plans/x.md": "# x\n" } }),
  board("ledger present", [], { home: { "ledger.jsonl": "" }, defers: true }),
  board("worktree summary present", [], { home: { ".worktrees-abc.json": "{}\n" }, defers: true }),
  board("dangling assets", [], { homeLinks: { "assets.yaml": "no-such-target" }, defers: true }),
  board("dangling ledger", [], { homeLinks: { "ledger.jsonl": "no-such-target" }, defers: true }),
  board("dangling plans", [], { homeLinks: { plans: "no-such-target" }, defers: true }),
  board("config directory is a file", [], {
    defaultAssets: true,
    home: { ".config": "not a directory\n" },
    defers: true,
  }),
  board("repo policy in the checkout", [], {
    files: { ".agents/orchestration.md": "# Orchestration policy\n" },
    defers: true,
  }),
  board("AGENTS.md in the checkout", [], { files: { "AGENTS.md": "# Agents\n" }, defers: true }),
  board("policy is a dangling link", [], {
    links: { "AGENTS.md": "no-such-target" },
    defers: true,
  }),
  board("policy below a file", [], { files: { ".agents": "x" }, defers: true }),

  tick("no arguments", []),
  tick("invalid owner id", ["--mine", "two words"]),
  tick("owner id with a flag in front", ["--mine", "a|b", "x.threads.json"]),
  tick("managed without a snapshot", ["--managed"]),
  tick("managed with a plain snapshot name", ["--managed", "x.json"]),
  tick("managed with two snapshots", ["--managed", "a.threads.json", "b.threads.json"]),
  tick("managed with a harness", ["--managed", "--from", "t3", "x.threads.json"]),
  tick("managed with a batch snapshot", ["--managed", "x.threads.json", "--snapshot", "y.json"]),
  tick("managed after the snapshot", ["x.json", "--managed"]),
  tick("harness without listings", ["--from", "t3"]),
  tick("codex without listings", ["--from=codex"]),
  tick("harness and batch snapshot", ["--from", "t3", "--snapshot", "x.json"]),
  tick("harness and batch snapshot with a listing", ["--from", "t3", "--snapshot", "x.json", "l"]),
  tick("batch snapshot with a positional", ["--snapshot", "x.json", "y.json"]),
  tick("two positionals", ["a.json", "b.json"]),
  tick("plans folder with a positional", ["--plans-dir", "p", "x.threads.json"]),
  tick("owner id with a positional", ["--mine", "owner", "x.threads.json"]),
  tick("plans folder alone", ["--plans-dir", "p"]),
  tick("missing listing", ["--from", "t3", "missing.json"]),
  tick("missing listing glued", ["--from=t3", "missing.json"]),
  tick("missing first listing", ["--from", "t3", "missing.json", "present.json"], {
    files: { "present.json": emptyPage },
  }),
  tick("missing batch snapshot", ["--snapshot", "missing.json"]),
  tick("missing batch snapshot with an owner", ["--snapshot", "missing.json", "--mine", "o"]),
  tick("missing batch snapshot with a plans folder", ["--snapshot", "m.json", "--plans-dir", "p"]),
  tick("missing snapshot", ["missing.threads.json"]),
  tick("missing snapshot with another name", ["missing.json"]),
  tick("missing managed snapshot", ["--managed", "missing.threads.json"]),
  tick("missing snapshot in a missing folder", ["no/such/dir/x.threads.json"]),
  tick("empty conversation snapshot", ["--snapshot", "empty.json"], {
    files: { "empty.json": emptyThreads },
  }),
  tick("empty conversation snapshot with an owner", ["--snapshot", "empty.json", "--mine", "o"], {
    files: { "empty.json": emptyThreads },
  }),

  tick("codex listing", ["--from", "codex", "missing.json"]),
  tick("snapshot that is not JSON", ["--snapshot", "bad.json"], {
    files: { "bad.json": "{" },
    defers: true,
  }),
  tick("snapshot with a byte order mark", ["--snapshot", "bom.json"], {
    files: { "bom.json": "\ufeff" + emptyThreads },
    defers: true,
  }),
  tick("snapshot above the size cap", ["--snapshot", "big.json"], {
    files: { "big.json": pad(emptyThreads, 1_100_000) },
    defers: true,
  }),
  tick("snapshot is a FIFO", ["--snapshot", "pipe.json"], { fifos: ["pipe.json"], defers: true }),
  tick("snapshot is /dev/zero", ["--snapshot", "zero.json"], {
    links: { "zero.json": "/dev/zero" },
    defers: true,
  }),
  tick("snapshot is a directory", ["--snapshot", "."], { defers: true }),
  tick("empty snapshot beside a plans folder", ["--snapshot", "empty.json", "--plans-dir", "p"], {
    files: { "empty.json": emptyThreads, "p/x.md": "# x\n" },
    mutates: true,
    clock: true,
  }),
  tick("snapshot is a dangling link", ["--snapshot", "gone.json"], {
    links: { "gone.json": "no-such-target" },
    defers: true,
  }),
  tick("existing single snapshot", ["x.threads.json"], {
    files: { "x.threads.json": emptyThreads },
    defers: true,
  }),
  tick("plan without a snapshot", ["x.threads.json"], {
    files: { "x.md": "# x\n" },
    defers: true,
  }),
  tick("single snapshot below a file", ["file/x.threads.json"], {
    files: { file: "x" },
    defers: true,
  }),
  tick("single snapshot is a dangling link", ["gone.threads.json"], {
    links: { "gone.threads.json": "no-such-target" },
    defers: true,
  }),
  tick("tilde snapshot", ["~/x.threads.json"], { defers: true }),
  tick("double slash snapshot", ["//tmp/none.threads.json"], { defers: true }),
  tick("repo policy", ["--repo", ".", "x.threads.json"], { defers: true }),
  tick("assets flag", ["--assets", "a.yaml", "x.threads.json"], { defers: true }),
  tick("full", ["--full", "x.threads.json"]),
  tick("unknown harness", ["--from", "slack", "x.json"], { defers: true }),
  tick("abbreviated flag", ["--snap", "x.json"], { defers: true }),
  tick("help", ["--help"]),
  tick("short help", ["-h"]),
  tick("positionals split by a flag", ["a.json", "--mine", "o", "b.json"], { defers: true }),
  tick("repeated flag", ["--snapshot", "a.json", "--snapshot", "b.json"]),
  tick("repeated mine keeps last", [
    "--mine",
    "two words",
    "--mine",
    "owner-1",
    "--snapshot",
    "missing.json",
  ]),
  tick("repeated full switch", ["--full", "--full", "x.threads.json"]),
  tick("repeated from keeps last", ["--from", "codex", "--from", "t3", "missing.json"]),
  tick(
    "repeated from invalid earlier choice defers",
    ["--from", "slack", "--from", "t3", "missing.json"],
    {
      defers: true,
    },
  ),
  tick("repeated snapshot empty earlier defers", ["--snapshot", "", "--snapshot", "missing.json"], {
    defers: true,
  }),
  tick("repeated unported repo flag defers", ["--repo", "a", "--repo", "b", "x.threads.json"], {
    defers: true,
  }),
  tick("empty batch snapshot", ["--snapshot", ""], { defers: true }),
  tick("empty plans folder beside a refusal", ["--plans-dir", "", "x.json", "y.json"], {
    defers: true,
  }),
  tick("assets file present", ["x.threads.json"], {
    home: { "assets.yaml": "providers: []\n" },
    defers: true,
  }),
  tick("repo policy in the checkout", ["x.threads.json"], {
    files: { ".agents/orchestration.md": "# Orchestration policy\n" },
    defers: true,
  }),

  snap("no arguments", []),
  snap("harness without listings", ["--from", "t3"]),
  snap("out without listings", ["--out", "snapshot.json"]),
  snap("codex without listings", ["--from=codex"]),
  snap("listing without a harness", ["listing.json"]),
  snap("listing without a harness beside out", ["listing.json", "--out", "snapshot.json"]),
  snap("missing listing", ["--from", "t3", "missing.json"]),
  snap("missing listing glued", ["--from=t3", "missing.json"]),
  snap("missing listing beside out", ["--from", "t3", "missing.json", "--out", "snapshot.json"]),
  snap("missing listing before the harness", ["missing.json", "--from", "t3"]),
  snap("missing first listing", ["--from", "t3", "missing.json", "present.json"], {
    files: { "present.json": emptyPage },
  }),
  snap("one empty T3 page", ["--from", "t3", "page.json"], { files: { "page.json": emptyPage } }),
  snap("one empty T3 page with spacing", ["--from=t3", "page.json"], {
    files: { "page.json": '{ "total" : 0,\n "threads" : [] , "nextCursor" : null }\n' },
  }),

  snap("codex missing rollout", ["--from", "codex", "missing.json"]),
  snap("unknown harness", ["--from", "slack", "x.json"]),
  snap("listing that is not JSON", ["--from", "t3", "page.json"], {
    files: { "page.json": "nope" },
  }),
  snap("listing is a directory", ["--from", "t3", "."], { defers: true }),
  snap("empty listing name", ["--from", "t3", ""], { defers: true }),
  snap("listing is a FIFO", ["--from", "t3", "pipe.json"], { fifos: ["pipe.json"], defers: true }),
  snap("listing is /dev/zero", ["--from", "t3", "zero.json"], {
    links: { "zero.json": "/dev/zero" },
    defers: true,
  }),
  snap("listing is a dangling link", ["--from", "t3", "gone.json"], {
    links: { "gone.json": "no-such-target" },
    defers: true,
  }),
  snap("listing below a file", ["--from", "t3", "file/x.json"], {
    files: { file: "x" },
    defers: true,
  }),
  snap("tilde listing", ["--from", "t3", "~/x.json"], { defers: true }),
  snap("repo policy flag", ["--from", "t3", "--repo", ".", "x.json"], {
    files: { "x.json": emptyPage },
  }),
  snap("empty out path", ["--from", "t3", "x.json", "--out", ""], {
    files: { "x.json": emptyPage },
  }),
  snap("help", ["--help"]),
  snap("short help", ["-h"]),
  snap("abbreviated flag", ["--fro", "t3", "x.json"], { defers: true }),
  snap("assets file present", ["--from", "t3", "missing.json"], {
    home: { "assets.yaml": "providers: []\n" },
  }),
  snap("repo policy in the checkout", ["--from", "t3", "missing.json"], {
    files: { "AGENTS.md": "# Agents\n" },
  }),
];

await runCases(cases);
