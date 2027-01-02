// Differential tests (native TS vs Python `orch.py review-round`) for R4a B1-B4 + LRC bridge (#618).
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { makeBox, makeRepo, NOW, pinUuid, runPython } from "./cra5a-fixtures.process.test.ts";
import { allowRow } from "./mixed-github-hyphen.ts";
import { runReviewRoundCommand } from "./review-round-cli.ts";
import { asPyRow } from "./round-scope.ts";

type Mode = "round" | "cap" | "self" | "land";
type Obj = Record<string, unknown>;
type CaseOpts = {
  remote: string;
  maxRounds?: number;
  seed: readonly object[];
  reqRef: string;
  runId?: string;
  modes: readonly Mode[];
};

const GH = "https://github.com/acme/widget.git";
const FG = "https://forge.example/acme/widget.git";
const ghId = (p: string, i: string, route?: string): Obj => ({
  version: 1,
  kind: "pr",
  authority: "github.com",
  repo_path: p,
  item_id: i,
  proof: { fetch: `github.com/${p}`, ...(route === undefined ? {} : { route }) },
});
const unvId = (claim: string, item: string): Obj => ({
  version: 1,
  kind: "unverified",
  item_kind: "unknown",
  item_id: item,
  claim,
});
const localPrId = (ns: string, lid: string): Obj => ({
  version: 1,
  kind: "local",
  namespace: ns,
  local_id: lid,
  external: "unverified",
});
const row = (event: string, ref: string, extra: Obj = {}) => ({
  event,
  repo: "widget",
  ref,
  ts: "2026-12-26T09:00:00Z",
  ...extra,
});
const implRow = (ref: string, extra: Obj = {}) =>
  row("implementation", ref, { base: "<BASE>", head: "<HEAD>", ...extra });
const roundRow = (ref: string, extra: Obj = {}) =>
  row("review-round", ref, {
    run_id: "r1",
    result: "findings",
    base: "<BASE>",
    head: "<HEAD>",
    dirty: false,
    ...extra,
  });

const TS_LINEAGE_NOTICES = new Set([
  "lineage: v1 r1 without cross-PR lineage (AO_NO_DAEMON=1 turns lineage off)",
  "certified blobs not recorded (the round's reviews could not be read); the round stands and its blobs stay uncertified; check or rebuild the state store, and a later clean round certifies them",
]);
const stripLineage = (s: string) => {
  const lines = s.split("\n").filter((l) => l !== "" && !TS_LINEAGE_NOTICES.has(l));
  return lines.length === 0 ? "" : lines.join("\n") + "\n";
};
const stripKeys = (jsonl: string) =>
  jsonl
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => {
      const { idempotency_key: _k, ...rest } = JSON.parse(l) as Obj;
      return JSON.stringify(rest);
    })
    .join("\n");
const modeArgs = (mode: Mode, base: string, head: string, runId: string) => {
  if (mode === "cap") return ["--cap"];
  if (mode === "self") return ["--self", "--run-id", "s2"];
  const full = [
    "--run-id",
    runId,
    "--result",
    "clean",
    "--base",
    base,
    "--head",
    head,
    "--evidence",
    "ev",
  ];
  return mode === "land" ? [...full, "--land", "--risk", "low"] : full;
};

