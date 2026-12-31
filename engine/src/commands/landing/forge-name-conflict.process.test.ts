// A conflicting candidate name must not become an alias suggestion or create
// gate, friction or receipt records. The verified project owns the history.
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { asPyRow } from "../review/round-scope.ts";
import { landCheckCmd } from "./entry-p9b.ts";
import { sortedCompactDigest } from "./forge/markers.ts";
import {
  cleanRow,
  git,
  makeAdapter,
  makeRepoFixture,
  runPy,
} from "./node-compositor-fixture.test.ts";

void test("a candidate cannot rename the project when preparing a forge receipt", () => {
  const { repo, dir, base, head, env, assets } = makeRepoFixture(
    "## Orchestration\n- Repo-name: example\n- Land: squash merge\n",
  );
  try {
    const project = "forge.example/team/example",
      target = project + "#7";
    git(repo, ["remote", "set-url", "origin", "git@forge.example:team/example.git"]);
    const state = { repo: project, target, base, base_ref: "main", head };
    const adapter = makeAdapter(
      join(dir, "read.py"),
      'assert req["operation"]=="read"\nprint(' + JSON.stringify(JSON.stringify(state)) + ")",
    );
    const ledger = join(dir, "state/ledger.jsonl"),
      receipt = join(dir, "receipt");
    const ref_identity = {
      version: 1,
      authority: "forge.example",
      repo_path: "team/example",
      kind: "unknown",
      item_id: "7",
      proof: { fetch: project },
    };
    const claim = { repo: "example", ref: target, base, head, ref_identity };
    const rows = [
      { ...claim, event: "implementation", role: "orchestrator" },
      { ...cleanRow(target, base, head, "cross"), ...claim },
    ];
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
    const finding = (run: string, ref = target) => ({
      ...cleanRow(ref, base, head, run),
      repo: "example",
      result: "findings",
    });
    const first = finding("first");
    const digest = sortedCompactDigest(asPyRow(first));
    const histories: Record<"retry" | "alias" | "cap", unknown[][]> = {
      retry: [
        rows,
        rows.slice(0, 1),
        rows.slice(1),
        [first, first, first, first],
        [first, { ...finding("edit"), amendment_of: digest }, finding("b")],
        [{ ...finding("edit"), amends: digest }, first, finding("b")],
        [first, finding("b"), finding("c", "PR-8")],
        [first, { ...first, head: base }, finding("second")],
        [finding("only", "PR-7")],
        [first, { ...first, run_id: "other", repo: "candidate" }],
        [first, { ...first, run_id: "missing", repo: undefined }],
        [first, { ...first, run_id: "other", repo: "other" }],
      ],
      cap: [
        [first, finding("b"), finding("c")],
        [first, finding("b"), finding("c"), finding("d")],
        [first, finding("b", "#7"), finding("c", "example#7"), finding("d", "team/example#7")],
        [
          first,
          finding("b", "https://forge.example/team/example/pull/7"),
          finding("c", "https://forge.example/team/example/-/merge_requests/7"),
        ],
        [first, finding("b", target.toUpperCase()), finding("c", target.toUpperCase())],
      ],
      alias: [[], [{ ...first, repo: "candidate", ref_identity }], [{ ...first, repo: undefined }]],
    };
    for (const ref of [target, "PR-7"]) {
      histories.cap.push(
        [first, { ...claim, ref, event: "review-cap", decision: "redesign" }],
        [first, { ...finding("b", ref), cap_decision: "redesign" }],
        [first, finding("b", ref), finding("c", ref)],
        [first, { ...finding("b", ref), ref_identity }, { ...finding("c", ref), ref_identity }],
      );
    }
    for (const event of [
      "select",
      "select-receipt",
      "scope",
      "friction",
      "self-review",
      "complete",
      "ReviewFindingAdjudicated",
      "identity-correction",
      "usage",
      "gate",
    ]) {
      histories.retry.push([first, { ...claim, event }]);
    }
    const defaults = readFileSync(assets);
    histories.cap.push([first]);
    for (const [route, group] of Object.entries(histories))
      for (const history of group) {
        writeFileSync(assets, defaults);
        if (route === "cap" && history.length === 1)
          writeFileSync(assets, "preferences:\n  review:\n    max_rounds: 1\n");
        const data = history.map((r) => JSON.stringify(r) + "\n").join("");
        rmSync(ledger + ".gates.json", { force: true });
        rmSync(ledger + ".identity-cache.json", { force: true });
        writeFileSync(ledger, data);
        const expected = runPy(args, repo, env);
        assert.equal(expected.exitCode, 3);
        if (route !== "alias")
          assert.ok(
            expected.stdout.startsWith("verified projects: example\naction: ") &&
              expected.stdout.includes(' --repo-name "$CANONICAL_PROJECT"'),
          );
        else assert.ok(expected.stdout.includes("whether to map candidate to example"));
        assert.equal(expected.stdout.includes("review-round --cap"), route === "cap");
        const recorded = existsSync(ledger + ".gates.json");
        assert.equal(recorded, route === "alias");
        assert.equal(readFileSync(ledger, "utf8") !== data, recorded);
        assert.equal(existsSync(receipt), false);
        for (const ext of [".gates.json", ".identity-cache.json"])
          rmSync(ledger + ext, { force: true });
        writeFileSync(ledger, data);
        const meter = { attempts: 0, waitMs: 0 };
        const actual = landCheckCmd(args, { cwd: repo, env }, { meter, timedOut: false });
        if (!recorded) assert.equal(meter.attempts, 0);
        assert.deepEqual(actual, { status: "handled", ...expected });
        assert.equal(readFileSync(ledger, "utf8") !== data, recorded);
        assert.equal(existsSync(ledger + ".gates.json"), recorded);
        assert.equal(existsSync(receipt), false);
      }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
