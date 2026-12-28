import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { test } from "node:test";

import { ref, findings, setup } from "./full-range-fixture.process.test.ts";
import { cleanRow } from "./node-compositor-fixture.test.ts";

const opts = (o: Record<string, unknown>) => `- Review-options: ${JSON.stringify(o)}\n`;

// R2 F1 (A1, A1b): prior finding + wide clean + clean follow-up from implementer / authorRuns.
for (const mode of ["role", "authorRuns"] as const) {
  void test(`R2 F1 (${mode === "role" ? "A1" : "A1b"}): clean contained follow-up defers pre-lock`, (t) => {
    const { base, first, commit, run } = setup(
      t,
      opts({ max_rounds: 5, block_followups_before_cap: true }),
    );
    const tip = commit("tip");
    const wide = cleanRow(ref, base, tip, "wide");
    const cleanFu = {
      ...first,
      run_id: "fu",
      role: mode === "role" ? "implementer" : "reviewer",
      finding_classes: { "follow-up": 1 },
    };
    const authorRow =
      mode === "authorRuns"
        ? [{ event: "select", ref, repo: "demo", role: "implementer", run_id: "fu" }]
        : [];
    const { actual, py } = run([...authorRow, { ...first, ...findings }, wide, cleanFu]);
    assert.equal(py.exitCode, 3, py.stdout + py.stderr);
    assert.deepEqual(actual, { status: "defer", reason: "clean contained finding" });
  });
}

// R2 F1 (A3): prior finding + wide clean + clean follow-up across non-automatic merge.
void test("R2 F1 (A3): clean contained follow-up across non-automatic merge defers pre-lock", (t) => {
  const { base, first, git, commit, run } = setup(
    t,
    opts({ max_rounds: 5, block_followups_before_cap: true, chain_automatic_merges: false }),
  );
  git("checkout", "-qb", "side", base);
  const side = commit("side.txt");
  git("checkout", "-q", "feat");
  git("merge", "--no-ff", "--no-commit", side);
  writeFileSync(git("rev-parse", "--show-toplevel") + "/side.txt", "edited merge\n");
  git("add", "side.txt");
  git("commit", "-qm", "non-auto merge");
  const tip = git("rev-parse", "HEAD");
  const wide = cleanRow(ref, base, tip, "wide");
  const cleanFu = {
    ...first,
    run_id: "fu",
    role: "reviewer",
    finding_classes: { "follow-up": 1 },
  };
  const { actual, py } = run([{ ...first, ...findings }, wide, cleanFu]);
  assert.equal(py.exitCode, 3, py.stdout + py.stderr);
  assert.deepEqual(actual, { status: "defer", reason: "clean contained finding" });
});

// R2 F1 (A5): prior finding + wide clean + clean round carrying blocking finding_classes (security).
void test("R2 F1 (A5): clean contained security finding defers pre-lock", (t) => {
  const { base, first, commit, run } = setup(t, opts({ max_rounds: 5 }));
  const tip = commit("tip");
  const wide = cleanRow(ref, base, tip, "wide");
  const cleanSec = {
    ...first,
    run_id: "sec",
    role: "implementer",
    finding_classes: { security: 1 },
  };
  const { actual, py } = run([{ ...first, ...findings }, wide, cleanSec]);
  assert.equal(py.exitCode, 3, py.stdout + py.stderr);
  assert.deepEqual(actual, { status: "defer", reason: "clean contained finding" });
});

// R1 F2: isolated clean round with follow-up (no prior non-clean finding) stays native exit 3.
void test("R1 F2: isolated clean follow-up round on exact range holds natively", (t) => {
  const { base, first, parity } = setup(
    t,
    opts({ max_rounds: 5, block_followups_before_cap: true }),
  );
  parity([{ ...first, finding_classes: { "follow-up": 1 } }], 3, base, "review findings: one");
});

