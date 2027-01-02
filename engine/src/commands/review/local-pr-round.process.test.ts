// Differential parity tests (`AO_ALLOW_PYTHON=0` vs Python on independent copies) for
// numbered local PR refs (`pr-N` / `PR-N`) in non-`--cap` `review-round` (`round-scope.ts`,
// `round-admission.ts`, `turn-hooks.ts`), plus sibling consumers and negative controls.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";

import { stands } from "../../slice-router/keyed-stands.ts";
import { runReviewRoundCommand } from "./review-round-cli.ts";
import { admitRound } from "./round-admission.ts";
import { asPyRow, rowDigest } from "./round-scope.ts";

const ROOT = resolve(import.meta.dirname, "../../../..");
const ORCH = join(ROOT, "skills/agent-orchestration/scripts/orch.py");
const NOW = "2026-12-25T10:00:00Z";
const DEFAULT_ASSETS = [
  "version: 1",
  "providers:",
  "  codex: { type: codex, models: [gpt-6-2-sol] }",
  "  claude: { type: claude, models: [claude-opus-5-5] }",
  "preferences:",
  "  ledger: { repo_aliases: { old: demo } }",
  "  review: { max_rounds: 3 }",
].join("\n");

const ADJ_JSON = JSON.stringify({
  finding_id: "F1",
  original_class: "security",
  adjudicated_class: "accepted-risk",
  reason_code: "unreachable_guard",
  evidence_ref: "src/app.ts:1",
  note: "Input is validated at the boundary guard.",
});

const ownId = (ref = "pr-1", namespace = "demo") => ({
  version: 1,
  kind: "local",
  namespace,
  local_id: ref,
  external: "unverified",
});

type Row = Readonly<Record<string, unknown>>;
type Commits = { readonly base: string; readonly h1: string; readonly h2: string };
interface Seed extends Commits {
  readonly root: string;
  readonly seedDir: string;
  readonly seedText: string;
}

const makeEnv = (home: string, bin?: string): Record<string, string> => ({
  HOME: home,
  CODEX_HOME: join(home, ".codex"),
  CLAUDE_CONFIG_DIR: join(home, ".claude"),
  PATH: bin === undefined ? (process.env.PATH ?? "") : `${bin}:${process.env.PATH ?? ""}`,
  LANG: "C.UTF-8",
  AO_HOST_ID: "local-pr-round-test",
  AO_LEDGER_INDEX: "0",
  AO_NO_DAEMON: "1",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
});

const kv = (flags: Record<string, string>, extra: readonly string[] = []): string[] => [
  ...Object.entries(flags).flatMap(([k, v]) => [`--${k}`, v]),
  ...extra,
];

function makeSeed(
  t: TestContext,
  rowsFn: (c: Commits) => readonly Row[],
  files: Readonly<Record<string, string>> = {},
): Seed {
  const root = mkdtempSync(join(tmpdir(), "ao-local-pr-round-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const [seedDir, home, work] = [
    join(root, "seed"),
    join(root, "seed/home"),
    join(root, "seed/work"),
  ];
  const cfg = join(home, ".config/agent-orchestration");
  mkdirSync(cfg, { recursive: true });
  mkdirSync(join(work, "src"), { recursive: true });
  const env = makeEnv(home);
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: work, env, encoding: "utf8" }).trim();
  const cmt = ["-c", "user.name=T", "-c", "user.email=t@example.invalid", "commit", "-qm"];
  git("init", "-q", "-b", "main");
  git("remote", "add", "origin", "https://github.com/example/demo.git");
  writeFileSync(join(work, "AGENTS.md"), "## Orchestration\n- Repo-name: demo\n");
  writeFileSync(join(work, "src/app.ts"), "export const v = 0;\n");
  git("add", ".");
  git(...cmt, "base");
  const base = git("rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/main", base);
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  writeFileSync(join(work, "src/app.ts"), "export const v = 1;\n");
  git("add", ".");
  git(...cmt, "c1");
  const h1 = git("rev-parse", "HEAD");
  writeFileSync(join(work, "src/app.ts"), "export const v = 2;\n");
  git("add", ".");
  git(...cmt, "c2");
  const h2 = git("rev-parse", "HEAD");
  writeFileSync(join(cfg, "assets.yaml"), `${DEFAULT_ASSETS}\n`);
  const seedText = rowsFn({ base, h1, h2 })
    .map((r) => `${JSON.stringify(r)}\n`)
    .join("");
  writeFileSync(join(cfg, "ledger.jsonl"), seedText);
  for (const [rel, body] of Object.entries(files)) writeFileSync(join(work, rel), body);
  return { root, seedDir, base, h1, h2, seedText };
}

