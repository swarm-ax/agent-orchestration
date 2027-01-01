import type { TwinCase } from "../case-runner.ts";

type ArgvCase = {
  name: string;
  tail: string[];
  unavailable?: true;
  pythonExit?: 1;
  unported?: true;
};

const invalidArgs: readonly ArgvCase[] = [
  { name: "unknown option", tail: ["--not-a-real-option"], unavailable: true },
  { name: "ambiguous abbreviation", tail: ["--r", "value"] },
  { name: "missing value", tail: ["--repo-dir"] },
  { name: "invalid choice", tail: ["--risk", "lowest"] },
  { name: "invalid integer", tail: ["--coordination", "1__0"], unported: true },
  { name: "integer outside choices", tail: ["--coordination=٣"], unported: true },
  { name: "unexpected positional", tail: ["extra"] },
  { name: "positional after delimiter", tail: ["--", "extra"], unported: true },
  { name: "explicit switch argument", tail: ["--full=yes"] },
  { name: "empty path", tail: ["--catalog="], pythonExit: 1, unported: true, unavailable: true },
  { name: "missing paths", tail: ["--pa", "--full"] },
  { name: "extra after attached paths", tail: ["--paths=src/a.ts", "src/b.ts"] },
  {
    name: "invalid URL before last ref",
    tail: ["--ref=https://example.com／other/pull/7", "--ref=#7"],
    unported: true,
  },
  { name: "short help spelling as a value", tail: ["--reason", "-=a b"] },
  { name: "missing discovery arguments", tail: [], unavailable: true, unported: true },
];

export const cases = invalidArgs.map(({ name, tail, unavailable, pythonExit = 2, unported }) => ({
  name,
  pythonExit,
  argv: [
    "select",
    "--implementer",
    "fixture:model",
    "--ref",
    "#7",
    ...(unavailable ? [] : ["--available", "fixture:model"]),
    ...tail,
  ],
  expected: unported
    ? { exit: 1, reason: "flag needs argparse" }
    : { exit: 2, reason: "invalid arguments for orch select" },
})) satisfies TwinCase[];
