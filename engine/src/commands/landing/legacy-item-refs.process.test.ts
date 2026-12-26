import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { spawnExec, type Exec, type ExecOutcome } from "../../core/entry.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { landCheckCmd } from "./entry-p9b.ts";
import { fingerprint } from "./entry.ts";

const target = "github.com/org/demo#7";
const label = "org-Demo#7";
const owner = { repo: "demo", ref: label };
const map = { [target]: owner };
const unverified = { version: 1, kind: "unverified", item_id: "7" };
const local = { version: 1, kind: "local", external: "unverified" };
type Row = Record<string, unknown>;
function fixture(t: TestContext, extra = "") {
  const dir = fs.mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "legacy-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { HOME: dir, PATH: process.env.PATH };
  const path = join(dir, "ledger.jsonl");
  const cwd = join(dir, "checkout");
  fs.mkdirSync(cwd);
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.org", ...args], {
      cwd,
      env,
      encoding: "utf8",
    }).trim();
  git("init", "-q", "-b", "main");
  fs.writeFileSync(
    join(cwd, "AGENTS.md"),
    "## Orchestration\n- Repo-name: demo\n- Land: squash merge\n" + extra,
  );
  git("add", ".");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  git("remote", "add", "origin", "https://github.com/org/demo.git");
  git("update-ref", "refs/remotes/origin/main", base);
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  git("checkout", "-qb", "feat");
  fs.writeFileSync(join(cwd, "change"), "change");
  git("add", ".");
  git("commit", "-qm", "change");
  const head = git("rev-parse", "HEAD");
  const assets = join(dir, "assets.yaml");
  fs.writeFileSync(assets, "preferences: {}\n");
  const row = {
    event: "review-round",
    repo: "demo",
    ref: label,
    base,
    head,
    result: "clean",
    dirty: false,
    run_id: "rev",
    evidence: ["diff-ok"],
    ts: "2026-12-25T10:00:00Z",
  };
  const adapter = join(dir, "adapter");
  const receipt = join(dir, "receipt.json");
  const range = {
    repo: "github.com/org/demo",
    target,
    base,
    head,
    base_ref: "main",
    draft: false,
    merge_queue: false,
  };
  fs.writeFileSync(adapter, `#!/bin/sh\ncat >/dev/null\necho '${JSON.stringify(range)}'\n`, {
    mode: 0o755,
  });
  const catalog = join(dir, "catalog.yaml");
  fs.writeFileSync(
    catalog,
    `models:
  - id: alpha-one
    family: alpha
    provider: prov-a
    scores: { high: 60 }
  - id: beta-one
    family: beta
    provider: prov-b
    scores: { high: 62 }
`,
  );
  const args = [
    "--catalog",
    catalog,
    "--ref",
    target,
    "--target",
    target,
    "--repo-dir",
    cwd,
    "--assets",
    assets,
    "--ledger",
    path,
    "--adapter",
    adapter,
    "--write-receipt",
    receipt,
  ];
  const cache = new Map<string, ExecOutcome>();
  const exec: Exec = (req) => {
    if (req.file !== "git") return spawnExec(req);
    const key = JSON.stringify([req.args, req.input]);
    const result = cache.get(key) ?? spawnExec(req);
    cache.set(key, result);
    return result;
  };
  function run(rows: Row[], refs: unknown = map, scope = "base", risk = "low") {
    const config =
      "preferences:\n  ledger:\n    repo_aliases:\n      old: demo\n  review:\n    cross_family_high_risk: " +
      (risk === "high" ? "strict" : "false") +
      "\n    legacy_item_refs: " +
      JSON.stringify(refs) +
      "\n";
    fs.writeFileSync(
      assets,
      scope === "overlay"
        ? "harnesses:\n  other:\n" +
            config
              .trimEnd()
              .split("\n")
              .map((s) => "    " + s + "\n")
              .join("")
        : config,
    );
    const before = Buffer.from(rows.map((r) => JSON.stringify(r) + "\n").join(""));
    fs.writeFileSync(path, before);
    const result = landCheckCmd([...args, "--risk", risk], { cwd, env, exec });
    assert.equal(result.status, "handled", JSON.stringify(result));
    if (result.exitCode === 0) assert.deepEqual(fs.readFileSync(path), before);
    return result;
  }
  function held(rows: Row[], refs: unknown = map, scope = "base", risk = "low") {
    const result = run(rows, refs, scope, risk);
    assert.equal(result.exitCode, 3, result.stdout);
    return result.stdout;
  }
  return { row, run, held, path, receipt };
}