function normRow(line: string, stripPaths: boolean): string {
  const row = JSON.parse(line) as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(row).sort()) {
    if (key === "idempotency_key" || key === "cycle") out[key] = "<KEY>";
    else if (stripPaths && key === "paths") continue;
    else out[key] = row[key];
  }
  return JSON.stringify(out);
}

const stripLineage = (stderr: string): string =>
  stderr
    .split("\n")
    .filter((line) => !line.startsWith("lineage: "))
    .join("\n");

function copySide(seed: Seed, name: string) {
  const dir = join(seed.root, name);
  cpSync(seed.seedDir, dir, { recursive: true });
  const [home, work] = [join(dir, "home"), join(dir, "work")];
  const cfg = join(home, ".config/agent-orchestration");
  return {
    dir,
    home,
    work,
    assets: join(cfg, "assets.yaml"),
    ledger: join(cfg, "ledger.jsonl"),
    env: makeEnv(home),
  };
}

function runPy(side: ReturnType<typeof copySide>, cmd: string, args: readonly string[]) {
  const res = spawnSync("python3", ["-IB", ORCH, cmd, ...args], {
    cwd: side.work,
    env: side.env,
    encoding: "utf8",
  });
  return { rc: res.status ?? 1, stdout: res.stdout, stderr: res.stderr };
}

const r1Row = (c: Pick<Commits, "base" | "h1">, extra: Row = {}): Row => ({
  event: "review-round",
  role: "reviewer",
  repo: "demo",
  ref: "pr-1",
  run_id: "r1",
  result: "findings",
  finding_classes: { security: 1 },
  risk: "high",
  dirty: false,
  base: c.base,
  head: c.h1,
  evidence: ["ev"],
  ref_identity: ownId("pr-1"),
  ts: NOW,
  ...extra,
});

const r2Clean = (c: Commits, extra: Record<string, string> = {}, tail: readonly string[] = []) =>
  kv(
    {
      ref: "pr-1",
      "run-id": "r2",
      base: c.base,
      head: c.h2,
      result: "clean",
      evidence: "ev",
      ...extra,
    },
    tail,
  );

const r2Delta = (c: Commits, extra: Record<string, string> = {}, tail: readonly string[] = []) =>
  r2Clean(
    c,
    {
      "delta-from": c.h1,
      resolves: "r1",
      reviewer: "claude:claude-opus-5-5@high",
      implementer: "gpt-6-2-sol",
      ...extra,
    },
    tail,
  );

const readRows = (file: string, stripPaths: boolean) =>
  readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((l) => normRow(l, stripPaths));

const runTs = (side: ReturnType<typeof copySide>, args: readonly string[], bin?: string) =>
  runReviewRoundCommand(args, {
    cwd: side.work,
    env: { ...(bin === undefined ? side.env : makeEnv(side.home, bin)), AO_ALLOW_PYTHON: "0" },
  });

function assertParity(
  t: TestContext,
  opts: {
    rows: (c: Commits) => readonly Row[];
    args: (c: Commits & { work: string }) => readonly string[];
    files?: Readonly<Record<string, string>>;
    stripFindingsDiff?: boolean;
  },
) {
  const seed = makeSeed(t, opts.rows, opts.files);
  const [pySide, tsSide] = [copySide(seed, "py"), copySide(seed, "ts")];
  const argvFor = (s: ReturnType<typeof copySide>) => [
    ...opts.args({ base: seed.base, h1: seed.h1, h2: seed.h2, work: s.work }),
    ...kv({ "repo-dir": s.work, assets: s.assets, ledger: s.ledger, now: NOW }),
  ];
  const [py, ts] = [runPy(pySide, "review-round", argvFor(pySide)), runTs(tsSide, argvFor(tsSide))];
  assert.equal(ts.status, "handled", JSON.stringify({ py, ts }));
  assert.equal(ts.exitCode, py.rc, JSON.stringify({ py, ts }));
  assert.equal(ts.stdout.replaceAll(tsSide.dir, "<D>"), py.stdout.replaceAll(pySide.dir, "<D>"));
  assert.equal(opts.stripFindingsDiff === true ? stripLineage(ts.stderr) : ts.stderr, py.stderr);
  const stripPaths = opts.stripFindingsDiff === true;
  const [pyRows, tsRows] = [
    readRows(pySide.ledger, stripPaths),
    readRows(tsSide.ledger, stripPaths),
  ];
  assert.deepEqual(tsRows, pyRows);
  return { py, ts, tsRows };
}

