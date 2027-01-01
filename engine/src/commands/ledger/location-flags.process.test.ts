import { symlinkSync } from "node:fs";
import { join } from "node:path";

import { ASSETS, args, c, checkout, d, runCases, rx, type Case } from "./harness.process.test.ts";

// `--assets` and `--now` on `log`, `report` and `ledger-check`: each handled case against the real
// orch.py (exit code, output and the whole tree), each defer leaving the tree as it was.
const DEFAULT = ".config/agent-orchestration/assets.yaml";
const BESIDE = ".config/agent-orchestration";
const NOW = "2026-01-01T00:00:00+00:00";
/** No assets variable: the default location, unless a flag names another. */
const unset: Partial<Case> = { assetsAt: DEFAULT, unset: [ASSETS] };
const other = { "other/assets.yaml": "preferences: {}\n" };
const line = (fields: object): string => JSON.stringify({ ts: NOW, repo: "r", ...fields }) + "\n";
const reported = { [`${BESIDE}/ledger.jsonl`]: line({ event: "report", ref: "e1", kind: "ack" }) };
const reportingPolicy = "- Repo-name: reporting\n- Owner-language: es\n- Report-acks: true\n";
const reporting = { "report checkout/.agents/orchestration.md": reportingPolicy };
const select = (...extra: string[]) => args({ role: "reviewer", now: null }, ...extra);
const timed = (...extra: string[]) => args({ role: "reviewer" }, ...extra);
const friction = ["log", "--event", "friction", "--repo", "r", "--ref", "x", "--note", "n"];
const severity = ["--category", "no-ops", "--severity", "P2"];
const revert = ["log", "--event", "revert", "--repo", "r", "--ref", "x"];
const report = (...extra: string[]) => ["report", "--event", "e1", "--kind", "update", ...extra];
const check = (...extra: string[]) => ["ledger-check", "--repo", "r", ...extra];
const at = (name: string) => (box: { home: string }) => ["--assets", `${box.home}/${name}`];
const named =
  (run: string[], name = "other/assets.yaml") =>
  (box: { home: string }) => [...run, ...at(name)(box)];

/** `link` names `alt`; `deep` names `alt/sub`, so only the filesystem reads `deep/..` as `alt`. */
const linked: Partial<Case> = {
  ...unset,
  home: {
    "alt/assets.yaml": "preferences:\n  owner_language: es\n",
    "alt/ledger.jsonl": line({ event: "complete", ref: "lonely" }),
    "alt/file": "x\n",
    "alt/sub/keep": "",
  },
  setup: (box) => {
    symlinkSync("alt", join(box.home, "link"));
    symlinkSync("alt/sub", join(box.home, "deep"));
  },
};
// No `--repo` on the audit: it defers by itself before the path is looked at.
const AUDITS = { report: report("--now", NOW), "ledger-check": ["ledger-check"] };
/** Shapes `path.resolve` would rewrite: the engine hands each to Python. */
const REWRITTEN = [
  "alt/assets.yaml/",
  "alt/assets.yaml/.",
  "alt/file/../assets.yaml",
  "deep/../assets.yaml",
];
const shapes: Case[] = [
  ...Object.entries(AUDITS).flatMap(([name, run]) => [
    ...REWRITTEN.map((shape) => d(`${name} --assets ${shape}`, [named(run, shape)], linked)),
    c(`${name} --assets through a linked directory`, [named(run, "link/assets.yaml")], linked),
  ]),
  c("log --assets through a linked directory", [named(timed(), "link/assets.yaml")], linked),
  c("log --assets through a link and ..", [named(timed(), "deep/../assets.yaml")], linked),
  d("ledger-check over a bare file/..", [named(["ledger-check"], "alt/file/../assets.yaml")], {
    ...unset,
    home: { "alt/file": "x\n" },
  }),
];

