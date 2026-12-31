import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdirSync, renameSync, writeFileSync } from "node:fs";
import { test } from "node:test";

import { capFixture, moveCheckout, type Row } from "./cap-landing-fixture.test.ts";
import { findings, ref } from "./full-range-fixture.process.test.ts";

const FINAL = { cap_decision: "land", run_id: "final" };
const ADVISORY = "advisory: PR-7: review cap ";

for (const round_counting of ["patch", "review"])
  for (const post_cap_fix_review of ["never", "once"])
    for (const kind of ["clean", "findings", "over", "shared label"]) {
      void test(`cap reached: ${round_counting}, ${post_cap_fix_review}, ${kind}`, (t) => {
        const fx = capFixture(t, { max_rounds: 2, round_counting, post_cap_fix_review });
        const rows = fx.rounds(kind === "over" ? 3 : 2);
        if (kind === "findings") Object.assign(rows[1] ?? {}, findings);
        if (kind === "shared label") rows[1] = { ...rows[1], ...findings, ref: "local#7" };
        if (kind === "shared label") fx.deferred(rows, "complex ref");
        else if (kind === "clean") fx.parity(rows, 0);
        else fx.parity(rows, 3, "review-round --cap ");
      });
    }

for (const on_cap of ["ask", "final-review"])
  void test("the pending decision follows on_cap=" + on_cap, (t) => {
    const fx = capFixture(t, { max_rounds: 1, on_cap });
    const out = fx.parity(fx.rounds(1, findings), 3, "review-round --cap ");
    assert.equal(out.includes("then report it to the user"), on_cap === "ask");
  });

void test("a repeated patch and a hygiene delta do not spend the cap", (t) => {
  const fx = capFixture(t, { max_rounds: 2, round_counting: "patch" });
  const rows = fx.rounds(3, { patch_id: "p" });
  Object.assign(rows[2] ?? {}, { hygiene_delta: true, charge_v1: 0, patch_id: "q" });
  fx.parity(rows, 0);
});

void test("an amendment recounts the first position of its run", (t) => {
  const fx = capFixture(t, { max_rounds: 2, round_counting: "patch" });
  const [one = {}, two = {}] = fx.rounds(2, { patch_id: "p" });
  fx.parity([one, two, { ...one, patch_id: "q" }], 0);
});

void test("the limit round must cover the landing range", (t) => {
  const fx = capFixture(t, { max_rounds: 2 });
  fx.commit("later");
  fx.parity(fx.rounds(2), 3, "review-round --cap ");
});

void test("only the round that reached the limit approves the landing", (t) => {
  const fx = capFixture(t, { max_rounds: 2, round_counting: "patch" });
  const rows = fx.rounds(3, { patch_id: "p" });
  Object.assign(rows[1] ?? {}, { patch_id: "q" });
  Object.assign(rows[2] ?? {}, { patch_id: "q" });
  fx.parity(rows, 0);
});

for (const covered of [true, false])
  void test("a delta limit round needs its predecessor: " + String(covered), (t) => {
    const fx = capFixture(t, { max_rounds: 2 });
    const [one = {}, two = {}] = fx.rounds(2);
    const tip = fx.commit("later");
    if (!covered) one.role = "implementer";
    fx.parity([one, { ...two, head: tip, delta_from: fx.head }], covered ? 0 : 3);
  });

for (const missing of ["implementer", "run_id"])
  void test("the correction cycle needs the spending review's " + missing, (t) => {
    const fx = capFixture(t, { max_rounds: 1, post_cap_fix_review: "once" });
    const [row = {}] = fx.rounds(1);
    delete row[missing];
    fx.parity([row], 3, "restore the ordinary review that exhausted max_rounds");
  });

void test("a cycle verdict without its reservation holds", (t) => {
  const fx = capFixture(t, { max_rounds: 1, post_cap_fix_review: "once" });
  const rows = [...fx.rounds(1), { ...fx.first, ...FINAL, cap_cycle: "c" }];
  fx.parity(rows, 3, "restore the bound final verdict");
});

