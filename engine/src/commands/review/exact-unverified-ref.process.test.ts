// Differential parity tests (`AO_ALLOW_PYTHON=0` vs Python on independent copies) for
// exact-spelling unverified-request `review-round` history (#618 R4a).
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";

import { shellQuote } from "../../commands-dispatch/pycompat.ts";
import { runReviewRoundCommand } from "./review-round-cli.ts";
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

const prId = (itemId = "42", repoPath = "example/demo") => ({
  version: 1,
  kind: "pr",
  authority: "github.com",
  repo_path: repoPath,
  item_id: itemId,
  proof: { fetch: `github.com/${repoPath}` },
});

const unvId = (claim: string, itemId: string, itemKind = "unknown") => ({
  version: 1,
  kind: "unverified",
  item_kind: itemKind,
  item_id: itemId,
  claim,
});

type Row = Readonly<Record<string, unknown>>;
type Commits = { readonly base: string; readonly h1: string; readonly h2: string };
interface Seed extends Commits {
  readonly root: string;
  readonly seedDir: string;
  readonly seedText: string;
}

const makeEnv = (home: string): Record<string, string> => ({
  HOME: home,
  CODEX_HOME: join(home, ".codex"),
  CLAUDE_CONFIG_DIR: join(home, ".claude"),
  PATH: process.env.PATH ?? "",
  LANG: "C.UTF-8",
  AO_HOST_ID: "exact-unverified-ref-test",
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
  assetsText = DEFAULT_ASSETS,
): Seed {
  const root = mkdtempSync(join(tmpdir(), "ao-exact-unv-ref-"));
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
  writeFileSync(join(cfg, "assets.yaml"), `${assetsText}\n`);
  const seedText = rowsFn({ base, h1, h2 })
    .map((r) => `${JSON.stringify(r)}\n`)
    .join("");
  writeFileSync(join(cfg, "ledger.jsonl"), seedText);
  return { root, seedDir, base, h1, h2, seedText };
}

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

function normRow(line: string): string {
  const row = JSON.parse(line) as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(row).sort())
    out[key] = key === "idempotency_key" || key === "cycle" ? "<KEY>" : row[key];
  return JSON.stringify(out);
}

const readRows = (file: string) =>
  readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map(normRow);

function runPy(side: ReturnType<typeof copySide>, args: readonly string[]) {
  const res = spawnSync("python3", ["-IB", ORCH, "review-round", ...args], {
    cwd: side.work,
    env: { ...side.env, _AO_HANDED_OFF: "1" },
    encoding: "utf8",
  });
  return { rc: res.status ?? 1, stdout: res.stdout, stderr: res.stderr };
}

const runTs = (side: ReturnType<typeof copySide>, args: readonly string[]) =>
  runReviewRoundCommand(args, {
    cwd: side.work,
    env: { ...side.env, AO_ALLOW_PYTHON: "0" },
  });

const priorRound = (c: Pick<Commits, "base" | "h1">, ref: string, extra: Row = {}): Row => ({
  event: "review-round",
  role: "reviewer",
  repo: "demo",
  ref,
  run_id: "r1",
  result: "findings",
  finding_classes: { security: 1 },
  risk: "high",
  dirty: false,
  base: c.base,
  head: c.h1,
  evidence: ["ev"],
  ts: NOW,
  ...extra,
});

const cleanArgs = (
  c: Commits,
  ref: string,
  extra: Record<string, string> = {},
  tail: readonly string[] = [],
) =>
  kv(
    {
      ref,
      "run-id": "r2",
      base: c.base,
      head: c.h2,
      result: "clean",
      evidence: "ev",
      ...extra,
    },
    tail,
  );

const sideArgv = (s: ReturnType<typeof copySide>, args: readonly string[]) => [
  ...args,
  ...kv({ "repo-dir": s.work, assets: s.assets, ledger: s.ledger, now: NOW }),
];
const deltaArgs = (c: Commits, ref: string) =>
  cleanArgs(c, ref, {
    "delta-from": c.h1,
    resolves: "r1",
    reviewer: "claude:claude-opus-5-5@high",
    implementer: "gpt-6-2-sol",
  });
const assertHasShadow = (rows: readonly string[], label: string) => {
  const last = JSON.parse(rows.at(-1) ?? "{}") as Record<string, unknown>;
  assert.ok(Array.isArray(last.ref_shadow) && last.ref_shadow.length > 0, label);
};

