import { type Case, HEAD, NOW, plan, runCases, SEP } from "./item-harness.process.test.ts";

// Differential parity for the retro advisory a done transition prints (see item-harness.process.test.ts):
// the friction, retro and filing rows of the ledger beside the assets decide whether a retro is due.
const STATE = "| a | First | pending |  | no |  |  |  |  |";
const DONE = "| a | First | done |  | no |  |  |  |  |";
const REPO = ["Owner thread: t-1", "Repo: o/r"];
// `NOW` is 02:05:06.123456 UTC; rows are stamped minutes before it.
const at = (minutes: number): string =>
  new Date(Date.parse("2026-02-03T02:05:06Z") - minutes * 60_000)
    .toISOString()
    .replace(".000Z", "+00:00");
const line = (row: Record<string, unknown>): string => JSON.stringify(row);
const friction = (severity: string, repo = "r", extra: Record<string, unknown> = {}): string =>
  line({ ts: at(30), event: "friction", repo, ref: "#1", note: "n", severity, ...extra });
const retro = (phase: string, minutes: number, extra: Record<string, unknown> = {}): string =>
  line({ ts: at(minutes), event: "retro", repo: "r", phase, claim: "c1", ...extra });
const filing = (rows: number[], extra: Record<string, unknown> = {}): string =>
  line({ ts: at(120), event: "filing", repo: "r", ref: "g1", rows, ...extra });
const ledger = (...rows: string[]): string => rows.map((r) => `${r}\n`).join("");
const THREE = [friction("P1"), friction("P2"), friction("P3")];
const DECIDED = plan(
  [
    `| a | First | pending |  | no |  |  |  |  | [{"at": "2026-01-01T00:00:00+00:00", "text": "Use B", "source": null}] |`,
  ],
  REPO,
  `${HEAD} Decisions |`,
  `${SEP} --- |`,
);
const renamed = (repo: string): string[] => THREE.map((r) => r.replace('"r"', `"${repo}"`));
const UNNAMED = THREE.map((r) => r.replace('"repo":"r",', ""));
const policy = (retroOptions: string): string => `## Orchestration\n- Retro: ${retroOptions}\n`;

const WT = "t3-0a1b2c3d";
const ALIASES = "preferences:\n  ledger:\n    repo_aliases:\n      ";
const done = (name: string, rows: string[], extra: Partial<Case> = {}): Case => ({
  name: `retro advisory ${name}`,
  args: ["p.md", "a", "--state", "done", ...NOW],
  home: { "assets.yaml": "providers: []\n", "ledger.jsonl": ledger(...rows) },
  files: { "p.md": plan([STATE], REPO) },
  ...extra,
});
const defers = (name: string, rows: string[], reason: string, extra: Partial<Case> = {}): Case =>
  done(name, rows, { defers: true, reason, ...extra });
const assets = (body: string, rows: string[]): Partial<Case> => ({
  home: { "assets.yaml": body, "ledger.jsonl": ledger(...rows) },
});
const outside = (name: string, folder: string, rows: string[], extra: Partial<Case> = {}): Case =>
  done(`outside a checkout: ${name}`, rows, {
    inside: folder,
    files: { "p.md": plan([STATE]) },
    ...extra,
  });