for (const decision of ["ask", "close-and-redesign", "final-review"])
  void test("a recorded decision without its verdict holds: " + decision, (t) => {
    const fx = capFixture(t, { max_rounds: 2 });
    const out = fx.parity([...fx.rounds(2), fx.cap({ decision })], 3, "review-round --cap ");
    assert.ok(out.includes(ADVISORY + decision), out);
  });

for (const worker_run of [undefined, "worker"])
  void test("a pending final review on another base pins the range: " + worker_run, (t) => {
    const fx = capFixture(t, { max_rounds: 2 });
    const rows = [...fx.rounds(2), fx.cap({ base: "a".repeat(40), worker_run })];
    const out = fx.parity(rows, 3, "review-round --cap ");
    assert.equal(out.includes("--base " + fx.base), worker_run === undefined, out);
  });

for (const decision of ["final-review", "close-and-redesign"])
  void test("a version 1 cap holds while the correction is disabled: " + decision, (t) => {
    const fx = capFixture(t, { max_rounds: 2 });
    const slot = fx.cap({ decision, cap_v1: 1, worker_run: "final" });
    fx.parity([...fx.rounds(2), slot, { ...fx.first, ...FINAL }], 3, "restore post_cap_fix_review");
  });

const landed = (fx: ReturnType<typeof capFixture>, extra: Row = {}): Row[] => [
  ...fx.rounds(2, findings),
  fx.cap({ worker_run: "final" }),
  { ...fx.first, implementer: "alpha", ...FINAL, ...extra },
];

void test("a final land on the exact range lands without a cap advisory", (t) => {
  const fx = capFixture(t, { max_rounds: 2 });
  const out = fx.parity(landed(fx, { resolves: ["run1", "run2"] }), 0);
  assert.ok(!out.includes(ADVISORY), out);
});

void test("a final land after findings on earlier heads", (t) => {
  const fx = capFixture(t, { max_rounds: 2 });
  const old = landed(fx);
  const head = fx.commit("fix");
  const rows = old.map((r, i) => (i > 1 ? { ...r, head } : r));
  Object.assign(rows[3] ?? {}, { role: "reviewer" });
  fx.parity(rows, 0);
});

void test("a final verdict other than land asks for the redesign", (t) => {
  const fx = capFixture(t, { max_rounds: 2 });
  const rows = landed(fx, { ...findings, cap_decision: "close-and-redesign" });
  const out = fx.parity(rows, 3, "review-round --cap ");
  assert.ok(out.includes("--close-and-redesign"), out);
  assert.ok(out.includes(ADVISORY + "close-and-redesign"), out);
});

void test("a final land survives a target that moved past the branch base", (t) => {
  const fx = capFixture(t, { max_rounds: 2 });
  const { git } = fx;
  const rows = landed(fx, { resolves: ["run1", "run2"] });
  git("checkout", "-q", "--detach", fx.base);
  const tip = fx.commit("upstream");
  git("checkout", "-q", "feat");
  const { py } = fx.compare(rows, tip);
  assert.equal(py.exitCode, 3, py.stdout);
});

void test("a patch that changed after the final review names its paths", (t) => {
  const fx = capFixture(t, { max_rounds: 2 });
  const rows = landed(fx);
  fx.commit("later.ts");
  fx.parity(rows, 3, "the PR patch changed after the cap (later.ts)");
});

void test("an empty commit after the final review is ineligible", (t) => {
  const fx = capFixture(t, { max_rounds: 2 });
  const rows = landed(fx);
  fx.git("commit", "--allow-empty", "-qm", "same");
  fx.parity(rows, 3, "--close-and-redesign");
});