function assertParity(
  t: TestContext,
  label: string,
  rows: (c: Commits) => readonly Row[],
  args: (c: Commits) => readonly string[],
) {
  const seed = makeSeed(t, rows);
  const [pySide, tsSide] = [copySide(seed, "py"), copySide(seed, "ts")];
  const [py, ts] = [
    runPy(pySide, sideArgv(pySide, args(seed))),
    runTs(tsSide, sideArgv(tsSide, args(seed))),
  ];
  assert.equal(ts.status, "handled", `${label}: ${JSON.stringify({ py, ts })}`);
  assert.equal(ts.exitCode, py.rc, `${label}: ${JSON.stringify({ py, ts })}`);
  assert.equal(
    ts.stdout.replaceAll(tsSide.dir, "<D>"),
    py.stdout.replaceAll(pySide.dir, "<D>"),
    label,
  );
  assert.equal(ts.stderr, py.stderr, label);
  const [pyRows, tsRows] = [readRows(pySide.ledger), readRows(tsSide.ledger)];
  assert.deepEqual(tsRows, pyRows, label);
  return { py, ts, tsRows };
}

function assertShortRefHold(
  t: TestContext,
  label: string,
  rows: (c: Commits) => readonly Row[],
  args: (c: Commits, ref: string) => readonly string[],
  repairRef: string,
) {
  const seed = makeSeed(t, rows);
  const [pySide, tsSide, rPySide] = [
    copySide(seed, "py"),
    copySide(seed, "ts"),
    copySide(seed, "repair-py"),
  ];
  const py = runPy(pySide, sideArgv(pySide, args(seed, "short-hyphen#42")));
  assert.deepEqual([py.rc, py.stderr], [0, ""], `${label} py: ${py.stdout}`);
  const pyRows = readRows(pySide.ledger);
  assert.equal(pyRows.length, readRows(tsSide.ledger).length + 1, label);
  // D-3391-review-round-short-ref: no prior unverified review-round/review-cap row -> hold pre-write.
  const tsArgv = sideArgv(tsSide, args(seed, "short-hyphen#42"));
  const beforeFiles = readdirSync(dirname(tsSide.ledger)).sort();
  const ts = runTs(tsSide, tsArgv);
  const tail = (pr: boolean) =>
    tsArgv
      .slice(2)
      .map((a, i, arr) => (pr && arr[i - 1] === "--repo-dir" ? '"${CHECKOUT:?}"' : shellQuote(a)))
      .join(" ");
  const expectedHold =
    "action: hold review-round; 'short-hyphen#42' names no verified repository, so no later command could match its review rows; " +
    `nothing was written; no fetch remote of ${shellQuote(tsSide.work)} names short-hyphen; ` +
    "use the --ref you run with in select, dispatch-check and land-check too; " +
    `for local work without a pull request run orch.py review-round --ref short-hyphen-42 ${tail(false)} or, ` +
    "for a pull request set CHECKOUT to a checkout with its fetch remote and FULL_REF to its URL or " +
    `github.com/OWNER/REPO#42, then run orch.py review-round --ref "\${FULL_REF:?}" ${tail(true)}\n`;
  assert.equal(ts.status, "handled", `${label}: ${JSON.stringify(ts)}`);
  assert.deepEqual([ts.exitCode, ts.stderr, ts.stdout], [3, "", expectedHold], label);
  assert.equal(readFileSync(tsSide.ledger, "utf8"), seed.seedText, `${label}: zero ledger writes`);
  assert.deepEqual(readdirSync(dirname(tsSide.ledger)).sort(), beforeFiles, `${label}: zero files`);
  // Execute the printed PR repair command (`CHECKOUT=<work>`, `FULL_REF=<repairRef>`).
  const [repairTs, repairPy] = [
    runTs(tsSide, sideArgv(tsSide, args(seed, repairRef))),
    runPy(rPySide, sideArgv(rPySide, args(seed, repairRef))),
  ];
  assert.deepEqual([repairPy.rc, repairPy.stderr], [0, ""], `${label} repair py`);
  assert.equal(repairTs.status, "handled", `${label} repair ts: ${JSON.stringify(repairTs)}`);
  assert.deepEqual([repairTs.exitCode, repairTs.stderr], [0, ""], label);
  assert.equal(
    repairTs.stdout.replaceAll(tsSide.dir, "<D>"),
    repairPy.stdout.replaceAll(rPySide.dir, "<D>"),
    `${label} repair stdout`,
  );
  const repairRows = readRows(tsSide.ledger);
  assert.deepEqual(repairRows, readRows(rPySide.ledger), `${label} repair rows`);
  return { seed, py, pyRows, tsSide, repairTs, repairRows };
}