void test("owner association admits pre-identity and unverified rounds without changing the ledger", (t) => {
  const { row, run, receipt } = fixture(t);
  for (const ref_identity of [undefined, unverified, { ...unverified, item_id: "" }, local]) {
    const res = run([{ ...row, ref_identity }]);
    assert.equal(res.exitCode, 0, res.stdout);
    assert.ok(fs.existsSync(receipt));
  }
  assert.equal(run([{ ...row, repo: "old" }], { [target]: { ...owner, repo: "old" } }).exitCode, 0);
});
void test("H1: only eligible legacy reviews offer both recovery routes", (t) => {
  const { row, held } = fixture(t);
  const selection = { event: "select", role: "implementer", ...owner, run_id: "author" };
  const out = held([selection, { ...row, ref_identity: unverified }], {});
  assert.ok(!held([{ ...selection, run_id: "rev" }, row], {}).includes("legacy review:"));
  assert.ok(out.includes(`legacy review: rev repo=demo ref=${label} head=${row.head}\n`), out);
  assert.ok(
    out.includes(
      `action: hold landing; ask the owner to add {"${target}": {"repo": "demo", "ref": "${label}"}} to preferences.review.legacy_item_refs in base assets.yaml and rerun land-check, or record a fresh independent review with `,
    ),
    out,
  );
  assert.match(out, pythonRegex("with .*review-round"));
  assert.doesNotMatch(out, pythonRegex("correct-identity"));
  const cleanFixture = fixture(t);
  cleanFixture.held([cleanFixture.row], {});
  assert.equal(cleanFixture.run([cleanFixture.row]).exitCode, 0);
  assert.ok(
    held(
      [
        row,
        { ...row, ref: target, run_id: "self" },
        { event: "complete", repo: "demo", role: "implementer", run_id: "self", ref: target },
      ],
      {},
    ).includes("legacy review: rev"),
  );
  for (const change of [
    { dirty: true },
    { base: row.head },
    { head: row.base },
    { repo: "other" },
    { ref: "#8" },
    { ref_identity: null },
    { run_id: "x\ny" },
    { evidence: [] },
    { result: "findings" },
  ])
    assert.doesNotMatch(
      held([{ ...row, ...change }], {}),
      pythonRegex("legacy_item_refs|legacy review:"),
    );
  assert.doesNotMatch(held([], {}), pythonRegex("legacy_item_refs"));
});
void test("H2: only base assets can grant an association", (t) => {
  const { held, row } = fixture(t, "- legacy_item_refs: " + JSON.stringify(map) + "\n");
  assert.match(
    fixture(t).held([row], map, "overlay"),
    pythonRegex("put preferences.review.legacy_item_refs in base assets.yaml"),
  );
  held([row], {});
});
void test("H3 H5 H12: validate all targets, scope and unique labels", (t) => {
  const { held, row } = fixture(t);
  const other = "github.com/org/demo#8";
  for (const refs of [
    false,
    { bad: owner },
    { ...map, [other]: owner },
    { ...map, [other]: { ...owner, ref: "org.demo#7" } },
    { ...map, ["github.com/ORG/demo.git#7"]: { ...owner, ref: "x" } },
    { [target]: { ...owner, x: 1 } },
    { [target]: { ...owner, repo: "a/b" } },
    ...[
      "#8",
      "PR-8",
      target,
      "https://github.com/org/other/pull/7",
      "",
      "current-task",
      "x\ny",
    ].map((ref) => ({ [target]: { ...owner, ref } })),
  ])
    assert.match(held([row], refs), pythonRegex("repair preferences.review.legacy_item_refs"));
});
void test("H4: repository and label must match exactly after alias resolution", (t) => {
  const { held, row } = fixture(t);
  assert.match(
    held([row], { [target]: { ...owner, repo: "other" } }),
    pythonRegex("use the ledger repository"),
  );
  held([{ ...row, repo: "other" }]);
  held([{ ...row, ref: "org-demo#7" }]);
});
void test("H6 H7: no verified, malformed or contradictory identity", (t) => {
  const { held, row } = fixture(t);
  for (const ref_identity of [
    null,
    [],
    {},
    { ...unverified, kind: "forge" },
    { version: 1, kind: "local" },
    { ...unverified, item_id: "8" },
    { ...unverified, claim: "org/other" },
    { ...unverified, item_id: 7 },
    { ...unverified, version: 2 },
    { ...local, item_id: "8" },
  ])
    held([{ ...row, ref_identity }]);
});
void test("H8 H11: exact clean range, row shape, evidence and raw provenance required", (t) => {
  const { held, row } = fixture(t);
  for (const change of [
    { dirty: true },
    { head: row.base },
    { base: row.head },
    { base: null },
    { evidence: [] },
    { evidence: undefined },
    { report: "bad report" },
    { _adjudications: [] },
    { resolves: null },
    { delta_from: row.base },
    { candidate_sha256: row.head },
  ])
    held([{ ...row, ...change }]);
});
void test("H9: author runs on either label and high-risk family policy still apply", (t) => {
  const { held, row } = fixture(t);
  for (const ref of [target, label])
    for (const event of ["select", "implementation", "complete"])
      held([row, { event, repo: "demo", role: "orchestrator", ref, run_id: "rev" }]);
  held([row], map, "base", "high");
});
void test("H10: legacy blockers survive a clean canonical review, gate records association", (t) => {
  const { held, row, path } = fixture(t);
  for (const extra of [
    { result: "findings", findings: { correctness: 1 } },
    { unexecuted: ["integration"] },
    { event: "review-cap", decision: "close-and-redesign" },
  ]) {
    held([
      { ...row, ...extra },
      { ...row, ref: target, run_id: "second" },
    ]);
    assert.ok(fs.readFileSync(path + ".gates.json", "utf8").includes(fingerprint(owner)));
  }
});

