import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { landCheckCmd } from "./entry-p9b.ts";
import { cleanRow, makeRepoFixture, runPy } from "./node-compositor-fixture.test.ts";

type Row = Record<string, unknown>;
const fetch = "github.com/o/r";
const target = fetch + "#7";
const canon = fetch + "#2080";
const flat = "https:-github.com-o-r-pull-2080";
const route = { fetch, route: "pull" };
const rounds = ["review-round", "review-cap"];
const picks = ["select", "select-receipt", "select-floor", "dispatch-check", "implementation"];
function other(
  event: string,
  ref = canon,
  proof: Row = { fetch },
  item_id = "2080",
  repo_path = "o/r",
) {
  const ref_identity = {
    version: 1,
    kind: "pr",
    authority: "github.com",
    repo_path,
    item_id,
    proof,
  };
  return { event, repo: "demo", ref, ref_identity, ref_shadow: { source: "history" } };
}
const round = other("review-round");
const web = other("review-round", flat, route);
function history() {
  const rows: Row[] = [];
  for (const ref of [canon, "github.com-o-r#2080"]) {
    rows.push({
      ...other("review-round", ref),
      blocking: true,
      pin: true,
      cap_decision: "land",
      preserved_from: "previous",
    });
    for (const decision of ["final-review", "close-and-redesign"])
      rows.push({ ...other("review-cap", ref), decision, cap_v1: 1 });
  }
  for (const event of [...picks, "dispatch", "complete", "self-review", "failure", "escalate"])
    rows.push(other(event), other(event, canon, { adapter: "github", target: canon }));
  for (const scheme of ["https", "http"])
    for (const name of ["pull", "pulls", "pull-requests", "merge_requests"])
      for (const event of [...rounds, ...picks, "complete"])
        rows.push(
          other(event, scheme + ":-github.com-o-r-" + name + "-2080", { fetch, route: name }),
        );
  return rows;
}
const own = (event: string, proof: Row = { fetch }) => other(event, "github.com-o-r#7", proof, "7");
const flatIssue = "https:-github.com-o-r-issues-400";
const local = { kind: "local", local_id: "plan:step-400" };
function unrelated(base: string, head: string): Row[] {
  const events = [
    ...rounds,
    ...picks,
    "escalate",
    "complete",
    "merge-review-chain",
    "self-review",
    "dispatch",
    "filing",
  ];
  return [
    other("review-round", flat.replace("-pull-2080", "/pull/7-pull-2116"), route, "2116"),
    ...events.flatMap((event) =>
      ["repo#400", "github.com-o-r#400", fetch + "#400", "plan:step-400"].map((ref) => ({
        event,
        repo: "demo",
        ref,
        base,
        head,
        decision: "close-and-redesign",
      })),
    ),
    ...["#400-part1", "https:-github.com-o-r-pull-400"].map((ref) => ({
      ...round,
      ref,
      ref_identity: { kind: "unverified", claim: ref },
    })),
    {
      ...round,
      ref: flatIssue,
      linked_issues: [],
      ref_identity: { kind: "issue", item_id: "400" },
    },
    ...["implementation", "review-round"].map((event) => ({
      event,
      repo: "demo",
      ref: "plan:step-400",
      base,
      head,
      ref_identity: local,
    })),
    { event: "select", repo: "demo", ref: "plan:step-400", ref_identity: local },
    ...["merge-review-chain", "review-cap"].map((event) =>
      other(event, "https://github.com/o/r/pull/2080", route),
    ),
    ...["github.com-o-r#7-", "repo#400-"].map((ref) => ({
      ...round,
      ref: ref.padEnd(64, "a"),
      ref_identity: undefined,
    })),
    { event: "dispatch-check", ref: "#400-suffix" },
    ...rounds.map((event) => other(event, fetch + "#12-ab1c", { fetch }, "12-ab1c")),
    ...[flat, flat + "-files", flat.replace("pull", "issues"), fetch + "#002080"].map((ref) => ({
      ...web,
      ref,
    })),
    ...[
      { repo_path: "O/R" },
      { authority: "GITHUB.COM" },
      { version: true },
      { extra: true },
      { proof: { fetch, extra: true } },
    ].map((change) => ({ ...round, ref_identity: { ...round.ref_identity, ...change } })),
  ];
}
function misses(digest: string): Row[] {
  const id = round.ref_identity;
  return [
    ...[undefined, target, canon].map((ref) => ({
      event: "identity-correction",
      repo: "demo",
      ref,
    })),
    other("review-round", "github.com/O/R#7", { fetch }, "7"),
    other("review-round", fetch + "#0007", { fetch }, "0007"),
    other("review-round", flat.replace("2080", "7"), route, "7"),
    ...rounds.flatMap((event) =>
      ["amendment_of", "amends", "parent_digest", "parent_row_id", "parent_conflict"].map(
        (key) => ({ ...other(event), [key]: digest }),
      ),
    ),
    { ...round, linked_issues: [target] },
    other("review-round", flat.replace("2080", "2116#7"), route, "2116"),

    ...["%37", "07", "7-files"].map((end) => ({ ...web, ref: flat.replace("2080", end) })),
    ...[
      "repo#7",
      "github.com-o-r#007",
      "https://github.com/o/r/pull/%37",
      "old-org/r#7",
      "a".repeat(62) + "#7",
    ].map((ref) => ({ ...round, ref })),
    { event: "dispatch-check", ref: "github.com-o-r#7" },
    ...[{ claim: "#7" }, { item_id: "007" }, { local_id: "007" }].map((ref_identity) => ({
      ...round,
      ref_identity,
    })),
    ...["%", "é", "\t"].flatMap((ch) => [
      { ...round, ref: "repo" + ch + "#400" },
      ...["claim", "item_id", "local_id"].map((key) => ({
        ...round,
        ref_identity: { [key]: "a" + ch + "b" },
      })),
    ]),
    ...[
      undefined,
      { ...id, kind: "unverified" },
      { ...id, repo_path: "O/R" },
      { ...id, repo_path: "o/s" },
      { ...id, proof: { fetch, extra: true } },
    ].map((change) => ({ ...own("select"), ref_identity: change && { ...change, item_id: "7" } })),
    own("scope"),
    { ...own("select"), ref: "https:-github.com-o-r-pull-7" },
  ];
}

