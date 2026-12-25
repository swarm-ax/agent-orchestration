// #617 P4b: differential tests for review_context / _review_history_context, _review_author_runs,
// validate_review_evidence, and silent defer before write (--adjudicate, --merge-from, and dirty
// first-round manifest) against the real Python implementations.
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { parseAssets } from "../../core/assets.ts";
import { loadCatalog, norm, resolver } from "../../reviewer-selection/entry.ts";
import { skillFile } from "../../skill-dir.ts";
import {
  deferUnsupportedRound,
  ledgerEntries,
  nodeTailHooks,
  recordReview,
  reviewAuthorRuns,
  reviewContext,
  reviewHistoryContext,
  reviewWriter,
  runReviewRound,
  validateReviewEvidence,
} from "./entry.ts";
import type { RecordPorts, ReviewOptions, Row } from "./entry.ts";
import { answer, scratch } from "./inputs-harness.process.test.ts";
import { Defer } from "./report-text.ts";
import { body as roundBody, roundPorts, temp } from "./round-harness.process.test.ts";
import type { State } from "./round-harness.process.test.ts";
import { A, B, C, python, recorder } from "./turn-harness.process.test.ts";

const NOW_ISO = "2026-12-22T12:00:00+00:00";
const NOW_US = Date.parse(NOW_ISO) * 1000;
const CATALOG_PATH = skillFile("catalog.yaml");
const OPTIONS: ReviewOptions & Row = {
  max_rounds: 3,
  stop_on_regression: true,
  after_cap_blocking: ["security"],
  after_cap_nonblocking: ["follow-up", "accepted-risk"],
  block_followups_before_cap: false,
  round_counting: "patch",
};

const body = String.raw`
import io, contextlib
yaml = mod("orch_assets_yaml")
outcomes = mod("orch_outcomes")
receipts = mod("orch_review_receipts")
FIXED_NOW = datetime.datetime.fromisoformat(${JSON.stringify(NOW_ISO)})

def catalog_fn(assets_path):
    loaded = core.load_catalog_with_local(core.DEF_CATALOG, assets_path)
    return lambda: loaded

def ctx_op(path, aliases, row, assets_text, assets_path):
    assets = yaml.parse_assets_yaml(assets_text) or {}
    return outcomes.review_context(core, path, aliases, row, FIXED_NOW, catalog_fn(assets_path), assets)

def hist_op(path, aliases, row, assets_text, assets_path, cmd_args):
    emitted = []
    assets = yaml.parse_assets_yaml(assets_text) or {}
    got = rounds._review_history_context(
        core, path, aliases, row, FIXED_NOW, catalog_fn(assets_path), assets,
        argparse.Namespace(**cmd_args), emitted.append,
    )
    return [got, emitted]

def authors_op(path, ref, names, aliases, strict, roles):
    return sorted(rounds._review_author_runs(
        core, path, ref, set(names), aliases, strict=strict, roles=tuple(roles),
    ))

def evidence_op(effective, n, rows, explicit, options, impl_runs):
    calls.clear()
    try:
        receipts.validate_review_evidence(
            core, effective, n, rows, explicit, "/nonexistent", lambda: {"models": []}, options,
            "/nonexistent.jsonl", set(), {}, set(impl_runs),
            types.SimpleNamespace(repo_dir="/nonexistent", assets=None, ledger=None, catalog=None),
            retry, None,
        )
    except ValueError as exc:
        return ["ValueError", str(exc)]
    return ["ok", None]

OPS = {
    "ctx": ctx_op,
    "hist": hist_op,
    "authors": authors_op,
    "evidence": evidence_op,
}
`;

function canonicalOf(assetsPath: string): (model: string | null) => string | null {
  const match = resolver(loadCatalog(CATALOG_PATH, assetsPath));
  return (raw) => {
    if (raw === null) return null;
    const id = match(raw, true, true)[0]?.get("id");
    return typeof id === "string" ? id : norm(raw) || null;
  };
}