function runDiff(t: TestContext, opts: CaseOpts) {
  pinUuid(t);
  const { cwd, base, head } = makeRepo({ remote: opts.remote });
  const assetsText = `preferences:\n  review:\n    max_rounds: ${opts.maxRounds ?? 3}\n    on_cap: ask\n`;
  const seedText =
    opts.seed
      .map((r) =>
        JSON.stringify(r)
          .replaceAll('"<BASE>"', JSON.stringify(base))
          .replaceAll('"<HEAD>"', JSON.stringify(head)),
      )
      .join("\n") + "\n";
  const { env, assets, tsLedger } = makeBox(assetsText, seedText);
  const out = new Map<
    Mode,
    {
      py: ReturnType<typeof runPython>;
      pyLedger: string;
      ts: ReturnType<typeof runReviewRoundCommand>;
      tsLedger: string;
      before: string;
    }
  >();
  for (const mode of opts.modes) {
    writeFileSync(tsLedger, seedText);
    const argv = [
      "--ref",
      opts.reqRef,
      ...modeArgs(mode, base, head, opts.runId ?? "r2"),
      "--repo-dir",
      cwd,
      "--assets",
      assets,
      "--ledger",
      tsLedger,
      "--now",
      NOW,
    ];
    const py = runPython(cwd, argv, env);
    const pyLedger = readFileSync(tsLedger, "utf8");
    writeFileSync(tsLedger, seedText);
    const ts = runReviewRoundCommand(argv, { cwd, env: { ...env, AO_ALLOW_PYTHON: "0" } });
    out.set(mode, { py, pyLedger, ts, tsLedger: readFileSync(tsLedger, "utf8"), before: seedText });
  }
  return out;
}

function expectParity(
  t: TestContext,
  opts: CaseOpts,
  check?: (mode: Mode, pyOut: string, pyRc: number, pyErr: string) => void,
) {
  for (const [mode, r] of runDiff(t, opts)) {
    assert.equal(r.ts.status, "handled", `[${mode}] expected handled, got ${JSON.stringify(r.ts)}`);
    assert.equal(r.ts.exitCode, r.py.rc, `[${mode}] exitCode: ${r.ts.stdout} vs ${r.py.stdout}`);
    assert.equal(r.ts.stdout, r.py.stdout, `[${mode}] stdout mismatch`);
    assert.equal(stripLineage(r.ts.stderr), r.py.stderr, `[${mode}] stderr mismatch`);
    assert.equal(stripKeys(r.tsLedger), stripKeys(r.pyLedger), `[${mode}] ledger mismatch`);
    check?.(mode, r.py.stdout, r.py.rc, r.py.stderr);
  }
}

function expectDefer(t: TestContext, opts: CaseOpts, reason?: string) {
  for (const [mode, r] of runDiff(t, opts)) {
    assert.equal(r.ts.status, "defer", `[${mode}] expected defer, got ${JSON.stringify(r.ts)}`);
    if (reason !== undefined) assert.equal(r.ts.reason, reason, `[${mode}] defer reason`);
    assert.equal(r.tsLedger, r.before, `[${mode}] zero-write control failed on defer`);
  }
}

const expectHold = (_m: Mode, out: string, rc: number) => {
  assert.equal(rc, 3, out);
  assert.ok(out.includes("hold review; inspect identity with orch.py correct-identity"), out);
};
const gh = (
  seed: readonly object[],
  reqRef: string,
  modes: readonly Mode[],
  extra: Partial<CaseOpts> = {},
): CaseOpts => ({ remote: GH, seed, reqRef, modes, ...extra });

void test("B1: non-review unverified rows with slash claim match Python", (t) => {
  const slashUnv = unvId("acme/widget", "42");
  const seed = [
    row("select-receipt", "acme-widget#42", {
      ref_identity: slashUnv,
      role: "reviewer",
      run_id: "sr1",
    }),
    row("escalate", "acme-widget#42", { ref_identity: slashUnv, reason: "cap" }),
  ];
  expectParity(t, gh(seed, "github.com/acme/widget#42", ["round", "self"]), (m, out, rc) => {
    assert.equal(rc, 0, out);
    if (m === "round") assert.ok(out.includes("round: 1/3"), out);
  });
});