void test("numeric PR preflight agrees with Python land-check", async (t) => {
  const fx = makeRepoFixture("## Orchestration\n- Repo-name: demo\n- Land: squash merge\n");
  t.after(() => rmSync(fx.dir, { recursive: true, force: true }));
  const { repo, base, head, env, assets } = fx;
  const adapter = join(fx.dir, "adapter");
  let index = 0;
  function compare(
    name: string,
    rows: Row[],
    native: boolean,
    subject = target,
    linked_issues: string[] = [],
    review = cleanRow(subject.toLowerCase(), base, head, "rev"),
    archive = false,
  ) {
    return t.test(name, () => {
      const endpoint = subject.split("#")[0];
      execFileSync("git", ["remote", "set-url", "origin", "https://" + endpoint + ".git"], {
        cwd: repo,
        env,
      });
      const state = {
        repo: endpoint,
        target: subject,
        base,
        head,
        base_ref: "main",
        draft: false,
        merge_queue: false,
        linked_issues,
      };
      writeFileSync(adapter, "#!/bin/sh\ncat >/dev/null\necho '" + JSON.stringify(state) + "'\n", {
        mode: 0o755,
      });
      const ledger = join(fx.dir, String(index++) + ".jsonl");
      const receipt = ledger + ".receipt";
      const args = [
        "--ref",
        subject,
        "--target",
        subject,
        "--risk",
        "low",
        "--repo-dir",
        repo,
        "--adapter",
        adapter,
        "--assets",
        assets,
        "--ledger",
        ledger,
        "--write-receipt",
        receipt,
      ];
      const entries = rows.map((r, i) =>
        r.event === "review-round"
          ? {
              ...cleanRow(String(r.ref), base, head, "other" + i),
              ...r,
              result: "findings",
              findings: { correctness: 2 },
            }
          : r,
      );
      // One-call landing canonicalizes the GitHub target before selecting its review.
      const rotated = ledger + ".archive-0000000000000001";
      const archived = entries.map((r) => JSON.stringify(r) + "\n").join("");
      if (archive) writeFileSync(rotated, archived);
      const before = [...(archive ? [] : entries), review]
        .map((r) => JSON.stringify(r) + "\n")
        .join("");
      writeFileSync(ledger, before);
      const expected = runPy(args, repo, env);
      if (native) assert.equal(expected.exitCode, 0, expected.stdout);
      if (review.ref !== subject.toLowerCase()) {
        assert.equal(expected.exitCode, review.result === "clean" ? 0 : 3, expected.stdout);
        if (review.result === "findings")
          assert.ok(expected.stdout.toLowerCase().includes("finding"), expected.stdout);
      }
      assert.ok([0, 3].includes(expected.exitCode), expected.stderr + expected.stdout);
      const decision = () => (JSON.parse(readFileSync(receipt, "utf8")) as Row).decision;
      const wanted = expected.exitCode === 0 ? decision() : null;
      rmSync(receipt, { force: true });
      writeFileSync(ledger, before);
      const actual = landCheckCmd(args, { cwd: repo, env });
      assert.equal(actual.status, native ? "handled" : "defer", JSON.stringify(actual));
      if (actual.status === "defer") {
        assert.equal(readFileSync(ledger, "utf8"), before);
        assert.ok(!existsSync(receipt));
        assert.deepEqual(Object.keys(actual).sort(), ["reason", "status"]);
        if (archive) assert.equal(readFileSync(rotated, "utf8"), archived);
      } else {
        assert.deepEqual(actual, { ...expected, status: "handled" });
        assert.equal(decision(), wanted);
      }
    });
  }
  for (const ref of [
    "https:-github.com-o-r-pull-7",
    "github.com/O/R#7",
    "github.com-o-r#7",
    "GitHub.com/o/r#7",
  ]) {
    for (const result of ["clean", "findings"]) {
      const proof = ref.startsWith("https:") ? route : { fetch };
      const { ref_identity } = other("review-round", ref, proof, "7");
      const findings = result === "clean" ? {} : { correctness: 2 };
      const review = { ...cleanRow(ref, base, head, "rev"), ref_identity, result, findings };
      await compare(result + " " + ref, [other("review-cap")], false, target, [], review);
    }
  }
  await compare("canonical, shadow and web history", history(), true);
  const mixed = ["github.com/O/R#2080", "github.com-O-R#2080", "GITHUB.COM/O/R#2080"].map(
    (ref) => ({ ...round, ref }),
  );
  mixed.push({ ...web, ref: "https:-github.com-O-R-pull-2080" });
  for (const subject of [target, "github.com/O/R#7"]) await compare(subject, mixed, true, subject);
  const mixedSubject = "github.com/O/R#7";
  await compare(
    "subject review under supplied spelling",
    [other("review-round", mixedSubject, { fetch }, "7")],
    false,
    mixedSubject,
  );
  const both = rounds.flatMap((event) => [other(event), other(event, flat, route)]);
  await compare("distinct issue", both, true, target, [fetch + "#9999"]);
  for (const path of ["org/issues", "issues/r"]) {
    const endpoint = "github.com/" + path;
    await compare(
      path,
      [other("review-round", endpoint + "#2080", { fetch: endpoint }, "2080", path)],
      path === "org/issues",
      endpoint + "#7",
    );
    await compare(
      "ambiguous route " + path,
      [
        other(
          "review-round",
          "https:-github.com-" + path.replace("/", "-") + "-pull-2080",
          { fetch: endpoint, route: "pull" },
          "2080",
          path,
        ),
      ],
      path === "org/issues",
      endpoint + "#7",
    );
  }
  for (const archive of [false, true])
    await compare(
      "disjoint history archive=" + String(archive),
      unrelated("b".repeat(40), head),
      true,
      target,
      [],
      undefined,
      archive,
    );
  for (const subject of [target, mixedSubject]) {
    for (const proof of [{ fetch }, { adapter: "github", target }, route]) {
      await compare(
        "own verified " + subject + JSON.stringify(proof),
        [...picks, "escalate", "complete", "self-review", "dispatch", "failure"].map((e) =>
          own(e, proof),
        ),
        true,
        subject,
      );
    }
  }
  for (const ref_identity of [undefined, local]) {
    const plan = { repo: "demo", ref: "plan:step-400", ref_identity, base, head };
    for (const event of ["implementation", "review-round"])
      await compare("same base " + event, [{ ...plan, event }], false);
    await compare(
      "same base plan chain",
      [
        { ...plan, event: "implementation" },
        { ...plan, event: "review-round" },
      ],
      false,
    );
  }
  for (const ref_identity of [undefined, { kind: "issue", item_id: "400" }]) {
    const row = { ...round, ref: flatIssue, ref_identity };
    await compare("linked issue", [row], false, target, [fetch + "#400"]);
    await compare("row linkage", [{ ...row, linked_issues: [fetch + "#999"] }], false);
  }
  execFileSync("git", ["branch", "-m", "feat/x"], { cwd: repo, env });
  execFileSync("git", ["pack-refs", "--all"], { cwd: repo, env });
  assert.ok(!existsSync(join(repo, ".git/refs/heads/feat")));
  await compare("packed branch", [], true);
  const subjectRow = cleanRow(target, base, head, "rev");
  const digest = createHash("sha256")
    .update(JSON.stringify(subjectRow, Object.keys(subjectRow).sort()))
    .digest("hex");
  for (const [i, r] of misses(digest).entries())
    await compare("near miss " + i + " " + String(r.ref), [r], false);
  for (const issue of [canon, fetch + "#abc"])
    for (const r of [round, web]) await compare(issue + " " + r.ref, [r], false, target, [issue]);
  const long = fetch.padEnd(59, "r");
  await compare(
    "long subject",
    [other("review-round", long + "#8", { fetch: long }, "8", long.slice(11))],
    false,
    long + "#7777",
  );
  const legacy = { [target]: { repo: "demo", ref: "o-r#7" } };
  writeFileSync(
    assets,
    "preferences:\n  review:\n    legacy_item_refs: " + JSON.stringify(legacy) + "\n",
  );
  await compare("legacy", [round], false);
});

