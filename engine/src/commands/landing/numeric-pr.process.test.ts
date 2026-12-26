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
    ...rounds.map((event) => other(event, fetch + "#12-ab1c", { fetch }, "12-ab1c")),
    ...[undefined, { ...id, kind: "unverified" }].map((ref_identity) => ({
      ...other("select"),
      ref_identity,
    })),
    ...["2116#7", "2116-files"].map((end) =>
      other("review-round", flat.replace("2080", end), route, "2116"),
    ),
    other("review-round", flat.replace("-pull-2080", "/pull/7-pull-2116"), route, "2116"),
    ...[
      flat.replace("2080", "%37"),
      flat.replace("2080", "07"),
      flat.replace("pull", "pulls"),
      flat.replace("pull", "issues"),
    ].map((ref) => ({ ...web, ref })),
    other("review-round", flat),
    other("review-round", flat, { fetch, route: "PULL" }),
    other("review-round", flat.replace("pull", "issues"), { fetch, route: "issues" }),
    ...["07", "002080"].map((n) => ({ ...round, ref: fetch + "#" + n })),
    ...["7", "2080"].map((n) =>
      other(
        "review-round",
        "github.com/old-org/r#" + n,
        { fetch: "github.com/old-org/r" },
        n,
        "old-org/r",
      ),
    ),
    ...[
      { repo_path: "O/R" },
      { authority: "GITHUB.COM" },
      { version: true },
      { extra: true },
      { proof: { fetch, extra: true } },
      { proof: { fetch: "github.com/O/R" } },
    ].map((change) => ({ ...round, ref_identity: { ...id, ...change } })),
    ...[64, 65].map((size) => {
      const ref = canon.padEnd(size, "1");
      return other("review-round", ref, { fetch }, ref.slice(fetch.length + 1));
    }),
    other("review-round", flat.padEnd(64, "1"), route, flat.padEnd(64, "1").slice(flat.length - 4)),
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
      const before = [...entries, review].map((r) => JSON.stringify(r) + "\n").join("");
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
      false,
      endpoint + "#7",
    );
  }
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
