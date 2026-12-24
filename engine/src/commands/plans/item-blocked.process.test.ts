import { type Case, NOW, plan, runCases } from "./item-harness.process.test.ts";

// Differential parity for the advisory a change into a blocked or needs-owner state prints (see
// item-harness.process.test.ts): a friction or failure row for one of the row's refs, logged since
// the row was last unblocked, keeps it quiet.
const row = (state: string, ref = ""): string =>
  `| a | First | ${state} | ${ref} | no |  |  |  |  |`;
const PENDING = row("pending");
const BLOCKED = row("blocked");
const REPO = ["Owner thread: t-1", "Repo: o/r"];
const ASSETS = "providers: []\n";
// `NOW` is 02:05:06.123456 UTC; rows are stamped minutes before it.
const at = (minutes: number): string =>
  new Date(Date.parse("2026-02-03T02:05:06Z") - minutes * 60_000)
    .toISOString()
    .replace(".000Z", "+00:00");
const entry = (ref: string, extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ ts: at(30), event: "friction", repo: "r", ref, note: "n", ...extra });
const ledger = (...rows: string[]): string => rows.map((r) => `${r}\n`).join("");
const marker = (times: string): string => `<!-- orch:unblocked ${times} -->`;

const blocked = (name: string, rows: string[], extra: Partial<Case> = {}): Case => ({
  name: `blocked advisory ${name}`,
  args: ["p.md", "a", "--state", "blocked", ...NOW],
  home: { "assets.yaml": ASSETS, "ledger.jsonl": ledger(...rows) },
  files: { "p.md": plan([PENDING], REPO) },
  ...extra,
});
const defers = (name: string, rows: string[], reason: string, extra: Partial<Case> = {}): Case =>
  blocked(name, rows, { defers: true, reason, ...extra });
const assets = (body: string, rows: string[]): Partial<Case> => ({
  home: { "assets.yaml": body, "ledger.jsonl": ledger(...rows) },
});
const withRef = (ref: string, fields = REPO): Partial<Case> => ({
  files: { "p.md": plan([row("pending", ref)], fields) },
});