void test("r2 with --delta-from and --resolves matches Python across both crossing directions and land-check", (t) => {
  for (const r1Engine of ["python", "ts"] as const) {
    const seed = makeSeed(t, () => []);
    const [crossed, twin] = [
      copySide(seed, `crossed-${r1Engine}`),
      copySide(seed, `twin-${r1Engine}`),
    ];
    const common = (s: ReturnType<typeof copySide>) =>
      kv({ "repo-dir": s.work, assets: s.assets, ledger: s.ledger, now: NOW });
    const r1 = (s: ReturnType<typeof copySide>) => [
      ...kv({
        ref: "pr-1",
        "run-id": "r1",
        base: seed.base,
        head: seed.h1,
        risk: "high",
        result: "findings",
        "finding-class": "security=1",
        reviewer: "claude:claude-opus-5-5@high",
        implementer: "gpt-6-2-sol",
        evidence: "unit:passed",
      }),
      ...common(s),
    ];
    const r2 = (s: ReturnType<typeof copySide>) => [
      ...r2Delta(seed, { evidence: "unit:passed" }),
      ...common(s),
    ];
    const lc = (s: ReturnType<typeof copySide>) =>
      kv({
        ref: "pr-1",
        risk: "high",
        base: seed.base,
        head: seed.h2,
        available: "claude:claude-opus-5-5,codex:gpt-6-2-sol",
        repo: s.work,
        assets: s.assets,
        ledger: s.ledger,
        now: NOW,
      });
    if (r1Engine === "ts") {
      // #3391: fresh unverified `pr-1` in a GitHub-backed checkout holds before writing.
      const argv = r1(crossed);
      const r1Ts = runTs(crossed, argv);
      assert.equal(r1Ts.status, "handled");
      assert.deepEqual([r1Ts.exitCode, r1Ts.stderr], [3, ""]);
      assert.equal(
        r1Ts.stdout,
        "action: hold review-round; pr-1 names no verified repository, so no later command could match its review rows; " +
          "nothing was written; use github.com/example/demo#1 in select, dispatch-check and land-check too; " +
          `run orch.py review-round --ref 'github.com/example/demo#1' ${argv.slice(2).join(" ")}\n`,
      );
      assert.equal(readFileSync(crossed.ledger, "utf8"), "");
      continue;
    }
    assert.equal(runPy(twin, "review-round", r1(twin)).rc, 0);
    assert.equal(runPy(crossed, "review-round", r1(crossed)).rc, 0);
    const [r2Py, r2Ts] = [runPy(twin, "review-round", r2(twin)), runTs(crossed, r2(crossed))];
    assert.equal(r2Py.rc, 0, r2Py.stdout);
    assert.equal(r2Ts.status, "handled", JSON.stringify(r2Ts));
    assert.equal(r2Ts.exitCode, 0);
    assert.equal(r2Ts.stdout, r2Py.stdout);
    assert.equal(r2Ts.stderr, r2Py.stderr);
    assert.deepEqual(readRows(crossed.ledger, false), readRows(twin.ledger, false));
    const [lcCrossed, lcTwin] = [
      runPy(crossed, "land-check", lc(crossed)),
      runPy(twin, "land-check", lc(twin)),
    ];
    assert.equal(lcCrossed.rc, lcTwin.rc);
    assert.equal(
      lcCrossed.stdout.replaceAll(crossed.dir, "<D>"),
      lcTwin.stdout.replaceAll(twin.dir, "<D>"),
    );
  }
});

void test("r2 --adjudicate hold and success both match Python byte-for-byte on pr-1", (t) => {
  const held = assertParity(t, {
    rows: (c) => [r1Row(c)],
    args: (c) => r2Delta(c, { evidence: "unit:passed" }, ["--adjudicate", ADJ_JSON]),
  });
  assert.equal(held.py.rc, 1, held.py.stdout);
  assert.ok(held.py.stdout.includes("use a fresh --from-report with ITEMS:"), held.py.stdout);

  const ok = assertParity(t, {
    rows: (c) => [r1Row(c)],
    files: { "r2.md": "VERDICT: findings\nFINDINGS: security=1\nITEMS: F1:security:real\n" },
    stripFindingsDiff: true,
    args: (c) =>
      kv(
        {
          ref: "pr-1",
          "run-id": "r2",
          base: c.base,
          head: c.h2,
          "delta-from": c.h1,
          "from-report": join(c.work, "r2.md"),
          reviewer: "claude:claude-opus-5-5@high",
          implementer: "gpt-6-2-sol",
          evidence: "unit:passed",
        },
        ["--adjudicate", ADJ_JSON],
      ),
  });
  assert.equal(ok.py.rc, 0, ok.py.stdout);
  assert.ok(ok.tsRows.some((r) => r.includes('"ReviewFindingAdjudicated"')));
});