void test("a base that includes the reviewed head recovers the full range", (t) => {
  const fx = capFixture(t, { max_rounds: 2 });
  const rows = landed(fx);
  fx.commit("later.ts");
  fx.parity(rows, 3, "the supplied base includes the reviewed head", fx.head);
});

void test("a missing reviewed object holds with a recovery command", (t) => {
  const fx = capFixture(t, { max_rounds: 2 });
  const rows = landed(fx, { head: "a".repeat(40) });
  fx.parity(rows, 3, "missing reviewed commits");
});

void test("a preserved patch on a moved base requires the update chain", (t) => {
  const fx = capFixture(t, { max_rounds: 2 });
  const rows = landed(fx);
  fx.git("checkout", "-q", "--detach", fx.base);
  const base = fx.commit("upstream");
  fx.git("cherry-pick", fx.head);
  fx.parity(rows, 3, "dispatch the selected reviewer", base);
});

for (const [field, value] of Object.entries({
  scope: "range-diff",
  old_base: "a".repeat(40),
  old_head: "a".repeat(40),
  unexecuted: ["native"],
  candidate_sha256: "c",
  candidate_manifest_sha256: "c",
  adjudication_ids: ["one"],
}))
  void test("unsupported cap evidence defers before the lock: " + field, (t) => {
    const fx = capFixture(t, { max_rounds: 2 });
    const [one = {}, two = {}] = fx.rounds(2);
    fx.deferred([one, { ...two, [field]: value }], "review " + field);
  });

void test("unsupported evidence under a shared cap number defers", (t) => {
  const fx = capFixture(t, { max_rounds: 2 });
  const [one = {}, two = {}] = fx.rounds(2);
  const local = { ...two, ref: "local#7" };
  fx.deferred([one, { ...local, candidate_sha256: "c" }], "cap candidate");
  fx.deferred([one, { ...local, adjudication_ids: ["x"] }], "cap adjudication history");
});

void test("a cap decision under another label defers", (t) => {
  const fx = capFixture(t, { max_rounds: 2 });
  fx.deferred([...fx.rounds(1), fx.cap({ ref: "PR-7" })], "review-cap label");
});

void test("a cap decision under another repository name defers", (t) => {
  const fx = capFixture(t, { max_rounds: 2 });
  fx.deferred([...fx.rounds(1), fx.cap({ repo: "other" })], "repo");
});

void test("a cap decision holds below the round limit", (t) => {
  const fx = capFixture(t, { max_rounds: 5 });
  fx.parity([...fx.rounds(1), fx.cap({ decision: "close-and-redesign" })], 3, ref);
});

for (const name of ["checkout-next", "feature-0123456789abcdef"])
  void test("an unqualified limit round repeats the cap action from " + name, (t) => {
    const fx = capFixture(t, { max_rounds: 2 });
    moveCheckout(fx, name);
    const author = { event: "complete", repo: "demo", ref, role: "implementer", run_id: "run2" };
    fx.parity([author, ...fx.rounds(2)], 3, "review-round --cap ");
  });

for (const count of [2, 3])
  void test("a generated checkout name keeps the cap hold unrecorded: " + String(count), (t) => {
    const fx = capFixture(t, { max_rounds: 2 });
    moveCheckout(fx, "feature-0123456789abcdef");
    fx.parity(fx.rounds(count), count === 2 ? 0 : 3);
  });