void test("cleaned selection receipts raise the reviewer floor for a same-family review", (t) => {
  const fx = makeRepoFixture(
    '## Orchestration\n- Repo-name: demo\n- Land: squash merge\n- Review-options: {"cross_family_high_risk": true}\n',
  );
  t.after(() => rmSync(fx.dir, { recursive: true, force: true }));
  const { repo, base, head, env, assets } = fx;
  execFileSync("git", ["remote", "set-url", "origin", "https://" + fetch + ".git"], {
    cwd: repo,
    env,
  });
  const adapter = join(fx.dir, "adapter");
  const state = {
    repo: fetch,
    target,
    base,
    head,
    base_ref: "main",
    draft: false,
    merge_queue: false,
  };
  writeFileSync(adapter, "#!/bin/sh\ncat >/dev/null\necho '" + JSON.stringify(state) + "'\n", {
    mode: 0o755,
  });
  const catalog = join(fx.dir, "catalog.yaml");
  writeFileSync(
    catalog,
    "models:\n  - { id: alpha, family: a, provider: pool-a, rating: 30, scores: { high: 30 } }\n  - { id: beta, family: b, provider: pool-b, rating: 52, scores: { high: 52 } }\n",
  );
  const ledger = join(fx.dir, "ledger.jsonl");
  const args = [
    "--ref",
    target,
    "--target",
    target,
    "--risk",
    "high",
    "--repo-dir",
    repo,
    "--adapter",
    adapter,
    "--assets",
    assets,
    "--catalog",
    catalog,
    "--available",
    "pool-a:alpha,pool-b:beta",
    "--ledger",
    ledger,
    "--write-receipt",
    join(fx.dir, "receipt"),
  ];
  const model = { model: "alpha", family: "a", provider: "pool-a", effort: "high" };
  const impl = { ...own("implementation"), base, head, role: "implementer", ...model };
  const review = {
    ...cleanRow(target, base, head, "review"),
    ...model,
    author_family: "a",
    implementer: "alpha",
    role: "reviewer",
    relation: "same-family",
  };
  for (const event of ["select-receipt", "select-floor", "select"]) {
    for (const complexity of ["hard", "complex"]) {
      const selection = { ...own(event), base, head, role: "reviewer", complexity };
      const before = [impl, selection, review].map((r) => JSON.stringify(r) + "\n").join("");
      writeFileSync(ledger, before);
      const expected = runPy(args, repo, env);
      assert.equal(expected.exitCode, complexity === "hard" ? 0 : 3, JSON.stringify(expected));
      if (complexity === "hard") assert.ok(expected.stdout.includes("same-family"));
      const digest = () =>
        (JSON.parse(readFileSync(join(fx.dir, "receipt"), "utf8")) as { evidence: string })
          .evidence;
      const evidence = complexity === "hard" ? digest() : null;
      rmSync(join(fx.dir, "receipt"), { force: true });
      writeFileSync(ledger, before);
      assert.deepEqual(landCheckCmd(args, { cwd: repo, env }), { ...expected, status: "handled" });
      if (complexity === "hard") assert.equal(digest(), evidence);
      rmSync(join(fx.dir, "receipt"), { force: true });
    }
  }
});