void test("short-hyphen#N exact-ref priors (pr, unverified, pr+unverified, pr+unverified+none) match Python", (t) => {
  const [ref, canon] = ["short-hyphen#42", "github.com/example/demo#42"];
  const parityCases: readonly (readonly [string, (c: Commits) => readonly Row[]])[] = [
    ["only unverified", (c) => [priorRound(c, ref, { ref_identity: unvId("short-hyphen", "42") })]],
    [
      "pr + unverified",
      (c) => [
        priorRound(c, ref, { run_id: "r0", ref_identity: prId("42") }),
        priorRound(c, ref, { run_id: "r1", ref_identity: unvId("short-hyphen", "42") }),
      ],
    ],
    [
      "pr + unverified + legacy(none)",
      (c) => [
        { event: "self-review", role: "implementer", repo: "demo", ref, run_id: "s0", ts: NOW },
        priorRound(c, ref, { run_id: "r0", ref_identity: prId("42") }),
        priorRound(c, ref, { run_id: "r1", ref_identity: unvId("short-hyphen", "42") }),
      ],
    ],
    [
      "aliased repo unverified",
      (c) => [priorRound(c, ref, { repo: "old", ref_identity: unvId("short-hyphen", "42") })],
    ],
  ];
  for (const [label, rows] of parityCases) {
    const res = assertParity(t, label, rows, (c) => deltaArgs(c, ref));
    assert.equal(res.py.rc, 0, `${label}: ${res.py.stdout}`);
    assert.ok(
      res.ts.stdout.includes(`advisory: ${ref} (checkout) current=same shadow=unresolved`),
      `${label}: ${res.ts.stdout}`,
    );
    assertHasShadow(res.tsRows, label);
  }
  const heldPrCases: readonly (readonly [string, (c: Commits) => readonly Row[]])[] = [
    ["only pr exact-ref", (c) => [priorRound(c, ref, { ref_identity: prId("42") })]],
    ["aliased repo pr", (c) => [priorRound(c, ref, { repo: "old", ref_identity: prId("42") })]],
  ];
  for (const [label, rows] of heldPrCases) {
    const res = assertShortRefHold(t, label, rows, deltaArgs, canon);
    assert.ok(
      res.py.stdout.includes(`advisory: ${ref} (checkout) current=same shadow=unresolved`) &&
        res.py.stdout.includes(`round: 2/3 for ${ref}`),
      `${label} py: ${res.py.stdout}`,
    );
    assertHasShadow(res.pyRows, label);
    assert.ok(
      res.repairTs.stdout.includes(`advisory: ${canon} (checkout) current=distinct shadow=same`) &&
        res.repairTs.stdout.includes(`round: 2/3 for ${canon}`) &&
        res.repairTs.stdout.includes("resolved findings: r1"),
      `${label} repair: ${res.repairTs.stdout}`,
    );
  }
});

void test("other unverified forms (#N, short-hyphen#N, #<non-numeric-dash>, bare N) match Python", (t) => {
  const forms: readonly (readonly [string, Row])[] = [
    ["#42", unvId("", "42")],
    ["short-hyphen#9", unvId("short-hyphen", "9")],
    ["#non-numeric-dash", unvId("", "")],
    ["42", unvId("", "42")],
  ];
  for (const [ref, id] of forms) {
    for (const [kind, extra] of [
      ["unverified", { ref_identity: id }],
      ["legacy(none)", {}],
    ] as const) {
      const label = `${ref} (${kind})`;
      const res = assertParity(
        t,
        label,
        (c) => [priorRound(c, ref, extra)],
        (c) => deltaArgs(c, ref),
      );
      assert.equal(res.py.rc, 0, `${label}: ${res.py.stdout}`);
      assert.ok(
        res.ts.stdout.includes(`advisory: ${ref} (`) &&
          res.ts.stdout.includes("current=same shadow=unresolved"),
        `${label}: ${res.ts.stdout}`,
      );
      assertHasShadow(res.tsRows, label);
    }
  }
});