void test("seeded post-cap update selections and author exclusions", (t) => {
  let seed = 617;
  const next = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
  for (let i = 0; i < Number(process.env.AO_UPDATE_COUNT ?? 14); i++) {
    const kind = i % 14;
    const fx = capFixture(t, { max_rounds: 2, cross_family_high_risk: "strict" });
    const catalog = fx.ledger + ".yaml";
    const family = kind === 6 ? "first" : "second";
    writeFileSync(
      catalog,
      "models:\n  - id: alpha\n    family: first\n    provider: local\n  - id: beta\n    family: " +
        family +
        "\n    provider: local\n",
    );
    fx.args.push("--catalog", catalog);
    if (kind === 5 || kind === 6) fx.args[fx.args.indexOf("low")] = "high";
    const rows = landed(fx, { role: "reviewer", model: "beta", provider: "local", effort: "high" });
    fx.git("checkout", "-q", "--detach", fx.base);
    const base = fx.commit("upstream" + String(next()));
    fx.git("cherry-pick", fx.head);
    if (next() % 2) fx.git("commit", "--amend", "-qm", "amend");
    const head = fx.git("rev-parse", "HEAD");
    const run_id = "review-" + head + "-1";
    const common = { repo: "demo", ref, base, head, role: "reviewer", run_id };
    const worker = "worker" + String(next());
    const rung = "local:beta@high";
    const receipt = { ...common, event: "select-receipt", rung };
    const selected = {
      ...common,
      event: "select",
      worker_run: worker,
      requested: rung,
      model: "beta",
      provider: "local",
      effort: "high",
    };
    const update = {
      ...fx.first,
      ...selected,
      ...FINAL,
      run_id: worker,
      implementer: "alpha",
      full_rebase: true,
      family,
      author_family: "first",
      relation: kind === 6 ? "same-family" : "cross-family",
      event: "review-round",
    };
    const vary = () => {
      if (kind === 1) selected.requested = "wrong";
      if (kind === 2) selected.worker_run = "other";
      if (kind === 3) update.implementer = "beta";
      if (kind === 4)
        rows.push({
          ...common,
          event: "complete",
          role: "orchestrator",
          worker_run: worker,
          model: "alpha",
        });
      if (kind === 5) rows.push({ ...common, event: "self-review", model: "beta" });
      if (kind === 7) rows.unshift(receipt, selected);
      else rows.push(receipt, selected);
      if (kind === 8) selected.effort = "low";
      if (kind === 9)
        rows.push({
          ...common,
          event: "future",
          ref_identity: {
            version: 1,
            kind: "unverified",
            item_kind: "pr",
            item_id: "7",
            claim: "",
          },
        });
      if (kind === 10) Object.assign(rows[3] ?? {}, { head: fx.git("rev-parse", "HEAD^{tree}") });
      if (kind === 11) fx.commit("changed");
      if (kind === 12) rows.push({ ...common, event: "self-review", model: "missing" });
      if (kind === 13) {
        fx.args.push("--available", "local:beta");
        selected.model = "alpha";
      }
    };
    vary();
    rows.push(update);
    if (kind === 12) fx.parity(rows, 3, "restore model 'missing'", base);
    else if (kind === 10) fx.parity(rows, 3, "missing reviewed commits", base);
    else if (kind === 9 || kind === 11)
      fx.deferred(rows, kind === 9 ? "unverified ref identity" : "cap patch range", base);
    else fx.parity(rows, kind === 0 ? 0 : 3, kind === 0 ? "" : "review-" + head + "-2", base);
  }
});

for (const role of ["orchestrator", "reviewer"])
  void test("ranking ignores an unrelated select without base for " + role, (t) => {
    const fx = capFixture(t, { max_rounds: 2 });
    fx.git("checkout", "-q", "--detach", fx.base);
    const base = fx.commit("upstream");
    fx.git("cherry-pick", fx.head);
    const run_id = "review-" + fx.git("rev-parse", "HEAD") + "-1";
    fx.parity([...landed(fx), { event: "select", role, run_id }], 3, "--run-id " + run_id, base);
  });