// R2 F2: _cap_round in classify() under round_counting: "patch" and hygiene_delta: true, charge_v1: 0.
for (const variant of ["same-patch", "hygiene-delta"] as const) {
  void test(`R2 F2 (${variant}): _cap_round parity on rebase -> text-only defers pre-lock`, (t) => {
    const { base, head, first, git, commit, run } = setup(
      t,
      opts({
        max_rounds: 2,
        round_counting: "patch",
        block_followups_before_cap: true,
        text_only_paths: ["README.md"],
        chain_automatic_merges: false,
      }),
    );
    git("checkout", "-q", "--detach", base);
    const b2 = commit("upstream.txt");
    git("cherry-pick", head);
    const h2 = git("rev-parse", "HEAD");
    commit("README.md");
    const extra =
      variant === "same-patch" ? { patch_id: "same-p1" } : { hygiene_delta: true, charge_v1: 0 };
    const r1 = { ...first, run_id: "r1", ...(variant === "same-patch" ? extra : {}) };
    const r2 = {
      ...first,
      run_id: "r2",
      result: "findings",
      finding_classes: { "follow-up": 1 },
      ...extra,
    };
    const r3 = { ...cleanRow(ref, b2, h2, "r3"), ...extra };
    const { actual, py } = run([r1, r2, r3], b2);
    assert.equal(py.exitCode, 3, py.stdout + py.stderr);
    assert.ok(!py.stdout.includes("--resolves r2"), py.stdout);
    assert.deepEqual(actual, { status: "defer", reason: "indirect review recovery" });
  });
}

// R2 F3 (P10, P10b): chain_automatic_merges: false, inherited finding across merge M or M -> fix.
for (const withFix of [false, true]) {
  void test(`R2 F3 (${withFix ? "P10b" : "P10"}): inherited finding across merge defers pre-lock`, (t) => {
    const { base, first, git, commit, run } = setup(
      t,
      opts({ max_rounds: 5, chain_automatic_merges: false }),
    );
    git("checkout", "-q", "--detach", base);
    const b2 = commit("upstream.txt");
    git("checkout", "-q", "feat");
    git("merge", "--no-ff", "--no-commit", b2);
    writeFileSync(git("rev-parse", "--show-toplevel") + "/upstream.txt", "merged edit\n");
    git("add", "upstream.txt");
    git("commit", "-qm", "merge b2");
    if (withFix) commit("fix.txt");
    const tip = git("rev-parse", "HEAD");
    const wide = cleanRow(ref, b2, tip, "wide");
    const { actual, py } = run([wide, { ...first, ...findings }], b2);
    assert.equal(py.exitCode, 3, py.stdout + py.stderr);
    assert.ok(py.stdout.includes("--merge-from"), py.stdout);
    assert.ok(py.stdout.includes("--resolves one"), py.stdout);
    assert.deepEqual(actual, { status: "defer", reason: "inherited merge recovery" });
  });
}

// Front matter parity: CRLF, CR, Unicode keys, and deleted text-only file.
for (const eol of ["\r\n", "\r"] as const) {
  void test(`front matter ${eol === "\r\n" ? "CRLF" : "CR"} + Unicode key matches Python`, (t) => {
    const { repo, git, base, parity } = setup(t, opts({ text_only_paths: ["README.md"] }));
    const write = (val: string) => {
      writeFileSync(repo + "/README.md", `---${eol}título: ${val}${eol}---${eol}body${eol}`);
      git("commit", "-qam", "fm");
      return git("rev-parse", "HEAD");
    };
    const row = cleanRow(ref, base, write("uno"), "one");
    write("dos");
    parity([row], 3, base, "front matter: título");
  });
}

void test("deleted file in text_only_paths is outside allowance and matches Python", (t) => {
  const { repo, git, base, first, parity } = setup(t, opts({ text_only_paths: ["README.md"] }));
  git("rm", "-q", "README.md");
  git("commit", "-qm", "delete readme");
  assert.ok(repo.length > 0);
  parity([first], 3, base, "'README.md' outside the text-only allowance");
});

void test("a clean final land counts as a review of its range", (t) => {
  const { base, first, commit, run, parity } = setup(t, opts({ max_rounds: 5 }));
  const tip = commit("tip");
  const final = { ...cleanRow(ref, base, tip, "final"), cap_decision: "land" };
  parity([first, final], 0);
  const close = { ...final, ...findings, cap_decision: "close-and-redesign" };
  const { actual } = run([first, close]);
  assert.deepEqual(actual, { status: "defer", reason: "cap decision" });
});

// R1 F1: annotated tag SHA as historical base or head must defer pre-lock (never false-pass).
for (const endpoint of ["base", "head"] as const) {
  void test(`R1 F1: annotated tag SHA as ${endpoint} defers pre-lock`, (t) => {
    const { base, head, git, run } = setup(t, opts({ text_only_paths: [] }));
    const targetObj = endpoint === "base" ? base : head;
    git("tag", "-a", "v-tag", "-m", "annotated", targetObj);
    const tagSha = git("rev-parse", "v-tag");
    assert.equal(git("cat-file", "-t", tagSha), "tag");
    git("commit", "--allow-empty", "-qm", "same-tree");
    const row = cleanRow(
      ref,
      endpoint === "base" ? tagSha : base,
      endpoint === "head" ? tagSha : head,
      "one",
    );
    const { actual, py, saved, expected } = run([row]);
    assert.equal(py.exitCode, 3, py.stdout + py.stderr);
    assert.equal(expected, null);
    assert.equal(saved, null);
    assert.deepEqual(actual, { status: "defer", reason: "non-commit review object" });
  });
}