void test("B2: bare numeric NNN (m=0, m=1 below/at limit, m=2) matches Python", (t) => {
  const numUnv = unvId("", "42");
  const reqRef = "github.com/acme/widget#42";
  // m=0 non-review bare numeric
  const nonRev = [
    row("select-floor", "42", { ref_identity: numUnv }),
    implRow("42", { ref_identity: numUnv }),
  ];
  expectParity(t, gh(nonRev, reqRef, ["round", "self"]), (m, out, rc) => {
    assert.equal(rc, 0, out);
    if (m === "round") assert.ok(out.includes("round: 1/3"), out);
  });
  // m=1 review-round bare numeric (below limit rc=0, at limit rc=3 hold with 0 writes)
  const revSeed = [roundRow("42", { ref_identity: numUnv })];
  expectParity(t, gh(revSeed, reqRef, ["round", "self"]), (m, out, rc) => {
    assert.equal(rc, 0, out);
    if (m === "round") assert.ok(out.includes("round: 1/3"), out);
  });
  expectParity(t, gh(revSeed, reqRef, ["round", "cap"], { maxRounds: 1 }), expectHold);
  // m=2 bare numeric request against proven GitHub PR
  const provenSeed = [
    roundRow("github.com/acme/widget#42", { ref_identity: ghId("acme/widget", "42") }),
  ];
  expectParity(t, gh(provenSeed, "42", ["round"]), (_m, out, rc) => {
    assert.equal(rc, 0, out);
    assert.ok(out.includes("round: 1/3"), out);
  });
  expectParity(t, gh(provenSeed, "42", ["round"], { maxRounds: 1 }), expectHold);
});

void test("B3: pr-N non-review select-floor matches Python; review-round and A1 stay deferred", (t) => {
  const id = localPrId("widget", "pr-42");
  const seed = [row("select-floor", "pr-42", { ref_identity: id })];
  expectParity(t, gh(seed, "github.com/acme/widget#42", ["round", "self"]), (m, out, rc) => {
    assert.equal(rc, 0, out);
    if (m === "round") assert.ok(out.includes("round: 1/3"), out);
  });
  // Strictly scoped to canonical `pr-N` with matching `local_id` and `m===0`:
  // pr-N review-round (m=1), `pr_42`, and mismatched `local_id` must all defer with 0 writes.
  expectDefer(
    t,
    gh([roundRow("pr-42", { ref_identity: id })], "github.com/acme/widget#42", ["round"]),
  );
  expectDefer(
    t,
    gh(
      [row("select-floor", "pr_42", { ref_identity: localPrId("widget", "pr_42") })],
      "github.com/acme/widget#42",
      ["round"],
    ),
  );
  expectDefer(
    t,
    gh(
      [row("select-floor", "pr_42", { ref_identity: localPrId("widget", "pr-42") })],
      "github.com/acme/widget#42",
      ["round"],
    ),
  );
  // Group A1: localPr request `pr-42` + exact_subject legacy review-round stays deferred.
  expectDefer(t, gh([roundRow("pr-42")], "pr-42", ["round"]));
});

void test("B4: malformed cleaned-URL implementation matches Python; non-URL and authority+path cohort contradiction defer", (t) => {
  const reqRef = "github.com/acme/widget#42";
  const flatUnv = unvId("", "");
  for (const seed of [
    [implRow("https:-github.com-acme-widget-pull-42")],
    [implRow("https:-github.com-acme-widget-pull-42", { ref_identity: flatUnv })],
  ]) {
    expectParity(t, gh(seed, reqRef, ["round", "self"]), (m, out, rc) => {
      assert.equal(rc, 0, out);
      if (m === "round") assert.ok(out.includes("round: 1/3"), out);
    });
  }
  // Non-URL flattened spelling must defer with 0 writes.
  expectDefer(t, gh([implRow("topic-pull-42")], reqRef, ["round"]));
  // Mandatory negative control: malformed URL row with non-null authority && path must defer with 0 writes.
  const badAuthPath = row("implementation", "https://github.com/acme/widget/issues/42", {
    base: "<BASE>",
    head: "<HEAD>",
    ref_identity: ghId("acme/widget", "42", "pull"),
  });
  expectDefer(t, gh([badAuthPath], reqRef, ["round"]));
});

