// #617 B7a P4c: unit, integration, and silent-defer tests for nodeRoundPorts.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { after, test } from "node:test";

import { parseAssets } from "../../core/entry.ts";
import { recordGate, type Gate } from "../ledger/gate-state.ts";
import { parseReviewRound } from "../shared/namespace.ts";
import {
  nodeRoundPorts,
  nodeRoundCapPorts,
  nodeGatePorts,
  nodeRecordPorts,
  nowIso,
  reportStorePossible,
  runReviewRound,
  type Row,
} from "./entry.ts";
import { Defer } from "./report-text.ts";
import {
  BOUND,
  ledger as receiptLedger,
  NOW,
  RECEIPT,
  SEL,
} from "./selection-harness.process.test.ts";

const join = (...parts: string[]) => parts.join("/").replaceAll("//", "/");
const TEMP = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "ao-p4c-unit-")));
after(() => rmSync(TEMP, { recursive: true, force: true }));
const BASE_ENV: Record<string, string> = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  LC_ALL: "C.UTF-8",
};
const COMMIT_ENV: Record<string, string> = {
  ...BASE_ENV,
  GIT_AUTHOR_NAME: "T",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "T",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
};

const readRows = (p: string): Row[] =>
  !existsSync(p)
    ? []
    : readFileSync(p, "utf8")
        .split("\n")
        .filter((l) => l !== "")
        .map((l) => {
          const { idempotency_key: _k, ...rest } = JSON.parse(l) as Row;
          return rest;
        });

function makeRepo(name: string, source = "policy") {
  const cwd = join(TEMP, name);
  mkdirSync(cwd, { recursive: true });
  const git = (...args: string[]) => {
    const res = spawnSync("git", args, { cwd, env: COMMIT_ENV, encoding: "utf8" });
    assert.equal(res.status, 0, res.stderr);
    return res.stdout.trim();
  };
  git("init", "-b", "main");
  if (source === "policy")
    writeFileSync(join(cwd, "AGENTS.md"), "## Orchestration\n- Repo-name: demo\n");
  if (source === "origin") git("remote", "add", "origin", "https://example.invalid/owner/demo.git");
  writeFileSync(join(cwd, "app.ts"), "export const v = 1;\n");
  git("add", ".");
  git("commit", "-m", "base");
  const base = git("rev-parse", "HEAD");
  writeFileSync(join(cwd, "app.ts"), "export const v = 2;\n");
  git("add", ".");
  git("commit", "-m", "c1");
  const head = git("rev-parse", "HEAD");
  writeFileSync(join(cwd, "app.ts"), "export const v = 3;\n");
  git("add", ".");
  git("commit", "-m", "c2");
  return { cwd, base, head, head2: git("rev-parse", "HEAD") };
}

function makeSandbox(name: string, assetsText = "") {
  const dir = join(TEMP, `sb-${name}`);
  const home = join(dir, "home");
  const cfg = join(home, ".config/agent-orchestration");
  mkdirSync(cfg, { recursive: true });
  const [assets, ledger] = [join(cfg, "assets.yaml"), join(cfg, "ledger.jsonl")];
  writeFileSync(assets, assetsText);
  writeFileSync(ledger, "");
  const env: Record<string, string> = {
    ...BASE_ENV,
    HOME: home,
    XDG_STATE_HOME: join(home, "state"),
    AGENT_ORCHESTRATION_ASSETS: assets,
    AO_HOST_ID: "host-p4c",
    AO_LEDGER_INDEX: "0",
    AO_NO_DAEMON: "1",
    PYTHONDONTWRITEBYTECODE: "1",
  };
  return { dir, home, assets, ledger, env };
}

const parsedNs = (argv: readonly string[], cwd: string, home: string): Row => {
  const res = parseReviewRound(["review-round", ...argv], { cwd, home });
  assert.equal(res.status, "ok", JSON.stringify(res));
  return res.namespace;
};