void test("H9: exact implementation receipts on both labels enable only independent high-risk reviews", (t) => {
  const { row, run, held } = fixture(t);
  const author = {
    event: "implementation",
    repo: "demo",
    base: row.base,
    head: row.head,
    role: "implementer",
    model: "alpha-one",
    family: "alpha",
    provider: "prov-a",
    effort: "high",
  };
  const review = {
    ...row,
    role: "reviewer",
    model: "beta-one",
    family: "beta",
    provider: "prov-b",
    effort: "high",
    implementer: "alpha-one",
    author_family: "alpha",
    relation: "cross-family",
  };
  for (const ref of [target, label]) {
    const res = run([{ ...author, ref }, review], map, "base", "high");
    assert.equal(res.exitCode, 0, res.stdout);
    assert.ok(res.stdout.includes("cross-family"), res.stdout);
  }
  held(
    [
      { ...author, ref: label },
      {
        ...review,
        model: "alpha-one",
        family: "alpha",
        provider: "prov-a",
        relation: "same-family",
      },
    ],
    map,
    "base",
    "high",
  );
});

void test("H10: replaying the same legacy run cannot hide findings", (t) => {
  const { held, row } = fixture(t);
  held([{ ...row, result: "findings", finding_classes: { correctness: 1 } }, row]);
});

void test("E2: a legacy blocker appended after reading the snapshot invalidates approval", (t) => {
  const { row, held, path } = fixture(t);
  const open = fs.openSync;
  let appended = false;
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  t.mock.method(fs, "openSync", (...args: Parameters<typeof open>) => {
    if (!appended && args[0] === path + ".reviews.lock.sqlite") {
      appended = true;
      const cap = { ...owner, event: "review-cap", decision: "close-and-redesign" };
      fs.appendFileSync(path, JSON.stringify(cap) + "\n");
    }
    return open(...args);
  });
  syncBuiltinESMExports();
  const out = held([row]);
  assert.ok(appended);
  assert.ok(out.includes("legacy review cap"), out);
});
