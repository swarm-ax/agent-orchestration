// Inventory (<= 10 lines):
// - engine/src/commands/landing/node-facts.ts (170 SLOC): nodeReadJson, nodeCheckoutGit, missingTarget, nodeTargetReader, nodePreflightFacts, nodePolicyFacts.
// - engine/src/commands/landing/node-reviews.ts (277 SLOC): precheckEntries (Check #62/#65), defaultClosing, nodeReviewEvidence, nodeReviewApproval, nodeApprovedLanding (P8b F1/F2).
// - engine/src/commands/landing/entry-p9b1.ts (2 SLOC): dedicated P9b1 barrel exporting node-facts and node-reviews.
// - Total: 449 prod SLOC (<= 450 STRICT), 0 .py edits, 0 edits to shared entry/knip/wire files.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  parseYaml,
  type Exec,
  type ExecOutcome,
  type ExecRequest,
  type YamlMap,
} from "../../core/entry.ts";
import { Defer } from "../review/report-text.ts";
import type { NodeLandingEnv } from "./entry-p9a.ts";
import {
  defaultClosing,
  missingTarget,
  nodeApprovedLanding,
  nodeCheckoutGit,
  nodePolicyFacts,
  nodePreflightFacts,
  nodeReadJson,
  nodeReviewApproval,
  nodeReviewEvidence,
  nodeTargetReader,
  precheckEntries,
  stopHold,
  type GateLike,
  type PreSlice,
  type RC,
  type RevEv,
} from "./entry-p9b1.ts";
import { PyOSError, PyValueError } from "./forge/entry.ts";

type LandingPolicy = RC["pol"]["lp"];

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const SHA_C = "c".repeat(40);
const EMPTY_ASSETS = parseYaml("") as YamlMap;
const ok = (stdout = ""): ExecOutcome => ({
  kind: "exit",
  status: 0,
  stdout: Buffer.from(stdout),
  stderr: Buffer.alloc(0),
});
const fail = (status = 1, stderr = ""): ExecOutcome => ({
  kind: "exit",
  status,
  stdout: Buffer.alloc(0),
  stderr: Buffer.from(stderr),
});