void test("R1 F1 control: genuine commit SHAs on same-tree empty commit stay native", (t) => {
  const { base, first, git, parity } = setup(t, opts({ text_only_paths: [] }));
  git("commit", "--allow-empty", "-qm", "same-tree");
  parity([first], 0, base, "equivalent patch");
});

// R1 F2: Unicode code-point sort order for front-matter keys and binary paths.
void test("R1 F2: front matter keys sort by Unicode code point (Ａ before 𐐀)", (t) => {
  const { repo, git, base, parity } = setup(t, opts({ text_only_paths: ["README.md"] }));
  const write = (val: string) => {
    writeFileSync(repo + "/README.md", `---\n𐐀: ${val}\nＡ: ${val}\n---\nbody\n`);
    git("commit", "-qam", "fm-unicode");
    return git("rev-parse", "HEAD");
  };
  const row = cleanRow(ref, base, write("1"), "one");
  write("2");
  parity([row], 3, base, "front matter: Ａ, 𐐀");
});

void test("R1 F2: binary paths sort by Unicode code point (Ａ before 𐐀)", (t) => {
  const { repo, git, base, first, parity } = setup(
    t,
    opts({ text_only_paths: ["𐐀.bin", "Ａ.bin"] }),
  );
  writeFileSync(repo + "/𐐀.bin", Buffer.from([0, 1, 2]));
  writeFileSync(repo + "/Ａ.bin", Buffer.from([0, 3, 4]));
  git("add", "𐐀.bin", "Ａ.bin");
  git("commit", "-qm", "add bins");
  parity([first], 3, base, "'Ａ.bin', '𐐀.bin'");
});

// R2 F1: invalid UTF-8 in Git outputs must defer pre-lock (never false-pass).
void test("R2 F1: invalid UTF-8 path under text_only_paths defers pre-lock", (t) => {
  const { repo, git, first, run } = setup(t, opts({ text_only_paths: ["docs/"] }));
  mkdirSync(repo + "/docs", { recursive: true });
  writeFileSync(
    Buffer.concat([Buffer.from(repo + "/docs/"), Buffer.from([0xff]), Buffer.from(".md")]),
    "note\n",
  );
  git("add", "-A");
  git("commit", "-qm", "invalid utf8 path");
  const { actual, py, saved, expected } = run([first]);
  assert.equal(py.exitCode, 3, py.stdout + py.stderr);
  assert.equal(expected, null);
  assert.equal(saved, null);
  assert.deepEqual(actual, { status: "defer", reason: "non-utf8 git output" });
});

void test("R2 F1 control + core.quotePath=true: valid non-ASCII UTF-8 path stays native", (t) => {
  const { repo, git, base, first, parity } = setup(t, opts({ text_only_paths: ["docs/"] }));
  git("config", "core.quotePath", "true");
  mkdirSync(repo + "/docs", { recursive: true });
  writeFileSync(repo + "/docs/é.md", "hola\n");
  git("add", "-A");
  git("commit", "-qm", "valid utf8 path");
  parity([first], 0, base, "text-only delta");
});

void test("R2 F1 renames: rename inside docs/ holds identically to Python", (t) => {
  const { repo, git, base, parity } = setup(t, opts({ text_only_paths: ["docs/"] }));
  git("config", "diff.renames", "true");
  mkdirSync(repo + "/docs", { recursive: true });
  writeFileSync(repo + "/docs/a.md", "same content for rename detection\n");
  git("add", "-A");
  git("commit", "-qm", "add docs/a.md");
  const h1 = git("rev-parse", "HEAD");
  git("mv", "docs/a.md", "docs/b.md");
  git("commit", "-qm", "rename inside docs");
  parity([cleanRow(ref, base, h1, "one")], 3, base, "'docs/a.md' outside the text-only allowance");
});

