// D-3391-review-round-short-ref assertions, repair-command execution, and preserved rc=0 coverage
// for Group B short-hyphen#N writes split out from mixed-github-hyphen.process.test.ts.
import assert from "node:assert/strict";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { shellQuote } from "../../commands-dispatch/pycompat.ts";
import { makeBox, makeRepo, NOW, pinUuid, runPython } from "./cra5a-fixtures.process.test.ts";
import { runReviewRoundCommand } from "./review-round-cli.ts";

type Obj = Record<string, unknown>;
type WriteMode = "round" | "self";

const GH = "https://github.com/acme/widget.git";
const CANON = "github.com/acme/widget#42";
const STD_ASSETS = "preferences:\n  review:\n    max_rounds: 3\n    on_cap: ask\n";

const ghId = (repoPath: string, itemId: string): Obj => ({
  version: 1,
  kind: "pr",
  authority: "github.com",
  repo_path: repoPath,
  item_id: itemId,
  proof: { fetch: `github.com/${repoPath}` },
});
const unvId = (claim: string, itemId: string): Obj => ({
  version: 1,
  kind: "unverified",
  item_kind: "unknown",
  item_id: itemId,
  claim,
});
const row = (event: string, ref: string, extra: Obj = {}) => ({
  event,
  repo: "widget",
  ref,
  ts: "2026-12-26T09:00:00Z",
  ...extra,
});
const roundRow = (ref: string, extra: Obj = {}) =>
  row("review-round", ref, {
    run_id: "r1",
    result: "findings",
    base: "<BASE>",
    head: "<HEAD>",
    dirty: false,
    ...extra,
  });

const parseRows = (jsonl: string): Obj[] =>
  jsonl
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => {
      const { idempotency_key: _k, ...rest } = JSON.parse(l) as Obj;
      return rest;
    });

function buildArgv(opts: {
  ref: string;
  mode: WriteMode;
  runId: string;
  base: string;
  head: string;
  cwd: string;
  assets: string;
  ledger: string;
}): string[] {
  const modeFlags =
    opts.mode === "self"
      ? ["--self", "--run-id", "s2"]
      : [
          "--run-id",
          opts.runId,
          "--result",
          "clean",
          "--base",
          opts.base,
          "--head",
          opts.head,
          "--evidence",
          "ev",
        ];
  return [
    "--ref",
    opts.ref,
    ...modeFlags,
    "--repo-dir",
    opts.cwd,
    "--assets",
    opts.assets,
    "--ledger",
    opts.ledger,
    "--now",
    NOW,
  ];
}

function assertShortRefHoldAndRepair(
  t: TestContext,
  opts: {
    label: string;
    seed: readonly object[];
    reqRef: string;
    mode: WriteMode;
    assetsText: string;
    runId?: string;
  },
) {
  pinUuid(t);
  const { cwd, base, head, git } = makeRepo({ remote: GH });
  const seedText =
    opts.seed
      .map((r) =>
        JSON.stringify(r)
          .replaceAll('"<BASE>"', JSON.stringify(base))
          .replaceAll('"<HEAD>"', JSON.stringify(head)),
      )
      .join("\n") + "\n";
  const { env, assets, tsLedger } = makeBox(opts.assetsText, seedText);
  const runId = opts.runId ?? "r2";
  const argvFor = (ref: string, tip = head, id = runId) =>
    buildArgv({ ref, mode: opts.mode, runId: id, base, head: tip, cwd, assets, ledger: tsLedger });

  // 1) Python oracle exits 0 and appends the unverified row.
  writeFileSync(tsLedger, seedText);
  const py = runPython(cwd, argvFor(opts.reqRef), env);
  assert.deepEqual([py.rc, py.stderr], [0, ""], `${opts.label} py: ${py.stdout}`);
  const pyRows = parseRows(readFileSync(tsLedger, "utf8"));
  assert.equal(pyRows.length, opts.seed.length + 1, `${opts.label} py row count`);

  // 2) Native TS holds under D-3391-review-round-short-ref with exact repair command and 0 writes.
  writeFileSync(tsLedger, seedText);
  const ledgerDir = dirname(tsLedger);
  const beforeFiles = readdirSync(ledgerDir).sort();
  const tsArgv = argvFor(opts.reqRef);
  const expectedHold =
    `action: hold review-round; ${shellQuote(opts.reqRef)} names no verified repository, so no later command could match its review rows; ` +
    `nothing was written; use ${CANON} in select, dispatch-check and land-check too; ` +
    `run orch.py review-round --ref ${shellQuote(CANON)} ${tsArgv.slice(2).map(shellQuote).join(" ")}\n`;
  const ts = runReviewRoundCommand(tsArgv, { cwd, env: { ...env, AO_ALLOW_PYTHON: "0" } });
  assert.equal(ts.status, "handled", `${opts.label} ts: ${JSON.stringify(ts)}`);
  assert.deepEqual([ts.exitCode, ts.stderr, ts.stdout], [3, "", expectedHold], opts.label);
  assert.equal(readFileSync(tsLedger, "utf8"), seedText, `${opts.label} zero ledger writes`);
  assert.deepEqual(readdirSync(ledgerDir).sort(), beforeFiles, `${opts.label} zero extra files`);

  // 3) Executing the printed repair command succeeds natively with byte-for-byte Python parity.
  const repairArgv = argvFor(CANON);
  writeFileSync(tsLedger, seedText);
  const repairPy = runPython(cwd, repairArgv, env);
  const repairPyRows = parseRows(readFileSync(tsLedger, "utf8"));
  writeFileSync(tsLedger, seedText);
  const repairTs = runReviewRoundCommand(repairArgv, {
    cwd,
    env: { ...env, AO_ALLOW_PYTHON: "0" },
  });
  const repairTsRows = parseRows(readFileSync(tsLedger, "utf8"));
  assert.deepEqual([repairPy.rc, repairPy.stderr], [0, ""], `${opts.label} repair py`);
  assert.equal(repairTs.status, "handled", `${opts.label} repair ts: ${JSON.stringify(repairTs)}`);
  assert.deepEqual([repairTs.exitCode, repairTs.stderr], [0, ""], `${opts.label} repair ts`);
  assert.equal(repairTs.stdout, repairPy.stdout, `${opts.label} repair stdout`);
  assert.deepEqual(repairTsRows, repairPyRows, `${opts.label} repair rows`);

  return {
    cwd,
    base,
    head,
    git,
    env,
    assets,
    tsLedger,
    argvFor,
    py,
    pyRows,
    repairTs,
    repairTsRows,
  };
}