void test("same-range second round on unverified ref charges round 2/3 identically to Python", (t) => {
  const seedRow = (c: Commits, ref: string, id: Row): readonly Row[] => [
    priorRound(c, ref, {
      result: "clean",
      finding_classes: undefined,
      risk: undefined,
      charge_v1: 1,
      patch_id: "same-patch-id",
      ref_identity: id,
    }),
  ];
  for (const [ref, id] of [
    ["short-hyphen#42", unvId("short-hyphen", "42")],
    ["FORGE.example-team-sub-example#7", unvId("FORGE.example-team-sub-example", "7")],
  ] as const) {
    const res = assertParity(
      t,
      `same-range ${ref}`,
      (c) => seedRow(c, ref, id),
      (c) => cleanArgs(c, ref, { head: c.h1 }),
    );
    assert.equal(res.py.rc, 0, res.py.stdout);
    assert.ok(res.ts.stdout.includes(`round: 2/3 for ${ref}`), res.ts.stdout);
  }
  const canon = "github.com/example/demo#42";
  const held = assertShortRefHold(
    t,
    "same-range short-hyphen#42 (pr prior)",
    (c) => seedRow(c, "short-hyphen#42", prId("42")),
    (c, useRef) => cleanArgs(c, useRef, { head: c.h1 }),
    canon,
  );
  assert.ok(held.py.stdout.includes("round: 2/3 for short-hyphen#42"), held.py.stdout);
  assert.equal((JSON.parse(held.pyRows.at(-1) ?? "{}") as Row).charge_v1, 1);
  // r1 is NOT lost: r2 preserves the same verified patch (charge_v1: 0, preserved_from), and r3 on a new head reports 2/3, matching Python.
  assert.ok(
    held.repairTs.stdout.includes(`advisory: ${canon} (checkout) current=distinct shadow=same`) &&
      held.repairTs.stdout.includes(`round: 1/3 for ${canon}`),
    held.repairTs.stdout,
  );
  const repairLast = JSON.parse(held.repairRows.at(-1) ?? "{}") as Row;
  assert.deepEqual([repairLast.charge_v1, repairLast.preserved_from], [0, "same-patch-id"]);
  const nextTs = runTs(
    held.tsSide,
    sideArgv(held.tsSide, cleanArgs(held.seed, canon, { "run-id": "r3", head: held.seed.h2 })),
  );
  assert.equal(nextTs.status, "handled");
  assert.deepEqual([nextTs.exitCode, nextTs.stderr], [0, ""]);
  assert.ok(nextTs.stdout.includes(`round: 2/3 for ${canon}`), nextTs.stdout);
});

void test("local plan overlap with short-hyphen#N still holds identically to Python", (t) => {
  const ref = "short-hyphen#42";
  const planId = { version: 1, kind: "local", namespace: "demo", local_id: "plan-x" };
  const res = assertParity(
    t,
    "plan overlap",
    (c) => [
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
      priorRound(c, ref, { ref_identity: prId("42") }),
    ],
    (c) => cleanArgs(c, ref),
  );
  assert.equal(res.py.rc, 3, res.py.stdout);
  assert.ok(res.py.stdout.includes("local plan plan-x overlaps"), res.py.stdout);
});