void test("R2 F1 renames: rename from outside docs/ into docs/ holds identically to Python", (t) => {
  const { repo, git, base, first, parity } = setup(t, opts({ text_only_paths: ["docs/"] }));
  git("config", "diff.renames", "true");
  mkdirSync(repo + "/docs", { recursive: true });
  git("mv", "feat.txt", "docs/feat.txt");
  git("commit", "-qm", "rename into docs");
  parity([first], 3, base, "'feat.txt' outside the text-only allowance");
});

void test("R2 F1 class audit: invalid UTF-8 in git show --remerge-diff defers pre-lock", (t) => {
  const { repo, base, first, git, commit, run } = setup(
    t,
    opts({ max_rounds: 5, chain_automatic_merges: false }),
  );
  git("checkout", "-q", "--detach", base);
  const b2 = commit("up.txt");
  git("checkout", "-q", "feat");
  git("merge", "--no-ff", "--no-commit", b2);
  writeFileSync(repo + "/up.txt", Buffer.from([0x61, 0xff, 0x0a]));
  git("add", "up.txt");
  git("commit", "-qm", "merge with invalid utf8 content");
  const m = git("rev-parse", "HEAD");
  const { actual, py, saved, expected } = run([first, cleanRow(ref, b2, m, "two")], b2);
  assert.equal(py.exitCode, 3, py.stdout + py.stderr);
  assert.equal(expected, null);
  assert.equal(saved, null);
  assert.deepEqual(actual, { status: "defer", reason: "non-utf8 git output" });
});

for (const scenario of ["B2", "B3", "B4", "binary", "-merge"]) {
  void test(scenario + " changed same-file range defers without replay", (t) => {
    const { repo, git, run } = setup(t, opts({ chain_automatic_merges: false }));
    const commit = (body: string) => {
      writeFileSync(repo + "/shared.txt", body);
      git("add", "shared.txt");
      git("commit", "-qm", "edit");
      return git("rev-parse", "HEAD");
    };
    const text = "one\n2\n3\n4\nfive\n6\n7\n8\n9\nten\n";
    const attributed = scenario === "binary" || scenario === "-merge";
    if (attributed) {
      writeFileSync(repo + "/.gitattributes", "shared.txt " + scenario + "\n");
      git("add", ".gitattributes");
    }
    const base = commit(text);
    const head = commit(text.replace("ten", "feature"));
    git("checkout", "-q", "--detach", base);
    const tip = commit(text.replace(attributed || scenario === "B4" ? "one" : "ten", "upstream"));
    const merged = text.replace("one", "upstream").replace("ten", "feature");
    commit(attributed ? merged : merged.replace("five", "extra"));
    if (scenario === "B3") {
      const merge = git("commit-tree", "HEAD^{tree}", "-p", head, "-p", tip, "-m", "resolved");
      git("reset", "--soft", merge);
    }
    const { actual, py } = run([cleanRow(ref, base, head, "old")], tip);
    assert.equal(py.exitCode, 3, py.stdout);
    assert.equal(actual.status, "defer");
  });
}

for (const scenario of ["PR rebase", "PR merge", "worktree", "NUL"]) {
  void test(scenario + " binary overlap defers before lock and replay", (t) => {
    const { repo, git, native } = setup(t, opts({ chain_automatic_merges: false }));
    const attributes = () =>
      writeFileSync(
        repo + "/.gitattributes",
        scenario === "PR merge" ? "shared.txt -merge\n" : "shared.txt binary\n",
      );
    const commit = (first: string, last: string) => {
      const middle = scenario === "NUL" ? "a\0b" : "text";
      writeFileSync(
        repo + "/shared.txt",
        [first, middle, "3", "4", "5", "6", "7", last, ""].join("\n"),
      );
      git("add", ".");
      git("commit", "-qm", "edit");
      return git("rev-parse", "HEAD");
    };
    const base = commit("one", "last");
    if (scenario.startsWith("PR")) attributes();
    const head = commit("one", "feature");
    git("checkout", "-q", "--detach", base);
    const tip = commit("upstream", "last");
    if (scenario.startsWith("PR")) attributes();
    commit("upstream", "feature");
    if (scenario === "PR merge") {
      const merge = git("commit-tree", "HEAD^{tree}", "-p", head, "-p", tip, "-m", "resolved");
      git("reset", "--soft", merge);
    }
    if (scenario === "worktree") attributes();
    const { actual } = native([cleanRow(ref, base, head, "old")], tip);
    assert.equal(actual.status, "defer");
    if (scenario !== "NUL") assert.equal(actual.reason, "non-default merge attribute");
  });
}