function withTmp(run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "p9b1-unit-"));
  try {
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function makeEnv(
  dir: string,
  extra: Partial<NodeLandingEnv> = {},
): { env: NodeLandingEnv; lines: string[] } {
  const lines: string[] = [];
  const env: NodeLandingEnv = {
    cwd: dir,
    env: { HOME: dir, AO_HOST_ID: "host-p9b1" },
    out: (l) => void lines.push(l),
    clock: { monotonic: () => 100 },
    sleep: () => undefined,
    probe: () => "runs",
    plain: () => true,
    ...extra,
  };
  return { env, lines };
}

function makePolicy(overrides: Partial<LandingPolicy> = {}): LandingPolicy {
  return {
    repo: "demo",
    ref: "item-1",
    names: new Set(["demo"]),
    trustedNames: new Set(["demo"]),
    aliases: new Map(),
    fixedRepo: false,
    queue: false,
    signal: "none",
    required: false,
    highRisk: false,
    approvalAssets: EMPTY_ASSETS,
    options: { max_rounds: 3 },
    now: { ms: Date.parse("2026-12-25T10:00:00Z"), offsetMinutes: 0 },
    legacyItemRef: null,
    ...overrides,
  } as unknown as LandingPolicy;
}

function makeStubGate(): {
  gate: GateLike;
  holds: Array<{ r: string; act: string | null | undefined; rec: boolean | undefined }>;
  passed: { count: number };
} {
  const holds: Array<{ r: string; act: string | null | undefined; rec: boolean | undefined }> = [];
  const passed = { count: 0 };
  const gate: GateLike = {
    landingDecision: null,
    deferReminder: () => undefined,
    hold: (r, act, rec, em) => {
      holds.push({ r, act, rec });
      if (act !== undefined && act !== null && act !== "") em?.(`action: ${act}`);
      return 3;
    },
    recordPassed: () => void (passed.count += 1),
  };
  return { gate, holds, passed };
}

function makeMockGitExec(repo: string): Exec {
  const table: readonly (readonly [string, string])[] = [
    ["--is-inside-work-tree", "true\n"],
    ["--show-toplevel", `${repo}\n`],
    ["cat-file", "commit\n"],
  ];
  return (req) => {
    const has = (x: string) => req.args.includes(x);
    if (has("rev-parse") && has("--verify")) {
      const arg = req.args.at(-1) ?? "";
      return arg.startsWith(SHA_A)
        ? ok(`${SHA_A}\n`)
        : arg.startsWith(SHA_B)
          ? ok(`${SHA_B}\n`)
          : fail(1);
    }
    const hit = table.find(([k]) => has(k));
    return hit ? ok(hit[1]) : fail(1);
  };
}

function makeRC(
  dir: string,
  ledgerPath: string,
  a: Record<string, unknown>,
  opts: {
    exec?: Exec;
    appendMC?: RC["appendMC"];
    lockCalled?: { count: number };
    policy?: Partial<LandingPolicy>;
  } = {},
): {
  rc: RC;
  holds: ReturnType<typeof makeStubGate>["holds"];
  passed: { count: number };
  out: string[];
} {
  const exec = opts.exec ?? makeMockGitExec(dir);
  const { env } = makeEnv(dir, { exec });
  const { gate, holds, passed } = makeStubGate();
  const out: string[] = [];
  const pre: PreSlice = {
    repoDir: dir,
    assetsPath: join(dir, "assets.yaml"),
    catalogPath: "",
    ledgerPath,
    gate,
    replay: { ...a },
    clearing: false,
    li: { targetTip: null, localTip: null, localRemote: null } as unknown as PreSlice["li"],
    prepared: null,
    landingPreflight: null,
    decidedAssets: { decided: "", read: () => "" },
    assets: EMPTY_ASSETS,
    grants: new Map(),
    gateInputs: {},
  };
  const lp = makePolicy(opts.policy);
  const rc: RC = {
    o: env,
    a,
    pre,
    pol: { ledgerPath, lp, parsed: {} },
    git: nodeCheckoutGit(env, dir),
    exec,
    recheck: {
      lock: (_dl, work) => {
        if (opts.lockCalled) opts.lockCalled.count += 1;
        return work();
      },
      revision: () => null,
      refreshLocked: () => undefined,
    },
    appendMC: opts.appendMC ?? (() => undefined),
  };
  return { rc, holds, passed, out };
}

void test("nodeReadJson parses JSON, raises PyOSError/PyValueError, and defers Python divergences", () => {
  withTmp((dir) => {
    const read = nodeReadJson({ HOME: dir }, dir);
    writeFileSync(join(dir, "ok.json"), '{"version":1,"decision":"land","ratio":1.5}\n');
    assert.deepEqual(read("~/ok.json"), { version: 1, decision: "land", ratio: 1.5 });
    assert.throws(() => read(join(dir, "missing.json")), PyOSError);

    const writeBad = (name: string, content: string | Buffer) => {
      const p = join(dir, name);
      writeFileSync(p, content);
      return p;
    };
    assert.throws(() => read(writeBad("bad.json", "{nope")), PyValueError);
    assert.throws(() => read(writeBad("utf8.json", Buffer.from([0xff, 0xfe]))), PyValueError);
    assert.throws(() => read(writeBad("bom.json", "\ufeff{}")), PyValueError);
    assert.throws(() => read(writeBad("dup.json", '{"a":1,"a":2}')), Defer);
    assert.throws(() => read(writeBad("flt.json", '{"v":1.0}')), Defer);
    assert.throws(() => read(writeBad("nan.json", '{"v":NaN}')), Defer);
    assert.throws(() => read(writeBad("big.json", '{"v":9007199254740993}')), Defer);
    assert.throws(() => read("~someone/file.json"), Defer);
  });
});

void test("missingTarget suggests --target for a sole matching remote, else git remote -v", () => {
  withTmp((dir) => {
    const execSingle: Exec = (req: ExecRequest) => {
      if (req.args.includes("remote") && !req.args.includes("get-url")) return ok("origin\n");
      if (req.args.includes("get-url")) return ok("git@github.com:org/repo.git\n");
      return fail(1);
    };
    const single = missingTarget(makeEnv(dir, { exec: execSingle }).env, dir, {
      ref: "PR-42",
      risk: "low",
      operation: "merge",
      adapter: "github",
    });
    assert.ok(single.includes("github.com/org/repo#42"));

    const execMulti: Exec = (req: ExecRequest) => {
      if (req.args.includes("remote") && !req.args.includes("get-url"))
        return ok("origin\nupstream\n");
      if (req.args.at(-1) === "origin") return ok("git@github.com:org/a.git\n");
      if (req.args.at(-1) === "upstream") return ok("git@github.com:org/b.git\n");
      return fail(1);
    };
    const multi = missingTarget(makeEnv(dir, { exec: execMulti }).env, dir, {
      ref: "PR-42",
      risk: "low",
    });
    assert.equal(multi, `git -C ${dir} remote -v`);
  });
});

void test("nodeTargetReader, nodePreflightFacts, and nodePolicyFacts wire real Node ports", () => {
  withTmp((dir) => {
    const exec: Exec = (req) => {
      if (req.args.includes("remote")) return ok("");
      if (req.args.includes("--is-inside-work-tree")) return ok("true\n");
      return fail(1);
    };
    const { env, lines } = makeEnv(dir, { exec });
    const reader = nodeTargetReader(env, dir, EMPTY_ASSETS, (l) => void lines.push(l));
    assert.equal(typeof reader.gather, "function");
    assert.equal(typeof reader.admit, "function");

    const ledgerPath = join(dir, "ledger.jsonl");
    const pre = nodePreflightFacts(env, {
      repoDir: dir,
      assets: EMPTY_ASSETS,
      emit: (l) => void lines.push(l),
      ledgerPath,
    });
    assert.equal(typeof pre.prepare, "function");
    assert.equal(typeof pre.reconcileMergedReceipt, "function");
    assert.equal(typeof pre.identityPolicy, "function");
    assert.deepEqual(pre.identityPolicy(null), {});

    const pol = nodePolicyFacts(env, {
      a: { ref: "item-1", risk: "low", now: "2026-12-25T10:00:00Z" },
      repoDir: dir,
      assets: EMPTY_ASSETS,
      rawAssets: EMPTY_ASSETS,
      targetPolicy: {},
      ledgerPath,
    });
    assert.equal(pol.isWorkTree(), true);
    assert.deepEqual(pol.now(), { ms: Date.parse("2026-12-25T10:00:00Z"), offsetMinutes: 0 });
    assert.equal(pol.router.admissionHold("demo"), null);
    assert.deepEqual(pol.legacyItemRefs(new Map()), []);
    assert.equal(pol.legacyItemRefs(new Map([["x", 1]])), null);

    const cl = defaultClosing(env, ledgerPath, dir);
    assert.deepEqual(cl.reviewRows(), []);
  });
});

void test("Check #62/#65: precheckEntries defers unported rows before any directory or lock creation", () => {
  withTmp((dir) => {
    const pol = makePolicy();
    const a = { ref: "item-1", base: SHA_A, head: SHA_B };
    const cases: Array<[string, Record<string, unknown>]> = [
      ["review-cap", { event: "review-cap", repo: "demo", ref: "#item-1" }],
      ["implementation", { event: "implementation", repo: "demo", ref: "item-1" }],
      ["select", { event: "select", repo: "demo", ref: "item-1" }],
      [
        "range-diff",
        {
          event: "review-round",
          repo: "demo",
          ref: "item-1",
          base: SHA_A,
          head: SHA_B,
          scope: "range-diff",
          old_base: SHA_A,
          old_head: SHA_C,
          dirty: false,
        },
      ],
      [
        "resolves without run ID",
        {
          event: "review-round",
          repo: "demo",
          ref: "item-1",
          base: SHA_A,
          head: SHA_B,
          dirty: false,
          resolves: ["r0"],
        },
      ],
      [
        "dirty",
        {
          event: "review-round",
          repo: "demo",
          ref: "item-1",
          base: SHA_A,
          head: SHA_B,
          dirty: true,
        },
      ],
      [
        "cross-range without run ID",
        {
          event: "review-round",
          repo: "demo",
          ref: "item-1",
          base: SHA_C,
          head: SHA_B,
          dirty: false,
        },
      ],
    ];
    for (const [label, row] of cases) {
      const sub = join(dir, label);
      mkdirSync(sub);
      const ledger = join(sub, "ledger.jsonl");
      writeFileSync(ledger, JSON.stringify(row) + "\n");
      assert.throws(() => precheckEntries(ledger, a, pol), Defer, `case ${label} should Defer`);
      assert.deepEqual(readdirSync(sub), ["ledger.jsonl"]);
    }
    const cleanSub = join(dir, "clean");
    mkdirSync(cleanSub);
    const cleanLedger = join(cleanSub, "ledger.jsonl");
    writeFileSync(
      cleanLedger,
      JSON.stringify({
        event: "review-round",
        repo: "demo",
        ref: "item-1",
        base: SHA_A,
        head: SHA_B,
        dirty: false,
        result: "clean",
        run_id: "r1",
      }) + "\n",
    );
    assert.doesNotThrow(() => precheckEntries(cleanLedger, a, pol));
    assert.throws(
      () => precheckEntries(cleanLedger, { ref: "item-1" }, pol),
      (e: unknown) => e instanceof Error && e.message.includes("full commit SHA"),
    );
    assert.deepEqual(readdirSync(cleanSub), ["ledger.jsonl"]);
  });
});

void test("nodeReviewEvidence, nodeReviewApproval, and nodeApprovedLanding enforce holds, pass, and P8b F1/F2", () => {
  withTmp((dir) => {
    const ledger = join(dir, "ledger.jsonl");
    writeFileSync(
      ledger,
      JSON.stringify({
        event: "review-round",
        repo: "demo",
        ref: "item-1",
        base: SHA_A,
        head: SHA_B,
        result: "clean",
        dirty: false,
        run_id: "rev-1",
        evidence: ["diff-ok"],
        ts: "2026-12-25T10:00:00Z",
      }) + "\n",
    );
    const a: Record<string, unknown> = {
      ref: "item-1",
      risk: "low",
      base: SHA_A,
      head: SHA_B,
      repo_dir: dir,
      ledger,
    };
    const { rc, holds, passed, out } = makeRC(dir, ledger, a);
    const ev = nodeReviewEvidence(rc, null, (l) => void out.push(l));
    assert.equal(typeof ev, "object");
    const app = nodeReviewApproval(rc, ev as RevEv, null, (l) => void out.push(l));
    assert.equal(typeof app, "object");
    const code = nodeApprovedLanding(
      rc,
      ev as RevEv,
      app as Exclude<typeof app, number>,
      [null, null],
      (l) => void out.push(l),
    );
    assert.equal(code, 0);
    assert.equal(holds.length, 0);
    assert.equal(passed.count, 1);

    // P8b F2: malformed chain (__proto__ and non-string merges) must hold before any lock or append
    const lockCalled = { count: 0 };
    let appended = 0;
    const { rc: rcF2 } = makeRC(
      dir,
      ledger,
      { ...a },
      {
        lockCalled,
        appendMC: () => void (appended += 1),
      },
    );
    const protoChain = Object.defineProperty({}, "__proto__", { value: {}, enumerable: true });
    for (const chain of [protoChain, { merges: [123] }]) {
      const lines: string[] = [];
      const result = nodeApprovedLanding(
        rcF2,
        { ...(ev as RevEv), chain },
        app as Exclude<typeof app, number>,
        [null, null],
        (line) => lines.push(line),
      );
      assert.equal(result, 3);
      assert.ok(lines.join("").includes("verify the review chain"));
    }
    rcF2.pre.prepared = {
      item: { repo: "github.com/org/demo", itemId: "7" },
    } as PreSlice["prepared"];
    const missing = nodeApprovedLanding(
      rcF2,
      ev as RevEv,
      app as Exclude<typeof app, number>,
      [null, null],
      (line) => out.push(line),
    );
    assert.equal(missing, 3);
    assert.equal(out.at(-1)?.includes("rerun land-check"), true);
    assert.equal(lockCalled.count, 0);
    assert.equal(appended, 0);

    // stopHold propagates recovery and records hold
    const { gate: g2, holds: h2 } = makeStubGate();
    const a2: Record<string, unknown> = {};
    const hCode = stopHold(
      a2,
      g2,
      {
        rc: 3,
        action: "rerun",
        recorded: "why",
        lastReason: "why",
        recovery: "recover-cmd",
      },
      "fb",
    );
    assert.equal(hCode, 3);
    assert.equal(a2["_landing_recovery"], "recover-cmd");
    assert.equal(h2[0]?.r, "why");
  });
});

void test("tipFields retains typed landing policy and defers malformed fields", () => {
  withTmp((dir) => {
    const { env } = makeEnv(dir);
    const facts = nodePreflightFacts(env, {
      repoDir: dir,
      assets: EMPTY_ASSETS,
      ledgerPath: join(dir, "ledger.jsonl"),
      emit: env.out,
    });
    const read = (body: string) => {
      writeFileSync(join(dir, "AGENTS.md"), "## Orchestration\n" + body + "\n");
      return facts.identityPolicy(null);
    };
    const fields = {
      "High risk": "src/**; class:auto-activating",
      "Review-options": { max_rounds: 4 },
      "Skill-version": ">=0.1.0",
      "Merged-result check": ["make", "test"],
      "Publish-mode": "ready+hold",
      Worktrees: { retire: "advise" },
      "Owner-language": "en",
      Ledger: { usage_enabled: true },
      Surface: { delegate_high_risk: true, orchestrator_min_phases: 2 },
    };
    const body = Object.entries(fields)
      .map(([k, v]) => `- ${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`)
      .join("\n");
    assert.deepEqual(read(body), {
      ...fields,
      "High risk": [
        { kind: "glob", value: "src/**" },
        { kind: "class", value: "auto-activating" },
      ],
    });
    for (const line of [
      'Merged-result check: [""]',
      'Review-options: {"max_rounds":0}',
      "Skill-version: >=999999.0.0",
      "Publish-mode: invalid",
      'Ledger: {"usage_enabled":"true"}',
      'Worktrees: {"retire":"invalid"}',
      'Surface: {"orchestrator_min_phases":0}',
      "High risk: ../unsafe/**",
    ])
      assert.throws(() => read("- " + line), Defer);
  });
});

void test("invalid policy values defer before landing, including malformed glob ranges", () => {
  withTmp((dir) => {
    const { env } = makeEnv(dir);
    const facts = nodePreflightFacts(env, {
      repoDir: dir,
      assets: EMPTY_ASSETS,
      ledgerPath: join(dir, "ledger.jsonl"),
      emit: env.out,
    });
    const read = (line: string) => {
      writeFileSync(join(dir, "AGENTS.md"), "## Orchestration\n- " + line + "\n");
      return facts.identityPolicy(null);
    };
    const signal = "status:review/cross-family/<PR>";
    assert.deepEqual(read("Review-signal: " + signal), { "Review-signal": signal });
    const invalid = [
      "src/[z-a]",
      "~root",
      "src/a,b",
      "src/a b",
      "source:a b",
      "src/[a](b)",
      "src/[",
      "src/]",
      "src/[]",
      "src/(a;b)",
      "src/[a;b]",
      "src/`a;b`",
      "source:~x",
    ].map((v) => "High risk: " + v);
    invalid.push(
      "Skill-version:",
      "Skill-version: >=0.1.0\n- Skill-version: >=0.2.0",
      "Review-signal: status:review/cross-family/123",
      "Review-signal: status:",
      "Owner-language: en-K",
      'Worktrees: {"advise_over":2147483648}',
      'Ledger: {"usage_max_rows":2147483648}',
    );
    const accepted = invalid.filter((line) => {
      try {
        read(line);
        return true;
      } catch (error) {
        return !(error instanceof Defer);
      }
    });
    assert.deepEqual(accepted, []);
    assert.deepEqual(read("Owner-language: es-419"), { "Owner-language": "es-419" });
    assert.deepEqual(read('Worktrees: {"advise_over":2147483647}'), {
      Worktrees: { advise_over: 2147483647 },
    });
  });
});