void test("Group B: --ref short-hyphen#N rc=0 writes hold under D-3391 and PR repair counts round 2/3", (t) => {
  const id = ghId("acme/widget", "42");
  const priorMix = [
    row("select-receipt", "github.com-acme-widget#42", {
      ref_identity: id,
      role: "reviewer",
      run_id: "sr1",
    }),
    row("select", "github.com-acme-widget#42", {
      ref_identity: id,
      role: "reviewer",
      run_id: "s1",
    }),
    row("dispatch-check", "github.com-acme-widget#42", { ref_identity: id }),
    roundRow(CANON, { ref_identity: id }),
  ];
  for (const reqRef of ["acme-widget#42", "github.com-acme-widget#42"]) {
    const roundRes = assertShortRefHoldAndRepair(t, {
      label: `GroupB ${reqRef} round`,
      seed: priorMix,
      reqRef,
      mode: "round",
      assetsText: STD_ASSETS,
    });
    assert.ok(
      roundRes.py.stdout.includes(`round: 2/3 for ${reqRef}`) &&
        !roundRes.py.stdout.includes("counterexample"),
      roundRes.py.stdout,
    );
    assert.ok(
      roundRes.repairTs.stdout.includes(`round: 2/3 for ${CANON}`),
      roundRes.repairTs.stdout,
    );
    assert.equal(roundRes.repairTsRows.at(-1)?.charge_v1, 1);

    const selfRes = assertShortRefHoldAndRepair(t, {
      label: `GroupB ${reqRef} self`,
      seed: priorMix,
      reqRef,
      mode: "self",
      assetsText: STD_ASSETS,
    });
    assert.ok(selfRes.py.stdout.includes(`self-review: 1/2 for ${reqRef}`), selfRes.py.stdout);
    assert.ok(
      selfRes.repairTs.stdout.includes(`self-review: 1/2 for ${CANON}`),
      selfRes.repairTs.stdout,
    );
  }
});