const cases: Case[] = [
  blocked("with no friction logged", []),
  blocked("in a --json page", [], { args: ["p.md", "a", "--state", "blocked", "--json", ...NOW] }),
  blocked("for a needs-owner state", [], {
    args: ["p.md", "a", "--state", "needs owner", ...NOW],
  }),
  blocked("quiet after friction for the row", [entry("a")]),
  blocked("quiet after a failure for the row", [entry("a", { event: "failure" })]),
  blocked("not quiet after another event", [entry("a", { event: "retro" })]),
  blocked("not quiet after friction of another repository", [entry("a", { repo: "s" })]),
  blocked("not quiet after friction past now", [entry("a", { ts: at(-30) })]),
  blocked("not quiet after friction without a time", [entry("a", { ts: undefined })]),
  blocked("not quiet after friction before the row was unblocked", [entry("a")], {
    files: { "p.md": plan([PENDING], [...REPO, marker(`{"a":"${at(10)}"}`)]) },
  }),
  blocked("quiet after friction since the row was unblocked", [entry("a")], {
    files: { "p.md": plan([PENDING], [...REPO, marker(`{"a":"${at(60)}"}`)]) },
  }),
  blocked("a marker for other rows sets no cutoff", [entry("a")], {
    files: { "p.md": plan([PENDING], [...REPO, marker(`{"b":"${at(10)}"}`)]) },
  }),
  blocked("a marker that is not JSON sets no cutoff", [entry("a")], {
    files: { "p.md": plan([PENDING], [...REPO, marker("{")]) },
  }),
  blocked("a marker that is a list sets no cutoff", [entry("a")], {
    files: { "p.md": plan([PENDING], [...REPO, marker('["a"]')]) },
  }),
  blocked("a marker below the Items table sets no cutoff", [entry("a")], {
    files: { "p.md": plan([PENDING, "", marker(`{"a":"${at(10)}"}`)], REPO) },
  }),
  blocked("quiet after friction at the unblock time", [entry("a")], {
    files: { "p.md": plan([PENDING], [...REPO, marker(`{"a":"${at(30)}"}`)]) },
  }),
  blocked("quiet after friction at now", [entry("a", { ts: at(0) })]),
  blocked("quiet when a later friction is past now", [entry("a"), entry("a", { ts: at(-30) })]),
  blocked("a ledger row whose repository is a number", [entry("a", { repo: 5 })], {
    files: { "p.md": plan([PENDING], ["Owner thread: t-1", "Repo: o/5"]) },
  }),
  blocked("a ledger repository with a path on another ref beside aliases", [], {
    ...assets("preferences:\n  ledger:\n    repo_aliases:\n      x: s\n", [
      entry("b", { repo: "o/r" }),
    ]),
  }),
  blocked("an alias with a space is quoted in the command", [], {
    ...assets("preferences:\n  ledger:\n    repo_aliases:\n      r: s s\n", []),
  }),
  blocked("quiet after friction on a forge ref of the row", [entry("#5")], withRef("#5")),
  blocked("quiet after friction on the pull request form", [entry("PR-5")], withRef("#5")),
  blocked("quiet after friction on the qualified form", [entry("o/r#5")], withRef("o/r#5")),
  blocked("quiet after friction on the qualified form of a bare ref", [entry("o/r#5")], {
    ...withRef("#5"),
  }),
  blocked("quiet after friction on a whole ref around a forge ref", [entry("see #5")], {
    ...withRef("see #5"),
  }),
  blocked("quiet after friction on an issue URL", [entry("https://github.com/o/r/issues/5")], {
    ...withRef("#5"),
  }),
  blocked("quiet after friction on the github.com form", [entry("github.com/o/r#5")], {
    ...withRef("#5"),
  }),
  blocked("quiet after friction on a pull request URL", [entry("https://github.com/o/r/pull/5")], {
    ...withRef("#5"),
  }),
  blocked("a bare forge ref takes the lowercased checkout name", [entry("#5", { repo: "d" })], {
    files: { "p.md": plan([row("pending", "#5")]) },
    git: "https://github.com/o/D.git",
  }),
  blocked("a forge ref of another repository", [entry("#5", { repo: "x" })], withRef("x/x#5")),
  blocked("quiet after friction on a part of a text ref", [entry("y2")], withRef("y1, y2")),
  blocked("quiet after friction on a part after a semicolon", [entry("y2")], withRef("y1; y2")),
  blocked("quiet after friction on the whole text ref", [entry("y one")], withRef("y one")),
  blocked("quiet after friction on the given ref", [entry("#7")], {
    args: ["p.md", "a", "--state", "blocked", "--ref", "#7", ...NOW],
  }),
  blocked("the checkout's origin names the repository", [], {
    files: { "p.md": plan([PENDING]) },
    git: "https://github.com/o/d.git",
  }),
  blocked("a bare forge ref without a Repo field", [entry("#5", { repo: "d" })], {
    files: { "p.md": plan([row("pending", "#5")]) },
    git: "https://github.com/o/d.git",
  }),
  blocked("board.default_repo names the repository", [], {
    ...assets("preferences:\n  board:\n    default_repo: o/q\n", []),
    files: { "p.md": plan([PENDING]) },
  }),
  blocked("an alias renames the repository and the ledger rows", [entry("a")], {
    ...assets("preferences:\n  ledger:\n    repo_aliases:\n      r: s\n", [entry("a")]),
  }),
  blocked("a ledger repository with a path is compared as written", [entry("a", { repo: "o/r" })]),
  blocked("is off by preference", [], {
    ...assets("preferences:\n  plans:\n    warn_blocked_without_friction: false\n", []),
  }),
  blocked("without an assets file", [], { home: {} }),
  blocked("a note on a blocked row adds none", [], {
    args: ["p.md", "a", "--note", "x", ...NOW],
    files: { "p.md": plan([BLOCKED], REPO) },
  }),
  defers(
    "a ledger repository with a path beside aliases",
    [entry("a", { repo: "o/r" })],
    "ledger repository with a path",
    assets("preferences:\n  ledger:\n    repo_aliases:\n      x: s\n", [
      entry("a", { repo: "o/r" }),
    ]),
  ),
  defers("an unblock time with a fraction", [entry("a")], "a timestamp needs Python", {
    files: { "p.md": plan([PENDING], [...REPO, marker('{"a":"2026-02-03T01:00:00.5+00:00"}')]) },
  }),
  defers("a friction time that is not text", [entry("a", { ts: 5 })], "not text"),
  defers("a rolled-up ledger", [], "rotated ledger segments", {
    home: { "assets.yaml": ASSETS, "ledger.jsonl": "", "ledger.jsonl.rollup": "" },
  }),
  defers("a repository outside a checkout", [], "repository name needs the derivation rules", {
    files: { "p.md": plan([PENDING]) },
  }),
];

await runCases(cases);
