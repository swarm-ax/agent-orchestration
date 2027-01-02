import assert from "node:assert/strict";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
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

const project = "forge.example/team/example";
const target = project + "#7";
const issue = project + "#42";
const legacy = { ref: "PR-7", ref_identity: undefined };
type Row = Record<string, unknown>;

function evidence(base: string, head: string) {
  const identity = (linked: boolean) => ({
    version: 1,
    authority: "forge.example",
    repo_path: "team/example",
    kind: linked ? "issue" : "unknown",
    item_id: linked ? "42" : "7",
    proof: { fetch: project, ...(linked ? { route: "issues" } : {}) },
  });
  const unnamed = ["a", "b", "c"].map((run_id) => ({ run_id, repo: undefined, result: "clean" }));
  const finding = { ref: issue, ref_identity: identity(true) };
  const impl = {
    ...finding,
    event: "implementation",
    role: "implementer",
    model: "m",
    result: undefined,
  };
  const clean = { ...finding, result: "clean" };
  const upper = { base: base.toUpperCase(), head: head.toUpperCase() };
  const padded = { base: " " + base, head: head + "\n" };
  const old = { base: "1".repeat(40), head: "2".repeat(40) };
  const granted = [impl, clean, ...unnamed];
  const pair = ["a", "b"].map((run_id) => ({ ...legacy, run_id, result: "clean" }));
  const foreign = { ...legacy, repo: "example", run_id: "other" };
  const claim = {
    version: 1,
    kind: "local",
    namespace: "candidate",
    local_id: "PR-7",
    external: "unverified",
  };
  const skill = { component: "skill:agent-orchestration", run_id: "skip" };
  const cases: [string, Row[], string, string[], string?][] = [
    ["F1 old", [...pair, { ...legacy, ...old, result: "clean" }], "hold", [], "candidate"],
    ["F1 spend", [...pair, foreign], "cap", [], "candidate"],
    [
      "F1 cap",
      [{ ...legacy, event: "review-cap", decision: "redesign", result: undefined }, foreign],
      "cap",
      [],
      "candidate",
    ],
    ["F1 decision", [{ ...legacy, cap_decision: "redesign" }, foreign], "cap", [], "candidate"],
    ["F1 issue", [impl, { ...clean, cap_decision: "redesign" }, foreign], "retry", [issue]],
    ["F2 canonical", [{ ref_identity: undefined }], "alias", [], "candidate"],
    [
      "F2 port",
      [{ ref: target.replace("/", ":443/"), ref_identity: undefined }],
      "alias",
      [],
      "candidate",
    ],
    ["F3 component", [...granted, { ...finding, ...skill }], "alias", [issue]],
    ["F3 implementation", [...granted, { ...impl, ...skill }], "alias", [issue]],
    [
      "F3 correction",
      [...granted, { ...finding, event: "identity-correction", blocking: true }],
      "alias",
      [issue],
    ],
    ["F4 spelling", [{ ref: undefined, ref_identity: claim }], "alias", [], "candidate"],
    ["F5 named", [{ result: "clean" }], "alias", []],
    ["F5 empty", [{ repo: "", result: "clean" }], "alias", []],
    ["F5 local", [{ ...legacy, result: "clean", ref_identity: claim }], "alias", []],
    ["F5 unnamed", [{ ...legacy, result: "clean", repo: undefined }], "alias", []],
    [
      "F5 different",
      [
        {
          repo: undefined,
          result: "clean",
          ref_identity: {
            ...identity(false),
            kind: "pr",
            item_id: "99",
            proof: { fetch: project, route: "pull" },
          },
        },
      ],
      "alias",
      [],
    ],
    ["Short other", [{ ...legacy, result: "clean" }], "alias", []],
    ["Short old", pair.map((row) => ({ ...row, ...old })), "alias", []],
    ["Short item", [{ ...legacy, ref: "PR-8", result: "clean" }], "alias", []],
    ["M5", [finding], "hold", [issue]],
    ["M6", [{ ...legacy, repo: "example" }], "retry", [issue], "example"],
    ["M7", granted, "alias", [issue]],
    ["M9", [legacy], "alias", [], "candidate"],
    ["M10", [{ ...legacy, ...old }], "hold", [], "candidate"],
    ["M13", [legacy], "alias", [issue], "candidate"],
    ["M14", [legacy, finding], "hold", [issue], "candidate"],
    ["M16", granted, "alias", [issue], "candidate"],
    ["M28", [legacy], "alias", [], "candidate"],
    ["M32", [legacy, finding], "alias", [issue], "candidate"],
    ["M35", granted, "url", [issue], "candidate"],
    ["E7 upper", [{ ...legacy, ...upper }], "alias", [], "candidate"],
    ["E7 padded", [{ ...legacy, ...padded }], "alias", [], "candidate"],
    ["E8", [{ ...legacy, ref: "pr-7" }], "alias", [], "alias"],
    ["E8 unnamed", [legacy, ...unnamed], "alias", [], "candidate"],
    ["E9", [...granted, legacy], "alias", [issue], "candidate"],
    ["E10 short", [{ ...legacy, base: base.slice(0, 12) }], "hold", [], "candidate"],
    ["E10 missing", [{ ...legacy, base: undefined, head: undefined }], "hold", [], "candidate"],
    ["E10 equal", [{ ...legacy, base: head }], "hold", [], "candidate"],
    ["E10 mixed", [{ ...legacy, ...old, run_id: "old" }, legacy], "hold", [], "candidate"],
    ["E10 unnamed", [{ ...legacy, repo: undefined }], "hold", [], "candidate"],
    ["E10 spelling", [{ ...legacy, ref: "#7" }], "hold", [], "candidate"],
    ["E11 spelling", [legacy], "hold", [], "candidate"],
    ["E11 item", [legacy], "hold", [], "candidate"],
    ["E12", [legacy, { repo: "example" }], "retry", [], "candidate"],
    [
      "E26",
      [{ ...impl, repo: "alias" }, { ...clean, repo: "alias" }, ...unnamed],
      "alias",
      [issue],
    ],
    ["E27 missing", [clean, ...unnamed], "hold", [issue]],
    ["E27 duplicate", [impl, { ...impl, run_id: "i2" }, clean, ...unnamed], "hold", [issue]],
    ["E27 old", [impl, clean, { ...finding, ...old, run_id: "old" }], "hold", [issue]],
    ["E27 alias", [{ ...finding, repo: "alias" }], "hold", [issue]],
    ["E28 multiple", [finding], "hold", [issue, project + "#43"]],
    ["E28 self", unnamed, "hold", [target]],
    ["E29 upper", [{ ...impl, ...upper }, { ...clean, ...upper }, ...unnamed], "alias", [issue]],
    ["E29 padded", [{ ...impl, ...padded }, { ...clean, ...padded }, ...unnamed], "alias", [issue]],
    ["E30", [impl, { ...clean, ...upper }, ...unnamed], "alias", [issue]],
  ];
  return { cases, identity: identity(false) };
}