for (const checkoutPolicy of [true, false])
  void test(
    checkoutPolicy
      ? "checkout policy blocks a same-family update"
      : "null and absent selection IDs bind the same worker",
    (t) => {
      const fx = capFixture(t, { max_rounds: 2 });
      const catalog = fx.ledger + ".yaml";
      const family = checkoutPolicy ? "first" : "second";
      writeFileSync(
        catalog,
        "models:\n  - id: alpha\n    family: first\n    provider: local\n  - id: beta\n    family: " +
          family +
          "\n    provider: local\n",
      );
      fx.args.push("--catalog", catalog);
      if (checkoutPolicy) {
        writeFileSync(
          fx.ledger.replace("ledger.jsonl", "state/assets.yaml"),
          "preferences:\n  review:\n    cross_family_high_risk: true\n",
        );
        fx.args[fx.args.indexOf("low")] = "high";
        writeFileSync(
          fx.repo + "/AGENTS.md",
          '## Orchestration\n- Repo-name: demo\n- Land: squash merge\n- Review-options: {"max_rounds":2,"chain_automatic_merges":false,"cross_family_high_risk":true}\n',
        );
        fx.git("commit", "-qam", "require cross-family review");
      }
      const old = fx.git("rev-parse", "HEAD");
      const reviewer = { role: "reviewer", provider: "local", model: "beta", effort: "high" };
      const rows = landed(fx, { ...reviewer, head: old });
      rows.splice(0, 2, ...fx.rounds(2, { head: old }));
      Object.assign(rows[2] ?? {}, { head: old });
      fx.git("checkout", "-q", "--detach", fx.base);
      const base = fx.commit("upstream");
      fx.git("cherry-pick", fx.base + ".." + old);
      const head = fx.git("rev-parse", "HEAD");
      const common = { repo: "demo", ref, base, head, ...reviewer };
      if (checkoutPolicy)
        rows.push({
          ...common,
          event: "implementation",
          role: "implementer",
          model: "alpha",
          family: "first",
          run_id: "author",
        });
      const rung = "local:beta@high";
      rows.push(
        { ...common, event: "select-receipt", rung, run_id: checkoutPolicy ? "s" : null },
        {
          ...common,
          event: "select",
          requested: rung,
          worker_run: "update",
          ...(checkoutPolicy ? { run_id: "s" } : {}),
        },
        {
          ...fx.first,
          ...common,
          ...FINAL,
          run_id: "update",
          full_rebase: true,
          implementer: "alpha",
          family,
          author_family: "first",
          relation: checkoutPolicy ? "same-family" : "cross-family",
        },
      );
      fx.parity(
        rows,
        checkoutPolicy ? 3 : 0,
        checkoutPolicy ? "dispatch the selected reviewer" : "",
        base,
      );
    },
  );

void test("conflicting cap replay leaves the checkout object database untouched on defer", (t) => {
  const fx = capFixture(t, { max_rounds: 2 });
  const rows = landed(fx);
  fx.git("checkout", "-q", "--detach", fx.base);
  const base = fx.commit("feat.txt");
  writeFileSync(fx.repo + "/feat.txt", "resolved\n");
  fx.git("commit", "-qam", "resolve");
  fx.deferred(rows, "cap patch range", base);
});

for (const variant of ["confined", "unrelated", "byte"]) {
  void test("REC-" + variant + " defers before conflict replay", (t) => {
    const fx = capFixture(t, { max_rounds: 2 });
    const commit = (content: string) => {
      writeFileSync(fx.repo + "/feat.txt", content);
      fx.git("commit", "-qam", "edit");
      return fx.git("rev-parse", "HEAD");
    };
    const text = "top\ncommon\n3\n4\n5\n6\n7\n8\n9\nend\n";
    const base = commit(text);
    const head = commit(text.replace("common", "pr").replace("end", "feature"));
    const rows = landed(fx).map((row) => ({ ...row, base, head }));
    fx.git("checkout", "-q", "--detach", base);
    const next = commit(text.replace("common", "main"));
    const resolved = text.replace("common", "both").replace("end", "feature");
    commit(
      variant === "confined"
        ? resolved
        : resolved.replace("top", variant === "byte" ? "top\r" : "edited"),
    );
    const result = fx.compare(rows, next);
    assert.equal(result.py.exitCode, 3);
    assert.equal(result.reason, "cap patch range");
  });
}