void test("canonical targets report redesign advisories and noncanonical targets defer", (t) => {
  const fx = makeRepoFixture("## Orchestration\n- Repo-name: demo\n- Land: squash merge\n");
  t.after(() => rmSync(fx.dir, { recursive: true, force: true }));
  const { repo, base, head, env, assets } = fx;
  const endpoint = "github.com/org/demo";
  const state = join(fx.dir, "state.json"),
    ledger = join(fx.dir, "ledger.jsonl"),
    receipt = join(fx.dir, "receipt");
  for (const ref of [endpoint + "#7", "https:-github.com-org-demo-pull-7"]) {
    writeFileSync(
      state,
      JSON.stringify({
        repo: endpoint,
        target: ref,
        base,
        head,
        base_ref: "main",
        draft: false,
        merge_queue: false,
      }),
    );
    const row = {
      ...cleanRow(ref, base, head, "review"),
      result: "regression",
      finding_classes: { "regression-vs-base": 1 },
    };
    const before = JSON.stringify(row) + "\n";
    writeFileSync(ledger, before);
    const args = [
      "--ref",
      ref,
      "--target",
      ref,
      "--risk",
      "medium",
      "--repo-dir",
      repo,
      "--forge-state",
      state,
      "--assets",
      assets,
      "--ledger",
      ledger,
      "--write-receipt",
      receipt,
    ];
    const py = runPy(args, repo, env);
    assert.equal(py.exitCode, 3, py.stdout);
    assert.ok(py.stdout.includes(ref.includes("#") ? "redesign" : "canonical target"), py.stdout);
    writeFileSync(ledger, before);
    const result = landCheckCmd(args, { cwd: repo, env });
    if (ref.includes("#")) assert.deepEqual(result, { status: "handled", ...py });
    else assert.equal(result.status, "defer", JSON.stringify(result));
    assert.equal(readFileSync(ledger, "utf8"), before);
    assert.ok(!existsSync(receipt));
  }
});
