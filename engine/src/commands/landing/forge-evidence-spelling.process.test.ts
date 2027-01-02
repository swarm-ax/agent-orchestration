import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { landCheckCmd } from "./entry-p9b.ts";
import {
  cleanRow,
  git,
  makeAdapter,
  makeRepoFixture,
  runPy,
} from "./node-compositor-fixture.test.ts";

const project = "github.com/org/demo";
const target = project + "#7";
const issue = {
  version: 1,
  authority: "github.com",
  repo_path: "org/demo",
  kind: "issue",
  item_id: "42",
  proof: { fetch: project, route: "issues" },
};
type Case = [expected: "alias" | "hold", key: string, label: string, ref: string];

// A label without a host folds like the authority that its own map key spells.
const owners: Case[] = [
  ["alias", target, "PR-7", "PR-7"],
  ["alias", "github.com/Org/Demo#7", "PR-7", "PR-7"],
  ["alias", "github.com:443/org/demo#7", "PR-7", "PR-7"],
  ["alias", target, "org/demo#7", "Org/Demo#7"],
  ["hold", "github.com:443/org/demo#7", "org/demo#7", "Org/Demo#7"],
  ["alias", "github.com:443/org/demo#7", "org/demo#7", "org/demo#7"],
  ["alias", target, `https://${project}/pull/7`, "https://github.com:443/Org/Demo.git/pull/7"],
  ["hold", target, "PR-7", "org/demo#7"],
];
const links = ["github.com/Org/Demo#42", "GitHub.com/org/demo#42", "github.com:443/org/demo#42"];

void test("direct land-check repository spellings (#3823)", (t) => {
  const { repo, dir, base, head, env, assets } = makeRepoFixture(
    "## Orchestration\n- Repo-name: example\n- Land: squash merge\n",
  );
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  git(repo, ["remote", "set-url", "origin", "git@github.com:org/demo.git"]);
  const ledger = join(dir, "state/ledger.jsonl");
  const initial = readFileSync(assets, "utf8");
  const check = (
    name: string,
    expected: string,
    row: object[],
    policy: string,
    linked: string[],
  ) => {
    const state = { repo: project, target, base, head, base_ref: "main", linked_issues: linked };
    const reply = "print(" + JSON.stringify(JSON.stringify(state)) + ")";
    const adapter = makeAdapter(join(dir, "read.py"), reply);
    const named = ["--repo", repo, "--ref", target, "--target", target, "--repo-name", "candidate"];
    const files = ["--ledger", ledger, "--assets", assets, "--write-receipt", join(dir, "receipt")];
    const args = [...named, ...files, "--risk", "low", "--adapter", adapter];
    const data = row.map(
      (r) => JSON.stringify({ ...cleanRow(target, base, head, "r"), ...r }) + "\n",
    );
    const reset = () => {
      rmSync(join(dir, "state"), { recursive: true, force: true });
      mkdirSync(join(dir, "state"));
      writeFileSync(assets, initial);
      appendFileSync(assets, policy);
      writeFileSync(ledger, data.join(""));
    };
    reset();
    const got = landCheckCmd(args, { cwd: repo, env });
    reset();
    const py = runPy(args, repo, env);
    assert.equal(py.stdout.includes("correct-identity") ? "hold" : "alias", expected, name);
    if (expected === "alias") assert.deepEqual(got, { status: "handled", ...py }, name);
    else assert.ok(got.status === "handled" && got.stdout.includes("cannot prove which"), name);
  };
  for (const [expected, key, ref, stored] of owners) {
    const policy = JSON.stringify({ [key]: { repo: "candidate", ref } });
    const row = { repo: "candidate", result: "findings", ref: stored, ref_identity: undefined };
    check(`${key} ${stored}`, expected, [row], `    legacy_item_refs: ${policy}\n`, []);
  }
  for (const link of links) {
    const clean = { repo: "candidate", ref: project + "#42", ref_identity: issue };
    const impl = { ...clean, event: "implementation", role: "implementer", model: "m" };
    check(link, "alias", [{ ...impl, result: undefined }, clean], "", [link]);
  }
});