void test("LRC bridge: exact-subject proven GH PR review-round matches Python (rc=0, rc=3 hold, other-project control)", (t) => {
  const id = ghId("acme/widget", "42");
  const reqRef = "github.com-acme-widget#42";
  const exactRev = roundRow(reqRef, { ref_identity: id });
  // Below limit: exact-subject row admitted through allowRow (counts as round 1, new round is 2/3).
  expectParity(t, gh([exactRev], reqRef, ["round", "self", "cap", "land"]), (m, out, rc) => {
    assert.equal(rc, m === "cap" || m === "land" ? 3 : 0, out);
    if (m === "round") assert.ok(out.includes("round: 2/3"), out);
    if (m === "cap") assert.ok(out.includes("review cap has not been reached (1/3)"), out);
    if (m === "land") assert.ok(out.includes("held:adapter-required"), out);
  });
  // LRC-1: normalized-only match (`acme/widget#42` vs clean `acme-widget#42`) must NOT be counted
  // for `rounds`/`finding_total`/`attempt`/`self-review`/`moved` (matches orch_identity_admission.py:114-127).
  const cleanNorm = roundRow("acme-widget#42", { result: "clean", ref_identity: id });
  const pyCleanNorm = asPyRow(cleanNorm);
  for (const rd of ["rounds", "finding_total", "attempt", "self-review", "moved"]) {
    assert.equal(allowRow("unresolved", new Set(), pyCleanNorm, rd, "acme/widget#42"), false, rd);
    assert.equal(allowRow("unresolved", new Set(), pyCleanNorm, rd, "acme-widget#42"), true, rd);
  }
  for (const rd of ["review-round", "cap"])
    assert.equal(allowRow("unresolved", new Set(), pyCleanNorm, rd, "acme/widget#42"), true, rd);
  expectParity(
    t,
    {
      remote: "https://github.com/other/repo.git",
      seed: [cleanNorm],
      reqRef: "acme/widget#42",
      modes: ["round", "self"],
    },
    (_m, out, rc) => {
      assert.equal(rc, 0, out);
    },
  );
  // At limit (possible_spend >= spend_limit) with non-exact unresolved row -> hold rc=3, 0 writes.
  const withNonExact = [
    exactRev,
    row("dispatch-check", "github.com/acme/widget#42", { ref_identity: id }),
  ];
  expectParity(t, gh(withNonExact, reqRef, ["round", "cap"], { maxRounds: 1 }), expectHold);
  // At limit with ONLY exact-subject row -> cap decision matches Python.
  expectParity(t, gh([exactRev], reqRef, ["round"], { maxRounds: 1 }));
  // Mandatory negative control: exact-text row from another project must NOT be counted as own.
  const otherProj = roundRow(reqRef, {
    repo: "other-project",
    base: undefined,
    head: undefined,
    ref_identity: ghId("other/repo", "42"),
  });
  expectParity(t, gh([otherProj], reqRef, ["round"]), (_m, out, rc) => {
    assert.equal(rc, 0, out);
    assert.ok(out.includes("round: 1/3"), out);
  });
  // Cross-project row tied by fetched remote defers with zero writes (never counted as own).
  const tiedOther = roundRow(reqRef, { repo: "other-project", ref_identity: id });
  expectDefer(t, gh([tiedOther], reqRef, ["round"]));
});