void test("Group B ord=2240: default assets (no max_rounds) holds under D-3391 and preserves rc=0 round 3/3", (t) => {
  const id = ghId("acme/widget", "42");
  const prior2 = [
    roundRow(CANON, { ref_identity: id, run_id: "r1", patch_id: "p1" }),
    roundRow(CANON, { ref_identity: id, run_id: "r2", patch_id: "p2" }),
  ];
  const res = assertShortRefHoldAndRepair(t, {
    label: "GroupB ord=2240 default assets",
    seed: prior2,
    reqRef: "acme-widget#42",
    mode: "round",
    assetsText: "",
    runId: "r3",
  });
  assert.ok(
    res.py.stdout.includes(
      "advisory: acme-widget#42 (checkout) current=distinct shadow=unresolved",
    ) &&
      res.py.stdout.includes("round: 3/3 for acme-widget#42") &&
      res.py.stdout.includes("action: review complete"),
    res.py.stdout,
  );
  assert.equal(res.pyRows.at(-1)?.charge_v1, 1);
  // r1/r2 are NOT lost: r3 preserves the same verified patch (charge_v1: 0, preserved_from: "p2"), and r4 on a new head reports 3/3, matching Python.
  assert.ok(res.repairTs.stdout.includes(`round: 2/3 for ${CANON}`), res.repairTs.stdout);
  assert.deepEqual(
    [res.repairTsRows.at(-1)?.charge_v1, res.repairTsRows.at(-1)?.preserved_from],
    [0, "p2"],
  );

  // Follow-up round r4 on a new head with default assets ("") proves r1/r2 stayed counted and reaches 3/3.
  writeFileSync(join(res.cwd, "next.txt"), "next\n");
  res.git("add", "next.txt");
  res.git("commit", "-m", "next");
  const head2 = res.git("rev-parse", "HEAD");
  const afterR3 = readFileSync(res.tsLedger, "utf8");
  const r4Argv = res.argvFor(CANON, head2, "r4");
  const r4Py = runPython(res.cwd, r4Argv, res.env);
  const r4PyRows = parseRows(readFileSync(res.tsLedger, "utf8"));
  writeFileSync(res.tsLedger, afterR3);
  const r4Ts = runReviewRoundCommand(r4Argv, {
    cwd: res.cwd,
    env: { ...res.env, AO_ALLOW_PYTHON: "0" },
  });
  assert.deepEqual([r4Py.rc, r4Py.stderr], [0, ""], r4Py.stdout);
  assert.equal(r4Ts.status, "handled", JSON.stringify(r4Ts));
  assert.deepEqual([r4Ts.exitCode, r4Ts.stderr], [0, ""]);
  assert.equal(r4Ts.stdout, r4Py.stdout);
  assert.deepEqual(parseRows(readFileSync(res.tsLedger, "utf8")), r4PyRows);
  assert.ok(r4Ts.stdout.includes(`round: 3/3 for ${CANON}`), r4Ts.stdout);
  assert.equal(r4PyRows.at(-1)?.charge_v1, 1);

  // Preserved rc=0 default-assets unverified coverage: already-started acme-widget#42 reaches 3/3 natively.
  pinUuid(t);
  const repoUnv = makeRepo({ remote: GH });
  const unv = unvId("acme-widget", "42");
  const unvSeed =
    [
      roundRow("acme-widget#42", { ref_identity: unv, run_id: "r1", patch_id: "p1" }),
      roundRow("acme-widget#42", { ref_identity: unv, run_id: "r2", patch_id: "p2" }),
    ]
      .map((r) =>
        JSON.stringify(r)
          .replaceAll('"<BASE>"', JSON.stringify(repoUnv.base))
          .replaceAll('"<HEAD>"', JSON.stringify(repoUnv.head)),
      )
      .join("\n") + "\n";
  const boxUnv = makeBox("", unvSeed);
  const unvArgv = buildArgv({
    ref: "acme-widget#42",
    mode: "round",
    runId: "r3",
    base: repoUnv.base,
    head: repoUnv.head,
    cwd: repoUnv.cwd,
    assets: boxUnv.assets,
    ledger: boxUnv.tsLedger,
  });
  writeFileSync(boxUnv.tsLedger, unvSeed);
  const unvPy = runPython(repoUnv.cwd, unvArgv, boxUnv.env);
  const unvPyRows = parseRows(readFileSync(boxUnv.tsLedger, "utf8"));
  writeFileSync(boxUnv.tsLedger, unvSeed);
  const unvTs = runReviewRoundCommand(unvArgv, {
    cwd: repoUnv.cwd,
    env: { ...boxUnv.env, AO_ALLOW_PYTHON: "0" },
  });
  assert.deepEqual([unvPy.rc, unvPy.stderr], [0, ""], unvPy.stdout);
  assert.equal(unvTs.status, "handled", JSON.stringify(unvTs));
  assert.deepEqual([unvTs.exitCode, unvTs.stderr], [0, ""]);
  assert.equal(unvTs.stdout, unvPy.stdout);
  assert.deepEqual(parseRows(readFileSync(boxUnv.tsLedger, "utf8")), unvPyRows);
  assert.ok(unvTs.stdout.includes("round: 3/3 for acme-widget#42"), unvTs.stdout);
});