void test("author reader parity: enforces implementer hold and skips runless select rows", (t) => {
  const blocked = assertParity(t, {
    rows: (c) => [
      {
        event: "self-review",
        role: "implementer",
        repo: "demo",
        ref: "pr-1",
        run_id: "r2",
        ref_identity: ownId(),
        ts: NOW,
      },
      r1Row(c),
    ],
    args: (c) => r2Clean(c, { "delta-from": c.h1, resolves: "r1" }),
  });
  assert.equal(blocked.py.rc, 1, blocked.py.stdout);
  assert.ok(blocked.py.stdout.includes("cannot record --resolves"), blocked.py.stdout);

  const runless = assertParity(t, {
    rows: (c) => [
      {
        event: "select",
        role: "implementer",
        repo: "demo",
        ref: "pr-1",
        ref_identity: ownId(),
        ts: NOW,
      },
      r1Row(c),
    ],
    args: (c) => r2Delta(c),
  });
  assert.equal(runless.py.rc, 0, runless.py.stdout);
  const lastRow = runless.tsRows.at(-1) ?? "";
  assert.equal(lastRow.includes('"reader":"author"'), false);
});

void test("prior implementation, review-cap, moved conflict, and local plan overlap match Python", (t) => {
  assertParity(t, {
    rows: (c) => [
      {
        event: "implementation",
        repo: "demo",
        ref: "pr-1",
        run_id: "i1",
        base: c.base,
        head: c.h1,
        ref_identity: ownId(),
        ts: NOW,
      },
      r1Row(c),
    ],
    args: (c) => r2Clean(c, { "delta-from": c.h1, resolves: "r1" }),
  });

  assertParity(t, {
    rows: (c) => [
      {
        event: "review-cap",
        repo: "demo",
        ref: "PR-7",
        decision: "final-review",
        worker_run: "w1",
        base: c.base,
        head: c.h1,
        ref_identity: ownId("PR-7"),
        ts: NOW,
      },
    ],
    args: (c) =>
      kv({
        ref: "PR-7",
        "run-id": "w1",
        base: c.base,
        head: c.h1,
        result: "clean",
        evidence: "ev",
      }),
  });

  const moved = assertParity(t, {
    rows: (c) => [r1Row(c)],
    args: (c) => r2Clean(c, { "run-id": "r1" }),
  });
  assert.equal(moved.py.rc, 1, moved.py.stdout);

  const planId = { version: 1, kind: "local", namespace: "demo", local_id: "plan-x" };
  const held = assertParity(t, {
    rows: (c) => [
      {
        event: "implementation",
        repo: "demo",
        ref: "plan-x",
        run_id: "i1",
        base: c.base,
        head: c.h1,
        ref_identity: planId,
        ts: NOW,
      },
      {
        event: "review-round",
        repo: "demo",
        ref: "plan-x",
        run_id: "p1",
        result: "clean",
        base: c.base,
        head: c.h1,
        ref_identity: planId,
        ts: NOW,
      },
      r1Row(c),
    ],
    args: (c) => r2Clean(c),
  });
  assert.equal(held.py.rc, 3, held.py.stdout);
  assert.ok(held.py.stdout.includes("local plan plan-x overlaps"), held.py.stdout);
});

void test("sibling consumers: keyed-stands admits review-round, defers dispatch-check and launch-review", (t) => {
  const seed = makeSeed(t, (c) => [r1Row(c)]);
  const side = copySide(seed, "sib");
  const baseNs = {
    ref: "pr-1",
    repo_dir: side.work,
    assets: side.assets,
    ledger: side.ledger,
    now: NOW,
  };
  assert.equal(
    stands("review-round", { ...baseNs, cmd: "review-round" }, { cwd: side.work, env: side.env }),
    true,
  );
  const isUnported = (err: unknown) =>
    err instanceof Error && err.message.includes("unported review history");
  assert.throws(
    () =>
      stands(
        "dispatch-check",
        { ...baseNs, cmd: "dispatch-check" },
        { cwd: side.work, env: side.env },
      ),
    isUnported,
  );
  assert.throws(() => admitRound({ ...baseNs, brief: true }, side.work, side.env), isUnported);
  assert.throws(
    () =>
      admitRound(
        { ...baseNs, cmd: "review-round", selection: "sel-1" },
        side.work,
        side.env,
      ).admissionHold("demo"),
    isUnported,
  );
});

