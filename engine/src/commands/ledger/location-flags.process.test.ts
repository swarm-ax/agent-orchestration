import { ASSETS, args, c, d, runCases, type Case } from "./harness.process.test.ts";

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

const cases: Case[] = [
  // log: `--assets` names the file the ledger sits beside.
  c("log --assets writes beside that file", [named(timed())], { ...unset, home: other }),
  c("log --assets over the assets variable", [named(timed())], { home: other }),
  c("log --assets= spelling", [(box) => [...timed(), `--assets=${box.home}/other/assets.yaml`]], {
    home: other,
  }),
  c("log --assets with --now records the row", [named(timed())], { ...unset, home: other }),
  c("log --assets naming an absent file", [named(timed(), "new/assets.yaml")], unset),
  c("log without --assets uses the default location", [select()], unset),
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
  d("report --plan", [report("--plan", "p")]),
  d("report --repo", [report("--repo", ".")]),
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
  d("ledger-check --repair", [check("--repair")]),
  d("ledger-check --plans-dir", [check("--plans-dir", "plans")]),
];

await runCases(cases);