const cases: Case[] = [
  done("three friction rows make a retro due", THREE),
  done("in a --json page", THREE, { args: ["p.md", "a", "--state", "done", "--json", ...NOW] }),
  done("in a --json page beside owner decisions", THREE, {
    args: ["p.md", "a", "--state", "done", "--json", ...NOW],
    files: { "p.md": DECIDED },
  }),
  done("two plain rows are not due", [friction("P3"), friction("P3")]),
  done("one urgent row is due", [friction("P1")]),
  done("a P2 row alone is not urgent", [friction("P2")]),
  done("rows without a severity count", [
    friction("P3"),
    friction("x"),
    line({ event: "friction", repo: "r" }),
  ]),
  done("rows of no known severity print no counts", [friction("x"), friction("p1"), friction("")]),
  done(
    "rows of another repository are not counted",
    THREE.map((r) => r.replace('"r"', '"s"')),
  ),
  done("rows with a signature are not counted", [
    ...THREE.slice(0, 2),
    friction("P3", "r", { signature: "s1" }),
  ]),
  done("a running retro holds the advisory", [retro("start", 60), ...THREE]),
  done("a retro started over six hours ago no longer runs", [retro("start", 420), ...THREE]),
  done("a retro closed within the minimum gap holds plain rows", [
    retro("start", 180),
    retro("done", 120),
    ...THREE.map((r) => r.replace("P1", "P3")),
  ]),
  done("an urgent row passes the minimum gap", [retro("start", 180), retro("done", 120), ...THREE]),
  done("a closed retro drops the rows before it", [
    ...THREE,
    retro("start", 480),
    retro("done", 420),
  ]),
  done("rows a closed retro deferred stay due", [
    ...THREE,
    retro("start", 480),
    retro("done", 420, { deferred: [1, 2, 3] }),
  ]),
  done("a close of another claim keeps the retro open", [
    retro("start", 60),
    retro("done", 30, { claim: "c2" }),
    ...THREE,
  ]),
  done("rows an open filing holds are left out", [
    ...THREE,
    friction("P3"),
    filing([1], { issue: "#9" }),
  ]),
  done("a filing holding every row leaves none", [...THREE, filing([1, 2, 3], { issue: "#9" })]),
  done("a released filing holds no rows", [
    ...THREE,
    filing([1, 2, 3], { issue: "#9", released: true }),
  ]),
  done("a filing without an issue holds rows for a day", [...THREE, filing([1, 2])]),
  done("a filing without an issue a day old holds none", [
    ...THREE,
    filing([1, 2]).replace(at(120), at(1500)),
  ]),
  done("the preferences turn the advisory off", [], {
    ...assets("preferences:\n  retro:\n    advise_on_item_done: false\n", THREE),
  }),
  done("the preferences set the urgent severity", [], {
    ...assets("preferences:\n  retro:\n    bypass_severity: medium\n", [friction("P2")]),
  }),
  done("the preferences set the minimum gap", [], {
    ...assets("preferences:\n  retro:\n    min_gap_hours: 1\n", [
      retro("start", 180),
      retro("done", 120),
      ...THREE.map((r) => r.replace("P1", "P3")),
    ]),
  }),
  done("the repository policy turns the advisory off", THREE, {
    files: { "p.md": plan([STATE], REPO), "AGENTS.md": policy('{"advise_on_item_done": false}') },
  }),
  done("the repository policy turns the advisory on", [], {
    ...assets("preferences:\n  retro:\n    advise_on_item_done: false\n", THREE),
    files: { "p.md": plan([STATE], REPO), "AGENTS.md": policy('{"advise_on_item_done": true}') },
  }),
  done(
    "the repository policy sets no minimum gap",
    [retro("start", 180), retro("done", 120), ...THREE.map((r) => r.replace("P1", "P3"))],
    { files: { "p.md": plan([STATE], REPO), "AGENTS.md": policy('{"min_gap_hours": 0}') } },
  ),
  done(
    "no minimum gap passes a retro closed after now",
    [retro("start", -30), retro("done", -60), ...THREE.map((r) => r.replace("P1", "P3"))],
    { files: { "p.md": plan([STATE], REPO), "AGENTS.md": policy('{"min_gap_hours": 0}') } },
  ),
  done("the repository policy sets the urgent severity", [friction("P2")], {
    files: { "p.md": plan([STATE], REPO), "AGENTS.md": policy('{"bypass_severity": "medium"}') },
  }),
  done("a done row's note beside dispatch receipts", THREE, {
    args: ["p.md", "a", "--note", "x", ...NOW],
    files: { "p.md": plan([DONE], REPO), "p.md.dispatch.json": "{}" },
  }),
  done("a row already done adds no advisory", THREE, { files: { "p.md": plan([DONE], REPO) } }),
  done("a state that is not done adds no advisory", THREE, {
    args: ["p.md", "a", "--state", "in progress", "--thread", "t-2", ...NOW],
  }),
  done(
    "the checkout's origin names the repository",
    THREE.map((r) => r.replace('"r"', '"d"')),
    {
      files: { "p.md": plan([STATE]) },
      git: "https://github.com/o/d.git",
    },
  ),
  done("the board's default repository names it", [], {
    ...assets("preferences:\n  board:\n    default_repo: o/r\n", THREE),
    files: { "p.md": plan([STATE]) },
  }),
  done("an alias renames the repository", [], {
    ...assets(
      "preferences:\n  ledger:\n    repo_aliases:\n      r: s\n",
      THREE.map((r) => r.replace('"r"', '"s"')),
    ),
  }),
  done("friction routed upstream counts for the approved repository", [], {
    ...assets(
      "preferences:\n  retro:\n    upstream_auto: [o/r]\n",
      THREE.map((r) => r.replace('"r"', '"x"').replace('"n"', '"n", "component": "skill:r"')),
    ),
  }),
  defers(
    "a ledger row that repeats a key",
    [...THREE, '{"event": "friction", "event": "friction"}'],
    "repeats a key",
  ),
  defers(
    "a reminder Python takes for a secret",
    THREE.map((r) => r.replace('"r"', '"sk-abcdefgh1"')),
    "retro reminder needs Python",
    {
      files: { "p.md": plan([STATE], ["Owner thread: t-1", "Repo: o/sk-abcdefgh1"]) },
    },
  ),
  defers("a secret in any letter case", renamed("akiaabcdefgh1"), "retro reminder needs Python", {
    files: { "p.md": plan([STATE], ["Owner thread: t-1", "Repo: o/akiaabcdefgh1"]) },
  }),
  defers("an alias to a name Python quotes", [], "retro reminder needs Python", {
    ...assets("preferences:\n  ledger:\n    repo_aliases:\n      r: my repo\n", renamed("my repo")),
  }),
  // Outside a checkout, with no Repo field: Python names the folder, or no repository at all for a
  // folder named like a worktree, and then prints no advisory. The shapes are those of real calls.
  outside("a worktree-like folder prints none", WT, renamed("unknown")),
  outside("a worktree-like folder, with a ref", WT, renamed("unknown"), {
    args: ["p.md", "a", "--state", "done", "--ref", "#5", ...NOW],
  }),
  outside("a worktree-like folder, with a ref and an owner decision", WT, renamed("unknown"), {
    args: ["p.md", "a", "--state", "done", "--ref", "x1", "--needs-owner", "pick", ...NOW],
  }),
  // No repository is no advisory, even with friction rows that name none either.
  outside("a worktree-like folder beside rows without a repository", WT, UNNAMED),
  outside("the folder names the repository", "gadget", renamed("gadget")),
  outside("the folder names the repository without .git", "gadget.git", renamed("gadget")),
  outside("a folder named UNKNOWN is a repository", "UNKNOWN", renamed("UNKNOWN")),
  outside("the folder's Repo-name names the repository", WT, renamed("gadget"), {
    files: { "p.md": plan([STATE]), "AGENTS.md": "## Orchestration\n\n- Repo-name: gadget\n" },
  }),
  outside(
    "an alias names a worktree-like folder",
    WT,
    [],
    assets(`${ALIASES}${WT}: s\n`, renamed("s")),
  ),
  outside("the folder's Retro policy turns the advisory off", "gadget", renamed("gadget"), {
    files: { "p.md": plan([STATE]), "AGENTS.md": policy('{"advise_on_item_done": false}') },
  }),
  done("a global origin outside a checkout", renamed("g"), {
    inside: WT,
    files: { "p.md": plan([STATE]) },
    gitconfig: '[remote "origin"]\n\turl = https://github.com/o/g.git\n',
    home: { "assets.yaml": "providers: []\n", "ledger.jsonl": ledger(...renamed("g")) },
  }),
  defers("an invalid Retro policy value", THREE, "an invalid Retro policy value", {
    files: { "p.md": plan([STATE], REPO), "AGENTS.md": policy('{"min_gap_hours": -1}') },
  }),
  defers(
    "an invalid minimum gap while the advisory is off",
    [],
    "retro.min_gap_hours needs Python",
    {
      ...assets(
        "preferences:\n  retro:\n    advise_on_item_done: false\n    min_gap_hours: bad\n",
        THREE,
      ),
    },
  ),
  defers("a rolled-up ledger", THREE, "rotated ledger segments", {
    home: {
      "assets.yaml": "providers: []\n",
      "ledger.jsonl": ledger(...THREE),
      "ledger.jsonl.rollup": "",
    },
  }),
  defers(
    "a start stamped with a date alone",
    [retro("start", 0).replace(at(0), "2026-02-03"), ...THREE],
    "a timestamp needs Python",
  ),
];

await runCases(cases);