for (const [label, source, boundRepo, explicit, aliases, accepts] of [
  ["foreign without flag", "policy", "foreign", [], "", false],
  ["foreign with matching flag", "policy", "foreign", ["--repo-name", "foreign"], "", false],
  ["foreign with checkout flag", "policy", "foreign", ["--repo-name", "demo"], "", false],
  ["checkout receipt with foreign flag", "policy", "demo", ["--repo-name", "foreign"], "", false],
  ["missing checkout identity", "missing", "demo", [], "", false],
  ["origin with foreign receipt", "origin", "foreign", [], "", false],
  ["same repo without flag", "policy", "demo", [], "", true],
  ["same repo with flag", "policy", "demo", ["--repo-name", "demo"], "", true],
  ["origin with same receipt", "origin", "demo", [], "", true],
  [
    "configured repository alias",
    "policy",
    "old-demo",
    ["--repo-name", "old-demo"],
    "preferences:\n  ledger:\n    repo_aliases:\n      old-demo: demo\n",
    true,
  ],
] as const) {
  void test(`review-round selection: ${label}`, () => {
    const repo = makeRepo(label, source);
    const sb = makeSandbox(label, aliases);
    const catalog = join(sb.dir, "catalog.yaml");
    writeFileSync(
      catalog,
      "models:\n  - {id: gpt-6-3-astra, family: f1}\n  - {id: impl-x, family: f2}\n",
    );
    const range =
      source === "origin" ? { head: repo.head2 } : { base: repo.base, head: repo.head2 };
    const before = receiptLedger(
      { ...RECEIPT, ...range, repo: boundRepo },
      { ...BOUND, ...range, repo: boundRepo },
    );
    writeFileSync(sb.ledger, before);
    const ns = parsedNs(
      [
        "--ref",
        "v1",
        ...(range.base === undefined ? [] : ["--base", range.base]),
        "--head",
        range.head,
        ...(range.base === undefined ? [] : ["--evidence", SEL]),
        "--selection",
        SEL,
        "--implementer",
        "impl-x",
        "--catalog",
        catalog,
        "--result",
        "clean",
        "--now",
        NOW,
        ...explicit,
      ],
      repo.cwd,
      sb.home,
    );
    const out: string[] = [];
    const ports = nodeRoundCapPorts(ns, { cwd: repo.cwd, env: sb.env, print: (l) => out.push(l) });
    const result = runReviewRound(ns, ports);
    if (!accepts) {
      assert.equal(result, 1, out.join("\n"));
      assert.ok(
        out.some((line) => line.startsWith("action: --selection repository")),
        out.join("\n"),
      );
      assert.equal(readFileSync(sb.ledger, "utf8"), before);
      assert.equal(existsSync(`${sb.ledger}.reviews.lock.sqlite`), false);
    } else {
      assert.equal(result, 0, out.join("\n"));
      const rounds = readRows(sb.ledger).filter((r) => r.event === "review-round");
      assert.deepEqual(
        rounds.map((r) => [r.repo, r.run_id]),
        [["demo", "w-1"]],
      );
    }
  });
}

void test("nodeGatePorts writes gate index and appends hold/resolution rows over gate-state.ts", () => {
  const sb = makeSandbox("gate-ports");
  const printed: string[] = [];
  const ports = nodeGatePorts(sb.ledger, { map: new Map(), text: "" }, sb.env, sb.dir, (l) =>
    printed.push(l),
  );
  const gate: Gate = {
    gate: "review-round",
    label: "PR-42",
    repo: () => "demo",
    now: () => ({ stamp: "2026-12-25T10:00:00+00:00", micros: 1_798_192_800_000_000 }),
    inputs: () => new Map([["round", 1]]),
    retryAfter: null,
    grants: new Map(),
  };
  recordGate(ports, gate, { reason: "dirty-range" });
  assert.ok(existsSync(`${sb.ledger}.gates.json`));
  const heldRows = readRows(sb.ledger);
  assert.equal(heldRows.length, 2);
  const [r0, r1] = heldRows;
  assert.ok(r0 !== undefined && r1 !== undefined);
  assert.deepEqual(
    [r0.event, r0.reason, r1.event, r1.signature],
    ["gate", "dirty-range", "friction", "rejection:review-round:dirty-range"],
  );
  recordGate(ports, gate, null);
  assert.equal(existsSync(`${sb.ledger}.gates.json`), false);
  const cleared = readRows(sb.ledger);
  assert.equal(cleared.length, 3);
  const r2 = cleared[2];
  assert.ok(r2 !== undefined);
  assert.deepEqual([r2.event, r2.reason, printed], ["gate", "resolved-unchanged", []]);
});

