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

// Review round 1 of #3695: linked issues, the adapter's PR proof and independent boundaries.
type Host = "github.com" | "forge.example";
type Row = Record<string, unknown>;
type Kit = Record<"target" | "issue" | "flat" | "pull" | "base" | "head" | "mid", string> & {
  row: (fields?: Row) => Row;
  fact: (kind: string, item: string, route?: string) => Row;
  plan: (id?: string, range?: Row) => Row[];
};
const impl = { event: "implementation", role: "implementer", model: "m", result: undefined };
const old = { base: "1".repeat(40), head: "2".repeat(40) };
const three = (row: (id: string) => Row) => ["a", "b", "c"].map(row);
const both = ["github.com", "forge.example"] as const;
const recovery: [string, readonly Host[], (k: Kit) => Row[], string][] = [
  ["linked finding of this project", both, (k) => [k.row({ ref: k.issue })], "correction"],
  ["linked finding, old range", both, (k) => [k.row({ ref: k.issue, ...old })], "correction"],
  ["linked finding, issue URL label", both, (k) => [k.row({ ref: k.flat })], "correction"],
  [
    "linked finding after work",
    both,
    (k) => [k.row({ ref: k.issue, ...impl }), k.row({ ref: k.issue })],
    "correction",
  ],
  [
    "linked finding of the base project",
    both,
    (k) => [k.row({ ref: k.issue, repo: "example" })],
    "alias",
  ],
  [
    "linked findings at the limit, base project",
    both,
    (k) => three((run_id) => k.row({ ref: k.issue, repo: "example", run_id })),
    "alias",
  ],
  [
    "linked finding of another project",
    both,
    (k) => [k.row({ ref: k.issue, repo: "other" })],
    "alias",
  ],
  [
    "linked finding without a project",
    both,
    (k) => [k.row({ ref: k.issue, repo: undefined })],
    "alias",
  ],
  [
    "linked cap of the base project",
    both,
    (k) => [
      k.row({
        ref: k.issue,
        repo: "example",
        event: "review-cap",
        decision: "redesign",
        result: undefined,
      }),
    ],
    "alias",
  ],
  ["linked clean review", both, (k) => [k.row({ ref: k.issue, result: "clean" })], "alias"],
  [
    "linked work and review beside unnamed reviews",
    both,
    (k) => [
      k.row({ ref: k.issue, ...impl }),
      k.row({ ref: k.issue, result: "clean" }),
      ...three((run_id) => k.row({ repo: undefined, result: "clean", run_id })),
    ],
    "alias",
  ],
  [
    "unnamed reviews at the limit",
    both,
    (k) => three((run_id) => k.row({ repo: undefined, result: "clean", run_id })),
    "correction",
  ],
  ["unlinked finding", both, (k) => [k.row({ ref: k.issue.replace("#42", "#43") })], "alias"],
  [
    "linked pull request label",
    ["forge.example"],
    (k) => [k.row({ ref: k.flat.replace("issues", "pull") })],
    "alias",
  ],
  [
    "linked finding beside a conflict",
    both,
    (k) => [k.row({ ref: k.issue }), k.row({ repo: "example" })],
    "retry",
  ],
  [
    "PR finding in a contradictory cohort",
    ["github.com"],
    (k) => [
      k.row({ ref: "PR-7", ref_identity: k.fact("pr", "7", "pull") }),
      k.row({ ref: "example#7", ref_identity: k.fact("pr", "8", "pull"), result: "clean" }),
    ],
    "correction",
  ],
  [
    "verified PR finding",
    ["forge.example"],
    (k) => [k.row({ ref: k.pull, ref_identity: k.fact("pr", "7", "pull") })],
    "alias",
  ],
  [
    "verified PR reviews at the limit",
    ["forge.example"],
    (k) =>
      three((run_id) => k.row({ ref: k.pull, ref_identity: k.fact("pr", "7", "pull"), run_id })),
    "alias",
  ],
  [
    "verified PR beside its shorthand",
    ["forge.example"],
    (k) => [
      k.row({ ref: k.pull, ref_identity: k.fact("pr", "7", "pull") }),
      k.row({ ref_identity: k.fact("unknown", "7") }),
    ],
    "alias",
  ],
  [
    "issue of the same number",
    ["forge.example"],
    (k) => [
      k.row({ ref: k.flat.replace("42", "7"), ref_identity: k.fact("issue", "7", "issues") }),
    ],
    "correction",
  ],
  [
    "verified PR reviews at the limit beside an issue",
    ["forge.example"],
    (k) => [
      ...three((run_id) =>
        k.row({ ref: k.pull, ref_identity: k.fact("pr", "7", "pull"), result: "clean", run_id }),
      ),
      k.row({
        ref: k.flat.replace("42", "7"),
        ref_identity: k.fact("issue", "7", "issues"),
        result: "clean",
      }),
    ],
    "correction",
  ],
  [
    "verified PR beside a conflict",
    ["forge.example"],
    (k) => [
      k.row({ ref: k.pull, ref_identity: k.fact("pr", "7", "pull") }),
      k.row({ repo: "example" }),
    ],
    "retry",
  ],
  ["work on the PR before the plan", both, (k) => [k.row(impl), ...k.plan()], "alias"],
  [
    "work on the PR before the plan, conflict",
    both,
    (k) => [k.row(impl), ...k.plan(), k.row({ repo: "example" })],
    "retry",
  ],
  [
    "work on the PR from another base",
    both,
    (k) => [...k.plan(), k.row({ ...impl, base: k.mid }), k.row({ repo: "example" })],
    "retry",
  ],
  ["work on the PR after the plan", both, (k) => [...k.plan(), k.row(impl)], "plan"],
  [
    "cut range beside the plan",
    both,
    (k) => [
      ...k.plan(),
      k.row({ ...impl, ref: "bad", ref_identity: undefined, base: "abc" }),
      k.row({ repo: "example" }),
    ],
    "plan",
  ],
  [
    "missing project beside the plan",
    both,
    (k) => [
      ...k.plan(),
      k.row({ ...impl, ref: "bad", ref_identity: undefined, repo: undefined }),
      k.row({ repo: "example" }),
    ],
    "plan",
  ],
  [
    "work of another project before the plan",
    both,
    (k) => [k.row({ ...impl, repo: "example" }), ...k.plan()],
    "plan",
  ],
  [
    "work on another PR before the plan",
    both,
    (k) => [k.row({ ...impl, ref: k.issue }), ...k.plan()],
    "plan",
  ],
  [
    "two plans at one range at the limit",
    both,
    (k) => [...k.plan(), ...k.plan("work2"), k.row({ repo: "example" })],
    "cap",
  ],
  [
    "two plans at one range below the limit",
    both,
    (k) => [...k.plan(), ...k.plan("work2")],
    "retry",
  ],
  ["two plans at one range, --plan", both, (k) => [...k.plan(), ...k.plan("work2")], "retry"],
  [
    "two plans at one range and another label, --plan",
    both,
    (k) => [...k.plan(), ...k.plan("work2"), k.row({ repo: "example" })],
    "cap",
  ],
  [
    "one plan of the checkout project, --plan",
    both,
    (k) => k.plan("work", { repo: "example" }),
    "plan",
  ],
  [
    "two plans at different ranges",
    both,
    (k) => [...k.plan(), ...k.plan("work2", { base: k.mid }), k.row({ repo: "example" })],
    "plan",
  ],
  [
    "two plans at one range and a third at another",
    both,
    (k) => [...k.plan(), ...k.plan("work2"), ...k.plan("work3", { base: k.mid })],
    "cap",
  ],
  [
    "two plans at one range and a local review without a plan",
    both,
    (k) => [...k.plan(), ...k.plan("work2"), ...k.plan("work3").slice(1)],
    "retry",
  ],
  [
    "two plans at one range and a cap without a range",
    both,
    (k) => [
      ...k.plan(),
      ...k.plan("work2"),
      { ...k.plan()[1], event: "review-cap", cap_decision: "redesign", base: null, head: null },
    ],
    "cap",
  ],
  [
    "two plans at one range after work on the PR",
    both,
    (k) => [k.row(impl), ...k.plan(), ...k.plan("work2")],
    "alias",
  ],
];
for (const [title, hosts, build, expected] of recovery)
  for (const host of hosts)
    void test(`direct recovery evidence on ${host}: ${title}`, (t) => {
      const fx = makeRepoFixture("## Orchestration\n- Repo-name: example\n- Land: squash merge\n");
      const { dir, repo, assets, base, head: mid } = fx;
      t.after(() => rmSync(dir, { recursive: true, force: true }));
      git(repo, ["commit", "-q", "--allow-empty", "-m", "next"]);
      const head = git(repo, ["rev-parse", "HEAD"]);
      const path = host === "github.com" ? "org/demo" : "team/example";
      const project = host + "/" + path;
      const [ref7, issue] = [project + "#7", project + "#42"];
      const calls = join(dir, "calls");
      const ledger = join(dir, "state/ledger.jsonl");
      let [env, adapter] = [fx.env, "github"];
      if (host === "github.com") {
        const bin = join(dir, "bin");
        mkdirSync(bin);
        env = github({ base, head, env, bin, calls });
      } else {
        git(repo, ["remote", "set-url", "origin", "git@forge.example:team/example.git"]);
        const state = {
          repo: project,
          target,
          base,
          head,
          base_ref: "main",
          linked_issues: [issue],
        };
        adapter = makeAdapter(
          join(dir, "read.py"),
          `open(${JSON.stringify(calls)},"a").write("read\\n")\nprint(${JSON.stringify(JSON.stringify(state))})`,
        );
      }
      const fact = (kind: string, item_id: string, route?: string) => ({
        version: 1,
        authority: host,
        repo_path: path,
        kind,
        item_id,
        proof: route === undefined ? { fetch: project } : { fetch: project, route },
      });
      const row = (fields: Row = {}): Row => {
        const ref = fields["ref"] ?? ref7;
        const kind = host === "github.com" ? "pr" : "unknown";
        const identity =
          ref === issue
            ? { ref_identity: fact("issue", "42", "issues") }
            : ref === ref7
              ? { ref_identity: fact(kind, "7") }
              : {};
        return {
          ...cleanRow(ref7, base, head, "r"),
          repo: "candidate",
          result: "findings",
          ...identity,
          ...fields,
        };
      };
      const plan = (id = "work", range: Row = {}) => {
        const namespace = range["repo"] ?? "candidate";
        const ref_identity = { version: 1, kind: "local", namespace, local_id: id };
        const local = { ref: id, run_id: id, ref_identity, ...range };
        return [row({ ...local, ...impl }), row({ ...local, result: "clean" })];
      };
      const flat = `https:-${project.replaceAll("/", "-")}-issues-42`;
      const pull = flat.replace("issues-42", "pull-7");
      const rows = build({ target: ref7, issue, flat, pull, base, head, mid, row, fact, plan });
      const data = rows.map((r) => JSON.stringify(r) + "\n").join("");
      const args = ["--repo", repo, "--ref", ref7, "--risk", "high", "--adapter", adapter];
      args.push("--target", ref7, "--write-receipt", join(dir, "receipt"));
      args.push("--repo-name", "candidate", "--ledger", ledger, "--assets", assets);
      if (title.endsWith("--plan")) args.push("--plan");
      writeFileSync(ledger, data);
      const got = landCheckCmd(args, { cwd: repo, env });
      assert.equal(got.status, "handled");
      const [read, written] = [readFileSync(calls, "utf8"), readFileSync(ledger, "utf8") !== data];
      assert.equal(written, expected === "alias");
      rmSync(calls);
      // Friction is recorded once per state directory.
      rmSync(join(dir, "state"), { recursive: true });
      mkdirSync(join(dir, "state"));
      writeFileSync(ledger, data);
      const oracle = runPy(args, repo, env);
      assert.equal(read, readFileSync(calls, "utf8"));
      assert.equal(readFileSync(ledger, "utf8") !== data, written);
      assert.equal(got.exitCode, oracle.exitCode);
      const action = (text: string) => text.slice(text.indexOf("action: "));
      // The engine replaces the retired correct-identity command in this one hold.
      if (expected === "correction") {
        assert.ok(oracle.stdout.includes("correct-identity"), oracle.stdout);
        assert.ok(got.stdout.includes("cannot prove"), got.stdout);
        return;
      }
      assert.equal(action(got.stdout), action(oracle.stdout));
      const mark = {
        alias: "whether to map",
        retry: "REVIEW_BASE",
        cap: "review-round --cap",
        plan: "overlaps",
      }[expected];
      assert.ok(mark !== undefined && got.stdout.includes(mark), got.stdout);
    });