const cases: Case[] = [
  // log: `--assets` names the file the ledger sits beside.
  c("log --assets writes beside that file", [named(timed())], { ...unset, home: other }),
  c("log --assets over the assets variable", [named(timed())], { home: other }),
  c("log --assets= spelling", [(box) => [...timed(), `--assets=${box.home}/other/assets.yaml`]], {
    home: other,
  }),
  c("log --assets with --now records the row", [named(timed())], { ...unset, home: other }),
  c("log --assets naming an absent file", [named(timed(), "new/assets.yaml")], unset),
  c("friction --assets", [named([...friction, ...severity, "--now", NOW])], {
    ...unset,
    home: other,
  }),
  c("revert --assets", [named([...revert, "--now", NOW])], { ...unset, home: other }),
  d("log --assets without a value", [[...select(), "--assets"]]),
  d("log --assets blank", [select("--assets", " ")]),
  d("log --assets under a tilde", [select("--assets", "~/assets.yaml")]),
  // `--now` with no `--ledger`, `--assets` or assets variable records nothing.
  c("select with --now only is skipped", [timed()], unset),
  c("select with --now only keeps a ledger", [timed()], {
    ...unset,
    home: { [`${BESIDE}/ledger.jsonl`]: line({ event: "select" }) },
  }),
  c("friction with --now only is skipped", [[...friction, ...severity, "--now", NOW]], unset),
  c("friction defaults note before the skip", [[...friction, "--now", NOW]], unset),
  c("revert with --now only is skipped", [[...revert, "--now", NOW]], unset),
  c("select with --now and --ledger records", [timed("--ledger", "ledger.jsonl")], unset),
  // report
  c("report --assets writes beside that file", [named(report("--now", NOW))], {
    ...unset,
    home: other,
  }),
  c("report --assets over the assets variable", [named(report("--now", NOW))], { home: other }),
  c("report --now stamps the row", [report("--now", NOW)]),
  c("report --now with an offset", [report("--now", "2026-03-01T10:00:00-05:30")]),
  c("report --now and --assets records", [named(report("--now", NOW))], { ...unset, home: other }),
  c("report --now and --ledger records", [report("--now", NOW, "--ledger", "l.jsonl")], unset),
  c("report --now only is skipped", [report("--now", NOW)], unset),
  c("a recorded report with --now only", [report("--now", NOW)], { ...unset, home: reported }),
  d("report --now that argparse would not keep", [report("--now", "yesterday")]),
  d("report --now without a value", [[...report(), "--now"]]),
  d("report --assets without a value", [[...report(), "--assets"]]),
  d("report --assets blank", [report("--assets", " ")]),
  c("report --plan rejects a missing plan", [report("--plan", "p")]),
  // Explicit checkout selects the policy and ledger identity, not the ledger location.
  // Both runs use the same event. The second must suppress the action and append.
  c("report --repo", [report("--repo", ".", "--now", NOW)], { has: rx`"repo":"work"` }),
  c(
    "report quotes the selected checkout in its board command and deduplicates there",
    [
      report("--repo=report checkout", "--now", NOW),
      report("--repo-dir", "report checkout", "--now", NOW),
    ],
    { work: reporting, has: rx`"repo":"reporting"` },
  ),
  c(
    "report reads ack policy from a checkout selected under HOME",
    [["report", "--kind", "ack", "--event", "e1", "--repo", "~/report checkout", "--now", NOW]],
    { home: reporting, has: rx`"repo":"reporting".*"silent":false` },
  ),
  c(
    "report prefers a selected subdirectory's policy to the Git root policy",
    [report("--repo", "report checkout", "--now", NOW)],
    {
      work: { ...reporting, ".agents/orchestration.md": "- Repo-name: root\n" },
      setup: checkout,
      has: rx`"repo":"reporting"`,
    },
  ),
  c(
    "report falls back to the Git root policy when the selected directory has none",
    [report("--repo-dir", "nested", "--now", NOW)],
    {
      work: { "nested/keep": "", ".agents/orchestration.md": reportingPolicy },
      setup: checkout,
      has: rx`"repo":"reporting"`,
    },
  ),
  c(
    "report resolves the Git common directory through a linked subdirectory",
    [report("--repo", "link", "--now", NOW), report("--repo-dir", "link", "--now", NOW)],
    {
      work: { "proj/a/b/keep": "" },
      setup: (box) => {
        checkout({ ...box, work: join(box.work, "proj") });
        symlinkSync("proj/a/b", join(box.work, "link"));
      },
      has: rx`"repo":"proj"`,
    },
  ),
  d("report defers an unresolved checkout for argparse recovery", [report("--repo", "missing")]),
  d(
    "report defers mixed checkout spellings to argparse",
    [report("--repo", ".", "--repo-dir", "report checkout")],
    { work: reporting },
  ),
  d("report --full", [report("--full")]),
  // ledger-check
  c("ledger-check --assets audits that ledger", [named(check())], {
    ...unset,
    home: { ...other, "other/ledger.jsonl": line({ event: "complete", ref: "lonely" }) },
  }),
  c("ledger-check --assets with --now", [named(check("--now", NOW))], { home: other }),
  c("ledger-check --assets naming nothing", [named(["ledger-check"], "none/assets.yaml")], unset),
  c("ledger-check without --assets", [check()], {
    ...unset,
    home: { [`${BESIDE}/ledger.jsonl`]: line({ event: "complete", ref: "lonely" }) },
  }),
  d("ledger-check --assets without a value", [[...check(), "--assets"]]),
  d("ledger-check --assets blank", [check("--assets", " ")]),
  d("log --requested with a --catalog ending in a slash", [
    (box) => [...timed("--requested", "openai:gpt@low"), "--catalog", `${box.home}/catalog.yaml/`],
  ]),
  c("log without a rung never opens the catalog", [
    (box) => [...timed(), "--catalog", `${box.home}/catalog.yaml/`],
  ]),
  // report: Python prints the skip note before it reads the ledger.
  ...Object.entries({
    "that is not JSON": "{\n",
    "that is not ASCII": "\u00e9\n",
    "of an unknown version": '{"version":2,"through":"0000000000000000","sources":{}}\n',
    "naming a missing segment": '{"version":1,"through":"0000000000000000","sources":{}}\n',
  }).map(([name, index]) =>
    c(`report --now only with a rollup index ${name}`, [report("--now", NOW)], {
      ...unset,
      home: { ...reported, [`${BESIDE}/ledger.jsonl.rollup`]: index },
    }),
  ),
  d("ledger-check --repair", [check("--repair")]),
  d("ledger-check --plans-dir", [check("--plans-dir", "plans")]),
];

await runCases([...cases, ...shapes]);