void test("nowIso and reportStorePossible honor strict ISO timestamps and evidence_store settings", () => {
  assert.equal(nowIso("2026-12-25T10:00:00Z"), "2026-12-25T10:00:00+00:00");
  const stamp = nowIso(undefined);
  assert.equal(stamp.length, 25);
  assert.equal(stamp[10], "T");
  assert.throws(() => nowIso("2026-12-25"), Defer);
  assert.throws(() => nowIso("not-a-date"), Defer);
  const [emptyBin, fakeBin] = [join(TEMP, "empty-bin"), join(TEMP, "fake-bin")];
  mkdirSync(emptyBin, { recursive: true });
  mkdirSync(fakeBin, { recursive: true });
  writeFileSync(join(fakeBin, "swarmready"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(fakeBin, "swarmready"), 0o755);
  const parse = (text: string) => {
    const loaded = parseAssets(text, "assets.yaml");
    assert.ok(loaded.ok);
    return { map: loaded.assets, text };
  };
  assert.equal(reportStorePossible(parse(""), { PATH: emptyBin }), false);
  assert.equal(reportStorePossible(parse(""), { PATH: fakeBin }), true);
  assert.equal(
    reportStorePossible(parse("preferences:\n  evidence_store:\n    enabled: false\n"), {
      PATH: fakeBin,
    }),
    false,
  );
  assert.equal(
    reportStorePossible(parse("preferences:\n  evidence_store:\n    enabled: true\n"), {
      PATH: emptyBin,
    }),
    true,
  );
});

void test("retired identity fixed values and nodeRecordPorts defaults are safe without heavy identity", () => {
  const [repo, sb] = [makeRepo("retired-id"), makeSandbox("retired-id")];
  const ns = parsedNs(
    ["--ref", "PR-7", "--self", "--run-id", "s1", "--repo-dir", repo.cwd, "--ledger", sb.ledger],
    repo.cwd,
    sb.home,
  );
  const out: string[] = [];
  const ports = nodeRoundPorts(ns, { env: sb.env, cwd: repo.cwd, print: (l) => out.push(l) });
  assert.equal(ports.admissionHold("demo", sb.ledger), undefined);
  assert.equal(ports.cap, undefined);
  const rec = nodeRecordPorts(
    {
      path: sb.ledger,
      record: { event: "self-review", repo: "demo", ref: "PR-7", run_id: "s1" },
      now: "2026-12-25T10:00:00+00:00",
      selfLimit: 2,
      aliases: new Map(),
      options: { max_rounds: 3, max_self_passes: 2, stop_on_regression: true },
      adjudicate: false,
      coordinates: { base: null, head: null },
    },
    {
      a: ns,
      repoDir: repo.cwd,
      repo: "demo",
      assets: { map: new Map(), text: "" },
      env: sb.env,
      cwd: repo.cwd,
      print: (l) => out.push(l),
      retry: () => "retry",
    },
  );
  assert.deepEqual(
    [
      rec.admit(),
      rec.shadowMatch({}, true, "review-round"),
      rec.shadowMatch({}, false, "review-round"),
      rec.cap.unresolvedSlot(true),
      rec.cap.unresolvedSlot(false),
    ],
    [undefined, true, false, false, false],
  );
});

void test("unported flags defer silently before any lock, write, gate state, or output", () => {
  const repo = makeRepo("silent-defers");
  const cases: readonly [string, readonly string[]][] = [
    ["adjudicate", ["--ref", "PR-1", "--run-id", "r1", "--result", "clean", "--adjudicate"]],
    [
      "dirty",
      [
        "--ref",
        "PR-2",
        "--run-id",
        "r1",
        "--result",
        "clean",
        "--base",
        repo.base,
        "--head",
        repo.head,
        "--evidence",
        "ev1",
        "--dirty",
      ],
    ],
    [
      "merge-from",
      [
        "--ref",
        "PR-3",
        "--run-id",
        "r1",
        "--result",
        "clean",
        "--base",
        repo.base,
        "--head",
        repo.head,
        "--evidence",
        "ev1",
        "--merge-from",
        repo.head,
      ],
    ],
    ["cap", ["--ref", "PR-4", "--cap"]],
    ["close-and-redesign", ["--ref", "PR-5", "--close-and-redesign"]],
    ["resolves", ["--ref", "PR-6", "--run-id", "r1", "--result", "clean", "--resolves", "r0"]],
    ["idempotency-key", ["--ref", "PR-7", "--self", "--run-id", "s1", "--idempotency-key", "abc"]],
    ["forge-state", ["--ref", "PR-8", "--run-id", "r1", "--forge-state", join(TEMP, "fs.json")]],
    ["land", ["--ref", "PR-9", "--run-id", "r1", "--land", "--adapter", "github"]],
    ["brief", ["--ref", "PR-10", "--brief"]],
    ["text-only", ["--ref", "PR-11", "--text-only"]],
  ];
  for (const [label, argv] of cases) {
    const sb = makeSandbox(`defer-${label}`);
    const ns = parsedNs(
      [...argv, "--repo-dir", repo.cwd, "--ledger", sb.ledger],
      repo.cwd,
      sb.home,
    );
    const snapshot = JSON.stringify(ns);
    const out: string[] = [];
    assert.throws(
      () =>
        runReviewRound(
          ns,
          nodeRoundPorts(ns, { env: sb.env, cwd: repo.cwd, print: (l) => out.push(l) }),
        ),
      Defer,
      label,
    );
    assert.deepEqual(
      [out, JSON.stringify(ns), readFileSync(sb.ledger, "utf8")],
      [[], snapshot, ""],
      label,
    );
    assert.deepEqual(
      [
        existsSync(`${sb.ledger}.reviews.lock.sqlite`),
        existsSync(`${sb.ledger}.write.lock.sqlite`),
        existsSync(`${sb.ledger}.gates.json`),
      ],
      [false, false, false],
      label,
    );
  }
  const dirtyRepo = makeRepo("git-dirty-r1");
  writeFileSync(join(dirtyRepo.cwd, "app.ts"), "export const v = 999;\n");
  const sbDirty = makeSandbox("defer-git-dirty");
  const nsDirty = parsedNs(
    [
      "--ref",
      "PR-12",
      "--run-id",
      "r1",
      "--result",
      "clean",
      "--base",
      dirtyRepo.base,
      "--head",
      dirtyRepo.head2,
      "--evidence",
      "ev1",
      "--repo-dir",
      dirtyRepo.cwd,
      "--ledger",
      sbDirty.ledger,
    ],
    dirtyRepo.cwd,
    sbDirty.home,
  );
  const outDirty: string[] = [];
  assert.throws(
    () =>
      runReviewRound(
        nsDirty,
        nodeRoundPorts(nsDirty, {
          env: sbDirty.env,
          cwd: dirtyRepo.cwd,
          print: (l) => outDirty.push(l),
        }),
      ),
    Defer,
  );
  assert.deepEqual(
    [outDirty, readFileSync(sbDirty.ledger, "utf8"), existsSync(`${sbDirty.ledger}.gates.json`)],
    [[], "", false],
  );
});

void test("runReviewRound with nodeRoundPorts runs supported forms natively and defers --cap", () => {
  const repo = makeRepo("round-native");
  const sb = makeSandbox("round-native", "preferences:\n  runtime:\n    engine: ts\n");
  const ns = parsedNs(
    [
      "--ref",
      "PR-99",
      "--self",
      "--run-id",
      "s1",
      "--repo-dir",
      repo.cwd,
      "--ledger",
      sb.ledger,
      "--now",
      "2026-12-25T10:00:00Z",
    ],
    repo.cwd,
    sb.home,
  );
  const out: string[] = [];
  const rc = runReviewRound(
    ns,
    nodeRoundPorts(ns, { env: sb.env, cwd: repo.cwd, print: (l) => out.push(l) }),
  );
  assert.equal(rc, 0);
  assert.ok(out.join("\n").includes("self-review: 1/2 for PR-99"));
  assert.equal(readRows(sb.ledger).length, 1);
  const sbCap = makeSandbox("round-native-cap", "preferences:\n  runtime:\n    engine: ts\n");
  const capNs = parsedNs(
    ["--ref", "PR-99", "--cap", "--repo-dir", repo.cwd, "--ledger", sbCap.ledger],
    repo.cwd,
    sbCap.home,
  );
  const capOut: string[] = [];
  assert.throws(
    () =>
      runReviewRound(
        capNs,
        nodeRoundPorts(capNs, { env: sbCap.env, cwd: repo.cwd, print: (l) => capOut.push(l) }),
      ),
    Defer,
  );
  assert.deepEqual([capOut, readFileSync(sbCap.ledger, "utf8")], [[], ""]);
});

void test("F1: busy or deferred ledger lock during finish warns instead of throwing Defer after write", async () => {
  const [repo, sb] = [makeRepo("f1-busy-gate"), makeSandbox("f1-busy-gate")];
  const lockPath = `${sb.ledger}.write.lock.sqlite`;
  const ns = parsedNs(
    [
      "--ref",
      "PR-55",
      "--run-id",
      "r1",
      "--result",
      "findings",
      "--base",
      repo.base,
      "--head",
      repo.head,
      "--evidence",
      "ev1",
      "--repo-dir",
      repo.cwd,
      "--ledger",
      sb.ledger,
      "--now",
      "2026-12-25T10:00:00Z",
    ],
    repo.cwd,
    sb.home,
  );
  const out: string[] = [];
  const basePorts = nodeRoundPorts(ns, {
    env: sb.env,
    cwd: repo.cwd,
    print: (l) => out.push(l),
  });
  let rc: number;
  try {
    rc = runReviewRound(ns, {
      ...basePorts,
      finish: (...args) => {
        // Forces ledgerPath() in gate append to throw Deferral after the review-round row is written.
        writeFileSync(`${sb.ledger}.order`, "");
        return basePorts.finish(...args);
      },
    });
  } finally {
    rmSync(`${sb.ledger}.order`, { force: true });
  }
  assert.equal(rc, 0);
  assert.ok(
    out.includes(
      "note: gate telemetry could not be recorded; restore the local ledger and gate index",
    ),
    JSON.stringify(out),
  );
  assert.equal(readRows(sb.ledger).filter((r) => r.event === "review-round").length, 1);

  // Real cross-process SQLite EXCLUSIVE lock held on the ledger lock file.
  const locker = spawn(
    "python3",
    [
      "-c",
      'import sqlite3, sys; c = sqlite3.connect(sys.argv[1]); c.execute("BEGIN EXCLUSIVE"); sys.stdout.write("LOCKED\\n"); sys.stdout.flush(); sys.stdin.read()',
      lockPath,
    ],
    { stdio: ["pipe", "pipe", "pipe"] },
  );
  try {
    await new Promise<void>((resolve, reject) => {
      locker.stdout.once("data", () => resolve());
      locker.once("error", reject);
      locker.once("exit", (code) => reject(new Error(`locker exited ${code}`)));
    });
    const warned: string[] = [];
    const gatePorts = nodeGatePorts(
      sb.ledger,
      { map: new Map(), text: "" },
      sb.env,
      repo.cwd,
      (l) => warned.push(l),
    );
    const gate: Gate = {
      gate: "review-round",
      label: "PR-55",
      repo: () => "demo",
      now: () => ({ stamp: "2026-12-25T10:00:00+00:00", micros: 1_798_192_800_000_000 }),
      inputs: () => new Map([["round", 1]]),
      retryAfter: null,
      grants: new Map(),
    };
    assert.doesNotThrow(() => recordGate(gatePorts, gate, { reason: "continue" }));
    assert.deepEqual(warned, [
      "note: gate telemetry could not be recorded; restore the local ledger and gate index",
    ]);
  } finally {
    locker.stdin.end();
    await new Promise<void>((resolve) => {
      if (locker.exitCode !== null) resolve();
      else locker.once("exit", () => resolve());
    });
  }
});