void test("advanced supplied cap base uses the original merge base", (t) => {
  const fx = capFixture(t, { max_rounds: 2 });
  fx.git("checkout", "-q", "--detach", fx.base);
  const supplied = fx.commit("README.md");
  const rows = landed(fx).map((row) => ({ ...row, base: supplied }));
  const base = fx.commit("upstream");
  fx.git("cherry-pick", fx.head);
  fx.parity(rows, 3, "dispatch the selected reviewer", base);
});

/** The PR edits README.md, whose blob on the old base only a patch read needs. */
function editedReadme(fx: ReturnType<typeof capFixture>) {
  const edit = (file: string, text: string) => {
    writeFileSync(fx.repo + "/" + file, text);
    fx.git("add", file);
    fx.git("commit", "-qm", "edit " + file);
    return fx.git("rev-parse", "HEAD");
  };
  const head = edit("README.md", "edited\n");
  const rows = landed(fx).map((row) => ({ ...row, head }));
  fx.git("checkout", "-q", "--detach", fx.base);
  const base = fx.commit("upstream");
  fx.git("cherry-pick", fx.base + ".." + head);
  return { rows, base, edit };
}

/** Turn the checkout into a blobless clone that misses the old README.md. */
function blobless(fx: ReturnType<typeof capFixture>, reachable: boolean) {
  const remote = fx.ledger.replace("ledger.jsonl", "remote.git");
  execFileSync("git", ["clone", "-q", "--bare", fx.repo, remote], { env: fx.env });
  for (const key of ["uploadpack.allowFilter", "uploadpack.allowAnySHA1InWant"])
    execFileSync("git", ["-C", remote, "config", key, "true"], { env: fx.env });
  const blob = fx.git("rev-parse", fx.base + ":README.md");
  const loose = "/.git/objects/" + blob.slice(0, 2) + "/" + blob.slice(2);
  renameSync(fx.repo + loose, fx.ledger + ".blob");
  fx.git("config", "core.repositoryformatversion", "1");
  fx.git("config", "extensions.partialClone", "lazy");
  fx.git("config", "remote.lazy.url", "file://" + remote + (reachable ? "" : ".gone"));
  fx.git("config", "remote.lazy.promisor", "true");
  fx.git("config", "remote.lazy.partialclonefilter", "blob:none");
  const objects = fx.repo + "/.git/objects";
  return () => readdirSync(objects, { recursive: true }).map(String).sort();
}

// A preserved patch reads no `git diff`, in Python or here.
for (const reachable of [true, false])
  void test("a clean rebase in a blobless clone fetches nothing: " + String(reachable), (t) => {
    const fx = capFixture(t, { max_rounds: 2 });
    const { rows, base } = editedReadme(fx);
    const objects = blobless(fx, reachable);
    const before = objects();
    fx.parity(rows, 3, "dispatch the selected reviewer", base);
    assert.deepEqual(objects(), before);
  });

void test("a clean rebase ignores a diff configuration that Git cannot read", (t) => {
  const fx = capFixture(t, { max_rounds: 2 });
  const { rows, base } = editedReadme(fx);
  fx.git("config", "diff.orderFile", fx.repo + "/missing-order");
  fx.parity(rows, 3, "dispatch the selected reviewer", base);
});

for (const broken of ["blob", "order"])
  void test("a changed patch without its diff defers before the replay: " + broken, (t) => {
    const fx = capFixture(t, { max_rounds: 2 });
    const { rows, base, edit } = editedReadme(fx);
    edit("later.ts", "later\n");
    const objects = broken === "blob" ? blobless(fx, true) : undefined;
    if (!objects) fx.git("config", "diff.orderFile", fx.repo + "/missing-order");
    const before = objects?.();
    const { actual } = fx.native(rows, base);
    assert.equal(actual.status, "defer", JSON.stringify(actual));
    assert.deepEqual(objects?.(), before);
  });
