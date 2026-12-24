import { type Case, NOW, plan, row, runCases } from "./item-harness.process.test.ts";

// Differential parity for the spelling of the plan argument of an `item` change (see
// item-harness.process.test.ts): a hidden segment is a plain name to `realpath`, `.` and `..`
// are not. The plan sits below the home folder, where these calls run.
const ASSETS = "providers: []\n";
const PLAN = plan([row("a", "First")]);
const at = (name: string, path: string, extra: Partial<Case> = {}): Case => ({
  name: `item path ${name}`,
  args: [path, "a", "--state", "done", ...NOW],
  home: { "assets.yaml": ASSETS, [path.replace(/^(?:\.\/|d\/\.\.\/)/u, "")]: PLAN },
  cwd: "home",
  ...extra,
});

const cases: Case[] = [
  at("in a hidden directory", ".d/p.md"),
  at("of a hidden plan file", ".p.md"),
  at("below two hidden directories", ".d/.e/p.md"),
  at("in a directory of two dots and a name", "..d/p.md"),
  at("of a parent segment", "d/../p.md", { defers: true, reason: "flag needs argparse" }),
  at("of a current-directory segment", "./p.md", { defers: true, reason: "flag needs argparse" }),
];

await runCases(cases);
