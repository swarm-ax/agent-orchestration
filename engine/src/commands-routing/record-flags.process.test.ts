// Differential parity of `select` with the item and receipt flags.
import { compare, plain, type Case } from "./select-sandbox.process.test.ts";

const offers = ["--available", "claude:claude-opus-5-5,codex:gpt-6-2-sol"];
const review = [
  "--role",
  "reviewer",
  "--implementer",
  "claude:claude-opus-5-5",
  "--complexity",
  "standard",
  "--risk",
  "low",
];
const item = [
  "--ref",
  "item-12",
  "--repo",
  "orchard",
  "--repo-dir",
  ".",
  "--run-id",
  "auto",
  "--ui",
];
const run = (name: string, args: string[]): Case => ({ name, args, assets: plain });

const ranked: Case[] = [
  run("a repository", [...offers, ...review, "--repo=orchard"]),
  run("a checkout", [...offers, ...review, "--repo-dir", "."]),
  ...[
    ["--repo=orchard"],
    ["--repo-dir", "."],
    ["--repo", "orchard", "--repo-dir", "../repo"],
  ].flatMap((scope) =>
    [review, ["--role", "implementer", "--complexity", "standard", "--risk", "low"]].map(
      (role) => ({
        ...run("untracked " + role[1] + " " + scope.join(" "), [...offers, ...role, ...scope]),
        git: true,
        repo: {},
      }),
    ),
  ),
  run("a choice argparse refuses", [...offers, ...item, "--role", "zzz"]),
  run("no --available", [...review, ...item]),
  run("--ref without a value", [...offers, ...review, "--ref"]),
  run("--run-id without a value", [...offers, ...review, "--run-id"]),
  run("--repo-dir without a value", [...offers, ...review, "--repo-dir"]),
  run("an empty checkout before a bad choice", [
    ...offers,
    ...review,
    "--repo-dir",
    "",
    "--role",
    "zzz",
  ]),
  run("a blank checkout before a flag without a value", [
    ...offers,
    ...review,
    "--repo-dir=  ",
    "--run-id",
  ]),
  run("a UI task a reviewer ignores", [...offers, ...review, "--ui"]),
  run("a switch with a value", [...offers, ...review, "--ui=1"]),
];

const stays = (name: string, args: string[], reason: string): Case => ({
  ...run(name, [...offers, ...review, ...args]),
  reason,
});

const deferred: Case[] = [
  stays("an item call with a UI task", item, "--ui needs Python"),
  stays("a receipt", ["--run-id", "auto"], "--run-id needs Python"),
];

await compare(ranked, deferred);