void test("negative controls defer before writes and before git spawns", (t) => {
  type NegCase = readonly [
    string,
    (c: Commits) => readonly Row[],
    (c: Commits) => readonly string[],
    string,
  ];
  const r1Only = (label: string, patch: Row, reason: string): NegCase => [
    label,
    (c) => [r1Row(c, patch)],
    r2Clean,
    reason,
  ];
  const modeCase = (
    label: string,
    args: (c: Commits) => readonly string[],
    reason: string,
  ): NegCase => [label, (c) => [r1Row(c)], args, reason];
  const [H, M, L] = [
    "unported review history",
    "mixed review ref spellings",
    "local ref collision",
  ];
  const cases: readonly NegCase[] = [
    r1Only("legacy row without ref_identity", { ref_identity: undefined }, H),
    r1Only("aliased repo and namespace", { repo: "old", ref_identity: ownId("pr-1", "old") }, H),
    r1Only("aliased repo with canonical namespace", { repo: "old", ref_identity: ownId() }, H),
    r1Only("cross-project row", { repo: "other", ref_identity: ownId("pr-1", "other") }, H),
    r1Only("mixed spelling PR-1 vs pr-1", { ref: "PR-1", ref_identity: ownId("PR-1") }, M),
    r1Only("mixed spelling #1 vs pr-1", { ref: "#1", ref_identity: undefined }, M),
    r1Only(
      "bad ref_identity missing external",
      { ref_identity: { version: 1, kind: "local", namespace: "demo", local_id: "pr-1" } },
      L,
    ),
    r1Only("bad ref_identity foreign namespace", { ref_identity: ownId("pr-1", "other") }, L),
    r1Only("null ref_identity", { ref_identity: null }, L),
    modeCase("--self mode", () => ["--ref", "pr-1", "--self", "--run-id", "s2"], L),
    modeCase("--brief mode", () => ["--ref", "pr-1", "--brief"], H),
    modeCase("--land mode", (c) => r2Clean(c, { risk: "low" }, ["--land"]), H),
    modeCase("padded ref", (c) => r2Clean(c, { ref: " pr-1 " }), H),
    [
      "cross-label parent pointer",
      (c) => {
        const first = r1Row(c);
        return [
          first,
          {
            event: "review-round",
            repo: "demo",
            ref: "unrelated",
            run_id: "u1",
            result: "clean",
            parent_row_id: rowDigest(asPyRow(first)),
            ts: NOW,
          },
        ];
      },
      r2Clean,
      H,
    ],
  ];
  const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  for (const [label, rows, args, reason] of cases) {
    const seed = makeSeed(t, rows);
    const side = copySide(seed, "neg");
    const [bin, gitLog] = [join(side.dir, "bin"), join(side.dir, "git.log")];
    mkdirSync(bin, { recursive: true });
    writeFileSync(gitLog, "");
    writeFileSync(
      join(bin, "git"),
      `#!/bin/sh\nprintf '%s\\n' "$*" >> "${gitLog}"\nexec "${realGit}" "$@"\n`,
      { mode: 0o700 },
    );
    const argv = [
      ...args({ base: seed.base, h1: seed.h1, h2: seed.h2 }),
      ...kv({ "repo-dir": side.work, assets: side.assets, ledger: side.ledger, now: NOW }),
    ];
    const ts = runTs(side, argv, bin);
    assert.deepEqual(ts, { status: "defer", reason }, label);
    assert.equal(readFileSync(side.ledger, "utf8"), seed.seedText, label);
    assert.equal(readFileSync(gitLog, "utf8"), "", `${label}: unexpected git spawn`);
  }
});

void test("concurrent writer appending a legacy PR row at the lock fails recheck cleanly", (t) => {
  const seed = makeSeed(t, (c) => [r1Row(c)]);
  const side = copySide(seed, "race");
  const admission = admitRound(
    {
      cmd: "review-round",
      ref: "pr-1",
      repo_dir: side.work,
      assets: side.assets,
      ledger: side.ledger,
      now: NOW,
    },
    side.work,
    side.env,
  );
  assert.equal(admission.admissionHold("demo"), undefined);
  const legacy = JSON.stringify({ ...r1Row(seed), run_id: "r-race", ref_identity: undefined });
  assert.throws(
    () =>
      admission.prepare(
        "demo",
        [
          { segment: side.ledger, number: 1, pos: 0, text: seed.seedText.trim() },
          { segment: side.ledger, number: 2, pos: 1, text: legacy },
        ],
        () => true,
      ),
    (err: unknown) => err instanceof Error && err.message.includes("review inputs changed"),
  );
});