void test("mandatory negative controls defer with zero writes", (t) => {
  const ref = "short-hyphen#42";
  const longRef = `${"a".repeat(61)}#42`;
  type NegCase = readonly [
    string,
    (c: Commits) => readonly Row[],
    (c: Commits) => readonly string[],
    string?,
  ];
  const cases: readonly NegCase[] = [
    [
      "extra same_ref_str=False prior (github.com/example/demo#42)",
      (c) => [
        priorRound(c, ref, { run_id: "r0", ref_identity: prId("42") }),
        priorRound(c, ref, { run_id: "r1", ref_identity: unvId("short-hyphen", "42") }),
        { event: "self-review", role: "implementer", repo: "demo", ref, run_id: "s0", ts: NOW },
        priorRound(c, "github.com/example/demo#42", { run_id: "r9", ref_identity: prId("42") }),
      ],
      (c) => cleanArgs(c, ref),
    ],
    [
      "extra same_ref_str=False prior (other-slug#42)",
      (c) => [
        priorRound(c, ref, { run_id: "r0", ref_identity: prId("42") }),
        priorRound(c, "other-slug#42", { run_id: "r1", ref_identity: unvId("other-slug", "42") }),
      ],
      (c) => cleanArgs(c, ref),
    ],
    [
      "#42 with extra PR-42 prior",
      (c) => [
        priorRound(c, "#42", { run_id: "r0", ref_identity: unvId("", "42") }),
        priorRound(c, "PR-42", { run_id: "r1" }),
      ],
      (c) => cleanArgs(c, "#42"),
    ],
    [
      "prefix-only / e.hit[1] / denial_only (64-char truncated ref)",
      (c) => [priorRound(c, longRef, { ref_identity: unvId("a".repeat(61), "42") })],
      (c) => cleanArgs(c, longRef),
    ],
    [
      "routeBad / malformed ref_identity (pr with issues route)",
      (c) => [
        priorRound(c, ref, {
          ref_identity: {
            version: 1,
            kind: "pr",
            authority: "github.com",
            repo_path: "example/demo",
            item_id: "42",
            proof: { fetch: "github.com/example/demo", route: "issues" },
          },
        }),
      ],
      (c) => cleanArgs(c, ref),
    ],
    [
      "contradictory item_id in ref_identity",
      (c) => [priorRound(c, ref, { ref_identity: prId("99") })],
      (c) => cleanArgs(c, ref),
    ],
    [
      "isLocalClash (local_id differs with same cleaned label)",
      (c) => [
        priorRound(c, "http:-foo", {
          ref_identity: {
            version: 1,
            kind: "local",
            namespace: "demo",
            local_id: "http:-foo ",
          },
        }),
      ],
      (c) => cleanArgs(c, "http:-foo"),
    ],
    [
      "label_conflict (cross-project row sharing commit with checkout)",
      (c) => [
        priorRound(c, ref, { ref_identity: prId("42") }),
        priorRound(c, ref, { repo: "other", run_id: "r9", ref_identity: prId("42") }),
      ],
      (c) => cleanArgs(c, ref),
    ],
    [
      "move_hold (configured repo_transfers)",
      (c) => [priorRound(c, ref, { ref_identity: prId("42") })],
      (c) => cleanArgs(c, ref),
      [
        "version: 1",
        "providers:",
        "  codex: { type: codex, models: [gpt-6-2-sol] }",
        "  claude: { type: claude, models: [claude-opus-5-5] }",
        "preferences:",
        "  ledger: { repo_aliases: { old: demo } }",
        "  review:",
        "    max_rounds: 3",
        "    repo_transfers:",
        '      "github.com/old/demo": "github.com/example/demo"',
      ].join("\n"),
    ],
    [
      "move_hold (untransferred forge repo move)",
      (c) => [
        priorRound(c, "github.com/example/demo#42", { ref_identity: prId("42", "old/demo") }),
      ],
      (c) => cleanArgs(c, "github.com/example/demo#42"),
    ],
    [
      "duplicate_digest (repeated identical hit row)",
      (c) => {
        const dup = priorRound(c, ref, { ref_identity: prId("42") });
        return [dup, dup];
      },
      (c) => cleanArgs(c, ref),
    ],
    [
      "--cap mode",
      (c) => [priorRound(c, ref, { ref_identity: prId("42") })],
      () => ["--ref", ref, "--cap"],
    ],
    [
      "--self mode",
      (c) => [priorRound(c, ref, { ref_identity: prId("42") })],
      () => ["--ref", ref, "--self", "--run-id", "s2"],
    ],
    [
      "PR-N with unverified prior (stays in checkLocalPr)",
      (c) => [priorRound(c, "PR-42", { ref_identity: unvId("", "42", "pr") })],
      (c) => cleanArgs(c, "PR-42"),
    ],
    [
      "cross-repo mismatch (unknown foreign project with same ref)",
      (c) => [
        priorRound(c, ref, {
          repo: "other",
          base: undefined,
          head: undefined,
          ref_identity: prId("42"),
        }),
      ],
      (c) => cleanArgs(c, ref),
    ],
    [
      "missing repo (cc === undefined)",
      (c) => [
        priorRound(c, ref, { run_id: "r0", ref_identity: prId("42") }),
        priorRound(c, ref, {
          repo: undefined,
          run_id: "r1",
          ref_identity: unvId("short-hyphen", "42"),
        }),
      ],
      (c) => cleanArgs(c, ref),
    ],
    [
      "cross-label parent pointer",
      (c) => {
        const first = priorRound(c, ref, { ref_identity: prId("42") });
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
      (c) => cleanArgs(c, ref),
    ],
    [
      "padded ref",
      (c) => [priorRound(c, ref, { ref_identity: prId("42") })],
      (c) => cleanArgs(c, ` ${ref} `),
    ],
    [
      "--land mode",
      (c) => [priorRound(c, ref, { ref_identity: prId("42") })],
      (c) => cleanArgs(c, ref, { risk: "low" }, ["--land"]),
    ],
  ];

  for (const [label, rows, args, assetsText] of cases) {
    const seed = makeSeed(t, rows, assetsText ?? DEFAULT_ASSETS);
    const side = copySide(seed, "neg");
    const argv = [
      ...args(seed),
      ...kv({ "repo-dir": side.work, assets: side.assets, ledger: side.ledger, now: NOW }),
    ];
    const ts = runTs(side, argv);
    assert.equal(ts.status, "defer", `${label}: expected defer, got ${JSON.stringify(ts)}`);
    assert.equal(readFileSync(side.ledger, "utf8"), seed.seedText, `${label}: zero writes`);
  }
});
