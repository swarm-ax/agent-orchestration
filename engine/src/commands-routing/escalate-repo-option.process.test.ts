// `escalate --repo`: argparse reads it as `--repo-name`, yet a value that names a directory is the
// checkout. Python answers those calls, and the command it prints repeats the checkout.
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import {
  argsOf,
  ledgerName,
  ledgerRow,
  runCases,
  sandbox,
  type Case,
  type Edit,
} from "./escalate-harness.process.test.ts";

const capped: Edit = (config) => {
  for (const run of ["1", "2", "3"])
    ledgerRow({
      event: "review-round",
      ref: "pr-41",
      run_id: `review-${run}`,
      result: "findings",
      implementer: "gpt-6-2-sol",
      reviewer: "claude-opus-5-5",
      finding_classes: { "regression-vs-base": 2 },
    })(config);
};
const noAssets: Edit = (config) => {
  rmSync(join(config, "assets.yaml"));
};

/** An item no row names, so only the repository option can send the call to Python. */
const fresh = { "--ref": "item-70" };

const spellings: [string, (checkout: string) => string[]][] = [
  ["--repo .", () => ["--repo", "."]],
  ["--repo=.", () => ["--repo=."]],
  ["--repo ./", () => ["--repo", "./"]],
  ["--repo and the absolute checkout", (checkout) => ["--repo", checkout]],
  ["--repo= and the absolute checkout", (checkout) => ["--repo=" + checkout]],
  ["--repo below the home", () => ["--repo", "~/../orchard"]],
  ["--repo before the name", () => ["--repo", ".", "--repo-name", "orchard"]],
  ["--repo after the name", () => ["--repo-name", "orchard", "--repo", "."]],
  ["--repo before a repeated name", () => ["--repo", ".", "--repo", "orchard"]],
];
for (const [name, repo] of spellings) {
  void test(`${name}: a label at its review cap needs Python, which holds it`, (t) => {
    const { box, cwd, files, engine, oracle } = sandbox(t, capped);
    const argv = argsOf({ name, flags: { "--ref": "pr-41" }, append: repo(cwd) });
    const before = files();
    const result = engine(argv);
    assert.equal(result.status, "defer", JSON.stringify(result));
    assert.equal(result.reason, "escalation --repo checkout");
    assert.deepEqual(files(), before);
    const python = oracle(argv);
    assert.equal(python.outcome.code, 3, python.outcome.stdout);
    assert.ok(
      python.outcome.stdout.includes(
        "action: run orch.py review-round --cap --ref pr-41 --repo-name orchard --repo-dir ",
      ),
      python.outcome.stdout,
    );
    assert.equal(python.files[ledgerName], before[ledgerName], box);
  });

  void test(`${name}: a host without an assets file needs Python, before any row`, (t) => {
    const { cwd, files, engine } = sandbox(t, noAssets);
    const before = files();
    const result = engine(argsOf({ name, flags: fresh, append: repo(cwd) }));
    assert.equal(result.status, "defer", JSON.stringify(result));
    assert.equal(result.reason, "escalation --repo checkout");
    assert.deepEqual(files(), before);
  });
}

const folder =
  (name: string): Edit =>
  (config) => {
    mkdirSync(join(config, "../../../orchard", name));
  };
const next = "escalation 1 of 2";
/** Every other value is the repository's name, as it was. */
const names: Case[] = [
  { name: "--repo with a name stays native", append: ["--repo", "orchard"], says: next },
  { name: "--repo= with a name stays native", append: ["--repo=orchard"], says: next },
  {
    name: "--repo with the name of a file stays native",
    edit: (config) => {
      writeFileSync(join(config, "../../../orchard/meadow"), "x");
    },
    append: ["--repo", "meadow"],
    says: next,
  },
  {
    name: "--repo with a name too long for a path stays native",
    append: ["--repo", "m".repeat(300)],
    says: next,
  },
  { name: "an empty --repo names nothing", append: ["--repo", ""], says: next },
  {
    name: "--repo through a file is no directory",
    edit: (config) => {
      writeFileSync(join(config, "../../../orchard/meadow"), "x");
    },
    append: ["--repo", "meadow/.."],
    says: next,
  },
  {
    name: "--repo in another user's home needs Python",
    append: ["--repo", "~nobody-here"],
    reason: "escalation --repo checkout",
  },
  { name: "--repo-name with a directory is a name", append: ["--repo-name", "."], says: next },
  { name: "an abbreviated --repo-name is a name", append: ["--rep", "."], says: next },
  {
    name: "--repo with a folder of the checkout needs Python",
    edit: folder("only-here"),
    append: ["--repo", "only-here"],
    reason: "escalation --repo checkout",
  },
  {
    name: "--repo-name beside a folder called name is a name",
    edit: folder("name"),
    append: ["--repo-name", "orchard"],
    says: next,
  },
  {
    name: "a refused input beside --repo stays native",
    flags: { "--current": "codex:unknown@low" },
    append: ["--repo", "."],
    code: 1,
    quiet: true,
    says: "error: --current is not a catalog",
  },
];
runCases(names.map((spec) => ({ ...spec, flags: { ...fresh, ...spec.flags } })));