void test("reviewContext and reviewHistoryContext match Python across attempts, receipts, expiry, and advisories", () => {
  scratch("ao-p4b-ctx-", (top) => {
    const assetsPath = join(top, "assets.yaml");
    const assetsText = "preferences:\n  history:\n    continuation_hours: 12\n";
    writeFileSync(assetsPath, assetsText);
    const loaded = parseAssets(assetsText, assetsPath);
    assert.ok(loaded.ok);
    const defaultLoaded = parseAssets("", assetsPath);
    assert.ok(defaultLoaded.ok);

    const ledger = join(top, "ledger.jsonl");
    const rows = [
      {
        event: "select-receipt",
        repo: "old-repo",
        ref: null,
        role: "implementer",
        run_id: "sel-1",
        rung: "anthropic:claude-opus-5-5@high",
        complexity: "hard",
        risk: "high",
        ts: "2026-12-22T09:00:00+00:00",
      },
      {
        event: "select",
        repo: "old-repo",
        ref: "PR-12",
        role: "implementer",
        run_id: "sel-1",
        worker_run: "w-1",
        effective: "anthropic:claude-opus-5-5@high",
        complexity: "hard",
        risk: "high",
        ts: "2026-12-22T09:05:00+00:00",
      },
      {
        event: "select",
        repo: "repo",
        ref: "PR-55",
        role: "implementer",
        run_id: "w-old",
        effective: "anthropic:claude-opus-5-5@medium",
        complexity: "standard",
        risk: "low",
        ts: "2026-12-21T10:00:00+00:00",
      },
      {
        event: "select",
        repo: "repo",
        ref: "PR-77",
        role: "implementer",
        run_id: "w-77",
        effective: "openai:gpt-6-3-astra@xhigh",
        complexity: "standard",
        risk: "medium",
        ts: "2026-12-22T10:00:00+00:00",
      },
    ];
    writeFileSync(ledger, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");

    const aliases = { "old-repo": "repo" };
    const aliasMap = new Map(Object.entries(aliases));
    const canonical = canonicalOf(assetsPath);

    const cases: readonly [Row, string, typeof loaded.assets][] = [
      [{ repo: "repo", ref: "PR-12", implementer: "claude-opus-5-5" }, assetsText, loaded.assets],
      [{ repo: "repo", ref: "PR-55", implementer: "claude-opus-5-5" }, assetsText, loaded.assets],
      [
        { repo: "repo", ref: "PR-55", implementer: "claude-opus-5-5" },
        "",
        defaultLoaded.assets,
      ],
      [{ repo: "repo", ref: "PR-77", implementer: "gpt-6-3-astra" }, assetsText, loaded.assets],
      [{ repo: "repo", ref: "PR-77", implementer: "claude-opus-5-5" }, assetsText, loaded.assets],
      [{ repo: "repo", ref: "PR-77" }, assetsText, loaded.assets],
      [{ repo: "repo", ref: "", implementer: "claude-opus-5-5" }, assetsText, loaded.assets],
    ];

    const cmdArgs = { cmd: "review-round", assets: assetsPath, ledger };
    const pyOps = [
      ...cases.map(([row, text]) => ["ctx", ledger, aliases, row, text, assetsPath] as const),
      [
        "hist",
        join(top, "missing-or-bad.jsonl"),
        aliases,
        { repo: "repo", ref: "PR-12", implementer: "claude-opus-5-5" },
        assetsText,
        assetsPath,
        cmdArgs,
      ] as const,
      [
        "hist",
        ledger,
        aliases,
        { repo: "repo", ref: "PR-12", implementer: "claude-opus-5-5" },
        assetsText,
        assetsPath,
        cmdArgs,
      ] as const,
    ];
    const py = python(
      body.replace("import io, contextlib", "import argparse, io, contextlib"),
      pyOps,
    );

    for (const [index, [row, , assets]] of cases.entries()) {
      const got = reviewContext({
        path: ledger,
        aliases: aliasMap,
        row,
        now: NOW_US,
        canonical,
        assets,
      });
      assert.deepEqual(["ok", got], py[index], `ctx case ${index}`);
    }

    const emitted: string[] = [];
    const histOk = reviewHistoryContext(
      {
        path: ledger,
        aliases: aliasMap,
        row: { repo: "repo", ref: "PR-12", implementer: "claude-opus-5-5" },
        now: NOW_US,
        canonical,
        assets: loaded.assets,
        commandArgs: cmdArgs,
      },
      (line) => emitted.push(line),
    );
    assert.deepEqual(["ok", [histOk, emitted]], py[cases.length + 1]);
  });
});

void test("reviewAuthorRuns matches _review_author_runs across roles, aliases, and worker_run", () => {
  scratch("ao-p4b-authors-", (top) => {
    const ledger = join(top, "ledger.jsonl");
    const rows = [
      { event: "self-review", repo: "old-repo", ref: "PR-12", run_id: "s1" },
      {
        event: "complete",
        repo: "repo",
        ref: "pr-12",
        role: "implementer",
        run_id: "i1",
        worker_run: "w1",
        usd: 1.25,
      },
      { event: "select", repo: "repo", ref: "12", run_id: "sel-1", worker_run: "w%32" },
      { event: "select", repo: "repo", ref: "PR-12", role: "orchestrator", run_id: "o1" },
      { event: "complete", repo: "repo", ref: "PR-12", role: "reviewer", run_id: "rev1" },
      { event: "complete", repo: "repo", ref: "PR-99", role: "implementer", run_id: "other-ref" },
      { event: "complete", repo: "other-repo", ref: "PR-12", role: "implementer", run_id: "x1" },
      { event: "review-round", repo: "repo", ref: "PR-12", role: "implementer", run_id: "rr1" },
    ];
    writeFileSync(ledger, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");

    const aliases = { "old-repo": "repo" };
    const aliasMap = new Map(Object.entries(aliases));
    const cases: readonly [string, string[], boolean, readonly string[]][] = [
      ["PR-12", ["repo"], true, ["implementer"]],
      ["PR-12", ["repo"], true, ["orchestrator"]],
      ["PR-12", ["repo"], true, ["implementer", "orchestrator"]],
      ["12", ["repo"], false, ["implementer"]],
      ["PR-99", ["repo"], true, ["implementer"]],
      ["PR-12", ["other-repo"], true, ["implementer"]],
    ];
    const py = python(
      body,
      cases.map(([ref, names, strict, roles]) => [
        "authors",
        ledger,
        ref,
        names,
        aliases,
        strict,
        roles,
      ]),
    );
    for (const [index, [ref, names, strict, roles]] of cases.entries()) {
      const got = reviewAuthorRuns(ledger, ref, new Set(names), aliasMap, { strict, roles });
      assert.deepEqual(["ok", [...got].sort()], py[index], `author case ${index}`);
    }
  });
});

void test("validateReviewEvidence matches Python on plain/same-range checks and defers git-backed forms", () => {
  const findings = {
    event: "review-round",
    run_id: "r1",
    repo: "repo",
    ref: "PR-12",
    base: A,
    head: B,
    dirty: false,
    result: "findings",
    finding_classes: { security: 1 },
  };
  const cleanSame = {
    event: "review-round",
    run_id: "r2",
    repo: "repo",
    ref: "PR-12",
    base: A,
    head: B,
    dirty: false,
    result: "clean",
    resolves: ["r1"],
  };
  const findingsAgain = { ...cleanSame, result: "findings", finding_classes: { security: 1 } };
  const rangeDiff = { ...cleanSame, scope: "range-diff", old_base: C, old_head: A };
  const crossRange = { ...cleanSame, base: C, head: A };
  const blockingDelta = { ...cleanSame, delta_from: C };
  const mergeHistory = { ...findings, scope: "merge-resolution", old_base: C, old_head: A };

  const retry = (row: Row, runs: readonly string[]) =>
    `<retry#${row.run_id}:${runs.join(",")}>`;
  const pyCases: readonly [Row, number, Row[], string[], string[]][] = [
    [cleanSame, 2, [findings], [], []],
    [cleanSame, 2, [findings], ["r1"], []],
    [findingsAgain, 2, [findings], ["r1"], []],
    [cleanSame, 2, [findings], ["missing"], []],
    [cleanSame, 1, [cleanSame, findings], ["r1"], []],
  ];
  const py = python(
    body,
    pyCases.map(([effective, n, rows, explicit, impl]) => [
      "evidence",
      effective,
      n,
      rows,
      explicit,
      OPTIONS,
      impl,
    ]),
  );
  for (const [index, [effective, n, rows, explicit, impl]] of pyCases.entries()) {
    const held = validateReviewEvidence({
      effective,
      n,
      rows,
      explicit,
      options: OPTIONS,
      retry: (row, runs) => `<retry#${index === 1 ? 0 : 0}>`,
    });
    const want = (py[index] as [string, [string, string | null]])[1];
    if (want[0] === "ok") assert.equal(held, undefined, `evidence case ${index}`);
    else {
      assert.ok(typeof held === "string", `evidence case ${index}`);
      assert.equal(held, want[1], `evidence case ${index}`);
    }
    void impl;
    void retry;
  }

  for (const [label, effective, rows, explicit] of [
    ["range-diff", rangeDiff, [findings], []],
    ["merge-resolution history", cleanSame, [mergeHistory, findings], ["r1"]],
    ["cross-range resolves", crossRange, [findings], ["r1"]],
    ["blocking delta resolves", blockingDelta, [findings], ["r1"]],
  ] as const) {
    assert.throws(
      () =>
        validateReviewEvidence({
          effective,
          n: rows.length + 1,
          rows,
          explicit,
          options: OPTIONS,
          retry,
        }),
      Defer,
      label,
    );
  }
});

void test("adjudicate, merge-from, and dirty first-round manifest defer silently before any write or output", () => {
  scratch("ao-p4b-defer-", (top) => {
    const ledger = join(top, "ledger.jsonl");
    writeFileSync(ledger, "");
    const before = readFileSync(ledger, "utf8");

    for (const args of [
      { adjudicate: true, ref: "PR-12", run_id: "r1" },
      { merge_from: A, ref: "PR-12", run_id: "r1" },
    ]) {
      const snapshot = JSON.stringify(args);
      assert.throws(() => deferUnsupportedRound(args), Defer);
      assert.equal(JSON.stringify(args), snapshot);
    }

    const tail = nodeTailHooks({
      adjudicate: false,
      validateEvidence: () => undefined,
    });
    assert.throws(() => tail.manifest({ dirty: true, result: "clean" }), Defer);
    assert.throws(
      () =>
        nodeTailHooks({ adjudicate: true, validateEvidence: () => undefined }).adjudications(
          {},
          {} as never,
          {} as never,
        ),
      Defer,
    );

    const out: string[] = [];
    const calls: unknown[][] = [];
    const dirtyArgs: Row = {
      ref: "PR-12",
      run_id: "r1",
      result: "clean",
      base: A,
      head: B,
      dirty: true,
      evidence: ["ci"],
      ledger,
    };
    const dirtySnapshot = JSON.stringify(dirtyArgs);
    const state: State = {
      warning: "drift",
      compat: null,
      assets: "",
      assets_error: false,
      target: null,
      repo: "repo",
      checkout_repo: "repo",
      admission: null,
      project_error: null,
      options: { checkout: OPTIONS, target: OPTIONS, none: OPTIONS },
      checkout_ref: "PR-12",
      range: { base: A, head: B, dirty: true, evidence: ["ci"] },
      rc: 0,
      turn: {
        n: 1,
        raise: null,
        message: "",
        mutate: {},
        extra: {},
        ci: [[], [], []],
        snapshot: null,
        total: 0,
        rung: null,
        written: true,
        fix_round: false,
        retries: [],
      },
    };
    const basePorts = roundPorts(dirtyArgs, state, temp, out, calls);
    const write = reviewWriter(
      ledger,
      { map: new Map(), text: "" },
      { env: { AO_HOST_ID: "host-1" }, skillVersion: "1.2.3", durable: false },
    );
    const recPorts: RecordPorts = {
      realpath: (file) => file,
      makedirs: () => undefined,
      refresh: () => undefined,
      checkoutIdentity: () => [],
      refRows: () => [],
      entries: () => ledgerEntries(ledger, { events: ["review-round", "self-review"], strict: true }),
      shadowMatch: (_row, admitted) => admitted,
      turn: recorder({ checkout: null, context: {}, implementers: [], coverage: true }).hooks,
      cap: {
        history: () => ({ rounds: [], decision: {}, final: {} }),
        policy: () => null,
        ordinaryBudget: () => ({ count: 0, remaining: 3, capped: false }),
        replayCycle: () => ({} as never),
        validateCorrection: () => undefined,
        checkDivergence: () => undefined,
        validateNewRound: () => ({ rounds: [], decision: {}, final: {} }),
      } as never,
      tail,
      redesignRounds: () => [],
      decorate: (row) => row,
      admit: () => undefined,
      write,
    };

    assert.throws(
      () =>
        runReviewRound(dirtyArgs, {
          ...basePorts,
          record: (input) => (deferUnsupportedRound(dirtyArgs), recordReview(input, recPorts)),
        }),
      Defer,
    );
    assert.deepEqual(out, []);
    assert.equal(JSON.stringify(dirtyArgs), dirtySnapshot);
    assert.equal(readFileSync(ledger, "utf8"), before);
    assert.equal(existsSync(`${ledger}.write.lock.sqlite`), false);
    void roundBody;
  });
});
