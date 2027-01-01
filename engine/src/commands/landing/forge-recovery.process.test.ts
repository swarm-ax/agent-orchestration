import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { pythonRegex } from "../../parity/regex.ts";
import { landCheckCmd } from "./entry-p9b.ts";
import {
  cleanRow,
  git,
  github,
  makeAdapter,
  makeRepoFixture,
  runPy,
} from "./node-compositor-fixture.test.ts";

const target = "forge.example/team/example#7";
const cases = [
  ["empty", [], "alias"],
  ["telemetry", ["gate"], "alias"],
  ["shadow", ["identity-correction"], "alias"],
  ["blocker below limit", ["foreign"], "retry"],
  ["at limit", ["foreign", "foreign", "foreign"], "cap"],
  ["cap decision", ["foreign", "cap"], "cap"],
  ["plan retry", ["foreign"], "retry"],
  ["plan cap", ["cap"], "cap"],
  ["move before cap", ["cap", "move"], "move"],
  ["plan move before cap", ["move", "cap"], "move"],
  ["move alone", ["move"], "move"],
  ["uncertain", ["unknown"], "correction"],
  ["missing project below limit", ["missing"], "alias"],
  ["missing project at limit", ["missing", "missing", "missing"], "correction"],
  ["missing project plus label", ["missing", "foreign"], "retry"],
  ["exact clean", ["own"], "alias"],
] as const;
for (const [title, events, expected] of cases) {
  void test("direct forge admission: " + title, (t) => {
    const { repo, dir, base, head, env, assets } = makeRepoFixture(
      "## Orchestration\n- Repo-name: example\n- Land: squash merge\n",
    );
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    git(repo, ["remote", "set-url", "origin", "git@forge.example:team/example.git"]);
    const calls = join(dir, "calls");
    const state = { repo: "forge.example/team/example", target, base, head, base_ref: "main" };
    const adapter = makeAdapter(
      join(dir, "read.py"),
      `open(${JSON.stringify(calls)},"a").write(req["operation"]+"\\n")\nprint(${JSON.stringify(JSON.stringify(state))})`,
    );
    const ledger = join(dir, "state/ledger.jsonl"),
      receipt = join(dir, "receipt");
    const args = [
      "--repo",
      repo,
      "--ref",
      target,
      "--risk",
      "high",
      "--adapter",
      adapter,
      "--target",
      target,
      "--write-receipt",
      receipt,
      "--repo-name",
      "candidate",
      "--ledger",
      ledger,
      "--assets",
      assets,
    ];
    if (title.startsWith("plan")) args.push("--plan");
    const data = events
      .map(
        (e, i) =>
          JSON.stringify({
            ...cleanRow(target, base, head, String(i)),
            repo:
              e === "missing"
                ? undefined
                : ["move", "unknown", "own"].includes(e)
                  ? "candidate"
                  : "example",
            ...(e === "missing"
              ? {
                  ref_identity: {
                    version: 1,
                    authority: "forge.example",
                    repo_path: "team/example",
                    kind: "unknown",
                    item_id: "7",
                    proof: { fetch: state.repo },
                  },
                }
              : {}),
            event:
              e === "cap"
                ? "review-cap"
                : e === "gate" || e === "identity-correction"
                  ? e
                  : "review-round",
            ref: e === "move" ? "forge.example/other/path#7" : e === "unknown" ? "PR-7" : target,
            result: e === "own" ? "clean" : "findings",
          }) + "\n",
      )
      .join("");
    writeFileSync(ledger, data);
    const got = landCheckCmd(args, { cwd: repo, env });
    assert.equal(got.status, "handled");
    assert.equal(readFileSync(calls, "utf8"), "read\n");
    assert.equal(existsSync(receipt), false);
    assert.equal(readFileSync(ledger, "utf8") !== data, expected === "alias");
    if (expected === "move" || expected === "correction") {
      assert.equal(got.exitCode, title === "plan move before cap" ? 0 : 3);
      assert.match(
        got.stdout,
        expected === "move" ? pythonRegex("confirm.*move") : pythonRegex("cannot prove"),
      );
      assert.doesNotMatch(got.stdout, pythonRegex("correct-identity|repo_transfers"));
      return;
    }
    writeFileSync(ledger, data);
    assert.deepEqual(got, { status: "handled", ...runPy(args, repo, env) });
    assert.match(
      got.stdout,
      expected === "cap"
        ? pythonRegex("review-round --cap")
        : expected === "retry"
          ? pythonRegex("REVIEW_BASE")
          : pythonRegex("whether to map"),
    );
  });
}

for (const scenario of [
  "overlap",
  "implementation only",
  "move",
  "patch",
  "review",
  "at two",
] as const) {
  void test("direct GitHub recovery: " + scenario, (t) => {
    const fx = makeRepoFixture("## Orchestration\n- Repo-name: example\n- Land: squash merge\n");
    const { dir, repo, assets, base, head } = fx;
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const bin = join(dir, "bin"),
      calls = join(dir, "calls"),
      ledger = join(dir, "state/ledger.jsonl");
    mkdirSync(bin);
    const env = github({ ...fx, bin, calls }, false, true);
    const ref = "github.com/org/demo#7";
    const args = [
      "--repo",
      repo,
      "--ref",
      ref,
      "--risk",
      "high",
      "--adapter",
      "github",
      "--target",
      ref,
      "--write-receipt",
      join(dir, "receipt"),
      "--repo-name",
      "candidate",
      "--ledger",
      ledger,
      "--assets",
      assets,
    ];
    const local = {
      repo: "candidate",
      ref: "work",
      base,
      head,
      ref_identity: { kind: "local", version: 1, namespace: "candidate", local_id: "work" },
    };
    const rows: Record<string, unknown>[] = [];
    if (["patch", "review", "at two"].includes(scenario)) {
      writeFileSync(
        assets,
        "    max_rounds: " +
          (scenario === "at two" ? 2 : 3) +
          "\n    round_counting: " +
          (scenario === "review" ? "review" : "patch") +
          "\n",
        { flag: "a" },
      );
      for (const id of ["r1", "r2"])
        rows.push({ ...cleanRow(ref, base, head, id), repo: "candidate", patch_id: "same" });
    } else {
      rows.push({ ...local, event: "implementation", role: "implementer", model: "engine-a" });
      if (scenario !== "implementation only")
        rows.push({ ...cleanRow("work", base, head, "r1"), ...local });
      if (scenario === "move")
        rows.push({
          ...cleanRow("github.com/org/previous#7", base, head, "r2"),
          repo: "candidate",
        });
    }
    rows.push({ ...cleanRow(ref, base, head, "foreign"), repo: "example", result: "findings" });
    const data = rows.map((r) => JSON.stringify(r) + "\n").join("");
    writeFileSync(ledger, data);
    const got = landCheckCmd(args, { cwd: repo, env });
    assert.equal(got.status, "handled");
    assert.equal(readFileSync(calls, "utf8"), "pull\nbranch\nlinks\n");
    assert.equal(readFileSync(ledger, "utf8"), data);
    const oracle = runPy(args, repo, env);
    if (scenario === "move") {
      assert.ok(oracle.stdout.includes("owner confirms"));
      assert.ok(got.stdout.includes("confirm the repository move"));
      return;
    }
    assert.deepEqual(got, { status: "handled", ...oracle });
    const expected =
      scenario === "overlap"
        ? "--plan-ref"
        : scenario === "patch" || scenario === "implementation only"
          ? "REVIEW_BASE"
          : "review-round --cap";
    assert.ok(got.stdout.includes(expected), got.stdout);
  });
}