void test("direct land-check alias evidence (#3823)", (t) => {
  const { repo, dir, base, head, env, assets } = makeRepoFixture(
    "## Orchestration\n- Repo-name: example\n- Land: squash merge\n",
  );
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  git(repo, ["remote", "set-url", "origin", "git@forge.example:team/example.git"]);
  const ledger = join(dir, "state/ledger.jsonl"),
    receipt = join(dir, "receipt");
  const initial = readFileSync(assets, "utf8");
  const { cases, identity } = evidence(base, head);
  for (const [name, rows, expected, links, owner] of cases) {
    const state = JSON.stringify({
      repo: project,
      target,
      base,
      head,
      base_ref: "main",
      linked_issues: links,
    });
    const file = join(dir, "state.json");
    writeFileSync(file, state);
    const adapter = makeAdapter(join(dir, "read.py"), "print(" + JSON.stringify(state) + ")");
    const source = ["M28", "M32", "M35"].includes(name)
      ? ["--forge-state", file]
      : ["--adapter", adapter];
    const short = name.startsWith("Short");
    const args = [
      "--repo",
      repo,
      "--ref",
      short ? "#7" : target,
      "--risk",
      "low",
      "--repo-name",
      "candidate",
      "--ledger",
      ledger,
      "--assets",
      assets,
      ...(short ? [] : ["--target", target, "--write-receipt", receipt, ...source]),
    ];
    writeFileSync(assets, initial);
    if (owner !== undefined) {
      const key = name === "E11 item" ? project + "#8" : target;
      const ref = name.startsWith("F2")
        ? "https://" + project + "/pull/7"
        : name === "E11 spelling"
          ? "#7"
          : name === "E11 item"
            ? "PR-8"
            : "PR-7";
      appendFileSync(
        assets,
        "    legacy_item_refs: " + JSON.stringify({ [key]: { repo: owner, ref } }) + "\n",
      );
    }
    appendFileSync(assets, "  ledger:\n    repo_aliases:\n      alias: candidate\n");
    const data = rows
      .map(
        (row) =>
          JSON.stringify({
            ...cleanRow(target, base, head, "r"),
            repo: "candidate",
            result: "findings",
            ref_identity: identity,
            ...row,
          }) + "\n",
      )
      .join("");
    const config = readFileSync(assets);
    const reset = () => {
      rmSync(join(dir, "state"), { recursive: true, force: true });
      mkdirSync(join(dir, "state"));
      writeFileSync(assets, config);
      writeFileSync(ledger, data);
    };
    reset();
    const got = landCheckCmd(args, { cwd: repo, env });
    assert.equal(got.status, "handled", name);
    assert.equal(got.exitCode, 3, name);
    assert.equal(existsSync(receipt) || existsSync(join(dir, "state/gates.json")), false, name);
    assert.equal(readFileSync(ledger, "utf8") !== data, expected === "alias", name + got.stdout);
    reset();
    const py = runPy(args, repo, env);
    assert.equal(py.exitCode, 3, name + py.stderr);
    if (expected === "hold") {
      assert.ok(py.stdout.includes("correct-identity"), name);
      assert.ok(got.stdout.includes("cannot prove which project owns this ref"), name);
    } else {
      // A ledger with a correction keeps main's answer, which has no advisory here.
      const stdout =
        name === "F3 correction" ? py.stdout.slice(py.stdout.indexOf("action: ")) : py.stdout;
      assert.deepEqual(got, { status: "handled", ...py, stdout }, name);
    }
  }
});