void test("ord=1797 shape: range-diff review-round emits scope unresolved ref_shadow entry matching Python", (t) => {
  pinUuid(t);
  const { cwd, base, head, git } = makeRepo({ remote: GH });
  // Advance main to base2 and cherry-pick head onto base2 for a clean range-diff rebase.
  git("checkout", "-B", "new-base", base);
  writeFileSync(join(cwd, "main-only.txt"), "m\n");
  git("add", "main-only.txt");
  git("commit", "-m", "main");
  const base2 = git("rev-parse", "HEAD");
  git("cherry-pick", head);
  const head2 = git("rev-parse", "HEAD");
  const id = ghId("acme/widget", "42");
  const implMeta = {
    role: "implementer",
    provider: "p1",
    model: "impl-a",
    effort: "high",
    family: "fam-a",
  };
  const seed = [
    roundRow("https:-github.com-acme-widget-pull-42", {
      role: "reviewer",
      provider: "p2",
      model: "rev-b",
      effort: "high",
      family: "fam-b",
      implementer: "impl-a",
      author_family: "fam-a",
      relation: "cross-family",
      evidence: ["ev0"],
      result: "clean",
      base,
      head,
      ref_identity: id,
    }),
    implRow("https:-github.com-acme-widget-pull-42", {
      base,
      head,
      ref_identity: unvId("", ""),
    }),
    implRow("github.com/acme/widget#42", { base, head, ...implMeta, ref_identity: id }),
    implRow("#42", { base: base2, head: head2, ...implMeta, ref_identity: unvId("", "42") }),
    implRow("github.com/acme/widget#42", {
      base: base2,
      head: head2,
      ...implMeta,
      ref_identity: id,
    }),
  ];
  const seedText = seed.map((r) => JSON.stringify(r)).join("\n") + "\n";
  const assetsText = "preferences:\n  review:\n    max_rounds: 3\n    on_cap: ask\n";
  const { env, assets, tsLedger } = makeBox(assetsText, seedText);
  const catalog = join(env.HOME ?? cwd, "catalog.yaml");
  writeFileSync(
    catalog,
    "models:\n  - id: impl-a\n    family: fam-a\n    provider: p1\n    effort: high\n  - id: rev-b\n    family: fam-b\n    provider: p2\n    effort: high\n",
  );
  const argv = [
    "--ref",
    "github.com/acme/widget#42",
    "--run-id",
    "r2",
    "--result",
    "clean",
    "--base",
    base2,
    "--head",
    head2,
    "--rebase-from",
    `${base}..${head}`,
    "--implementer",
    "p1:impl-a@high",
    "--reviewer",
    "p2:rev-b@high",
    "--catalog",
    catalog,
    "--evidence",
    "ev",
    "--repo-dir",
    cwd,
    "--assets",
    assets,
    "--ledger",
    tsLedger,
    "--now",
    NOW,
  ];
  writeFileSync(tsLedger, seedText);
  const py = runPython(cwd, argv, env);
  const pyLedger = readFileSync(tsLedger, "utf8");
  writeFileSync(tsLedger, seedText);
  const ts = runReviewRoundCommand(argv, { cwd, env: { ...env, AO_ALLOW_PYTHON: "0" } });
  const tsLedgerOut = readFileSync(tsLedger, "utf8");
  assert.equal(ts.status, "handled", JSON.stringify(ts));
  assert.equal(py.rc, 0, `py rc=${py.rc}: ${py.stdout} ${py.stderr}`);
  assert.equal(ts.exitCode, py.rc, `${ts.stdout} vs ${py.stdout}`);
  assert.equal(ts.stdout, py.stdout);
  assert.equal(stripLineage(ts.stderr), py.stderr);
  assert.equal(stripKeys(tsLedgerOut), stripKeys(pyLedger));
  const appended = JSON.parse(tsLedgerOut.trim().split("\n").at(-1) ?? "{}") as {
    ref_shadow?: readonly Record<string, string>[];
  };
  assert.ok(
    appended.ref_shadow?.some(
      (d) => d.reader === "scope" && d.current === "distinct" && d.shadow === "unresolved",
    ) === true,
    JSON.stringify(appended.ref_shadow),
  );
});

void test("distinct PR with same number never merges", (t) => {
  const otherRepo = [
    roundRow("github.com/acme/other#42", { ref_identity: ghId("acme/other", "42") }),
  ];
  expectDefer(t, gh(otherRepo, "github.com/acme/widget#42", ["round"]));
  const otherForge = [
    roundRow("github.com/acme/widget#42", { ref_identity: ghId("acme/widget", "42") }),
  ];
  expectParity(
    t,
    {
      remote: FG,
      seed: otherForge,
      reqRef: "https://forge.example/acme/widget/pull/42",
      modes: ["round"],
    },
    (_m, out, rc) => {
      assert.equal(rc, 0, out);
      assert.ok(out.includes("round: 1/3"), out);
    },
  );
});
