// Differential tests (native TS vs Python `orch.py review-round`) for R4a mixed review ref
// spellings (#618): Shape 1 (`host/owner/repo#N` + `https:-...`), Shape 2 (`host/owner/repo#N` +
// `host-owner-repo#N` / shorthand slugs), non-GitHub case folding, distinct-PR safety guards
// (including hyphen-ambiguous slug collisions), 64-char truncation, contradictory/incomplete
// `ref_identity`, zero-write controls, and `hasMixed` preservation for non-`review-round` commands.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { test, type TestContext } from "node:test";

import {
  ALIAS_CANON,
  makeBox,
  makeRepo,
  NOW,
  pinUuid,
  runPython,
} from "./cra5a-fixtures.process.test.ts";
import { Defer } from "./report-text.ts";
import { runReviewRoundCommand } from "./review-round-cli.ts";
import { admitRound } from "./round-admission.ts";

type Mode = "round" | "cap" | "self";
type Proof = Record<string, unknown>;
type CaseOpts = {
  remote: string;
  extraRemotes?: readonly [string, string][];
  assets?: string;
  maxRounds?: number;
  seed: readonly object[];
  reqRef: string;
  modes: readonly Mode[];
  safeUrlHint?: readonly [string, string];
};

const GH = "https://github.com/acme/widget.git";
const FG = "https://forge.example/acme/widget.git";
const RC: readonly Mode[] = ["round", "cap"];
const RCS: readonly Mode[] = ["round", "cap", "self"];
const MIXED = "mixed review ref spellings";
const TRANSFER = "repo_transfers needs Python";
const mkId = (
  authority: string,
  repoPath: string,
  item: string,
  kind: string,
  route?: string,
): Proof => ({
  version: 1,
  kind,
  authority,
  repo_path: repoPath,
  item_id: item,
  proof: { fetch: `${authority}/${repoPath}`, ...(route === undefined ? {} : { route }) },
});
const ghId = (p: string, i: string, r?: string) => mkId("github.com", p, i, "pr", r);
const fgId = (a: string, p: string, i: string, r?: string) =>
  mkId(a, p, i, r === undefined ? "unknown" : "pr", r);
const roundRow = (ref: string, extra: Record<string, unknown> = {}) => ({
  event: "review-round",
  repo: "widget",
  ref,
  run_id: "r1",
  result: "findings",
  base: "<BASE>",
  head: "<HEAD>",
  ts: "2026-12-26T09:00:00Z",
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
      const { idempotency_key: _k, ...rest } = JSON.parse(l) as Record<string, unknown>;
      return JSON.stringify(rest);
    })
    .join("\n");
const modeArgs = (mode: Mode, base: string, head: string) =>
  mode === "cap"
    ? ["--cap"]
    : mode === "self"
      ? ["--self", "--run-id", "s2"]
      : ["--run-id", "r2", "--result", "clean", "--base", base, "--head", head, "--evidence", "ev"];

function runDiff(t: TestContext, opts: CaseOpts) {
  pinUuid(t);
  const { cwd, base, head } = makeRepo({
    remote: opts.remote,
    ...(opts.extraRemotes === undefined ? {} : { extraRemotes: opts.extraRemotes }),
  });
  const assetsText =
    opts.assets ??
    `preferences:\n  review:\n    max_rounds: ${opts.maxRounds ?? 3}\n    on_cap: ask\n`;
  const seedText =
    opts.seed
      .map((row) =>
        JSON.stringify(row)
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
      ...modeArgs(mode, base, head),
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
  check?: (mode: Mode, pyOut: string, pyRc: number) => void,
) {
  for (const [mode, r] of runDiff(t, opts)) {
    assert.equal(r.ts.status, "handled", `[${mode}] expected handled, got ${JSON.stringify(r.ts)}`);
    assert.equal(r.ts.exitCode, r.py.rc, `[${mode}] exitCode: ${r.ts.stdout} vs ${r.py.stdout}`);
    const pyOut =
      mode === "cap" && opts.safeUrlHint !== undefined
        ? r.py.stdout.replaceAll(`--ref ${opts.safeUrlHint[0]}`, `--ref ${opts.safeUrlHint[1]}`)
        : r.py.stdout;
    assert.equal(r.ts.stdout, pyOut, `[${mode}] stdout mismatch`);
    assert.equal(stripLineage(r.ts.stderr), r.py.stderr, `[${mode}] stderr mismatch`);
    assert.equal(stripKeys(r.tsLedger), stripKeys(r.pyLedger), `[${mode}] ledger mismatch`);
    check?.(mode, r.py.stdout, r.py.rc);
  }
}

function expectDefer(
  t: TestContext,
  opts: CaseOpts,
  reason: string,
  checkPy?: (mode: Mode, py: ReturnType<typeof runPython>) => void,
) {
  for (const [mode, r] of runDiff(t, opts)) {
    assert.deepEqual(
      r.ts,
      { status: "defer", reason },
      `[${mode}] expected defer(${reason}), got ${JSON.stringify(r.ts)} (py: rc=${r.py.rc})`,
    );
    assert.equal(r.tsLedger, r.before, `[${mode}] zero-write control failed on defer`);
    checkPy?.(mode, r.py);
  }
}

const expectMerged = (mode: Mode, out: string) => {
  if (mode === "round") assert.ok(out.includes("round: 2/3"), out);
  if (mode === "cap") assert.ok(out.includes("(1/3)"), out);
};
const expectDistinct = (mode: Mode, out: string) => {
  if (mode === "round") assert.ok(out.includes("round: 1/3"), out);
  if (mode === "cap") assert.ok(out.includes("(0/3)"), out);
};
const pyHold = (_m: Mode, py: ReturnType<typeof runPython>) => {
  assert.equal(py.rc, 3, py.stdout);
  assert.ok(py.stdout.includes("inspect identity"), py.stdout);
};
const pyRc3 = (_m: Mode, py: ReturnType<typeof runPython>) => assert.equal(py.rc, 3, py.stdout);

// --- Shape 1: ('host/owner/repo#N', 'url-cleaned') (`https:-...`) ---

void test("Shape 1: GitHub verified url-cleaned <-> canonical & URL match Python", (t) => {
  const urlClean = "https:-github.com-acme-widget-pull-42";
  const url = "https://github.com/acme/widget/pull/42";
  expectParity(
    t,
    {
      remote: GH,
      seed: [roundRow(urlClean, { ref_identity: ghId("acme/widget", "42", "pull") })],
      reqRef: "github.com/acme/widget#42",
      modes: RCS,
      safeUrlHint: [urlClean, url],
    },
    expectMerged,
  );
  for (const extra of [{ ref_identity: ghId("acme/widget", "42") }, {}]) {
    expectParity(
      t,
      { remote: GH, seed: [roundRow("github.com/acme/widget#42", extra)], reqRef: url, modes: RC },
      expectMerged,
    );
  }
});

void test("Shape 1: legacy url-cleaned, url-cleaned CLI ref, and non-GH kind mismatch defer", (t) => {
  const fgUrlClean = "https:-forge.example-acme-widget-pull-42";
  const fgPrId = fgId("forge.example", "acme/widget", "42", "pull");
  const defers: readonly CaseOpts[] = [
    {
      remote: GH,
      maxRounds: 1,
      seed: [roundRow("https:-github.com-acme-widget-pull-42")],
      reqRef: "github.com/acme/widget#42",
      modes: RC,
    },
    {
      remote: GH,
      maxRounds: 1,
      seed: [roundRow("github.com/acme/widget#42", { ref_identity: ghId("acme/widget", "42") })],
      reqRef: "https:-github.com-acme-widget-pull-42",
      modes: RC,
    },
    {
      remote: FG,
      maxRounds: 1,
      seed: [roundRow(fgUrlClean, { ref_identity: fgPrId })],
      reqRef: "forge.example/acme/widget#42",
      modes: RC,
    },
  ];
  for (const c of defers) expectDefer(t, c, MIXED, pyHold);
  expectParity(
    t,
    {
      remote: FG,
      seed: [roundRow(fgUrlClean, { ref_identity: fgPrId })],
      reqRef: "https://forge.example/acme/widget/pull/42",
      modes: RC,
    },
    expectMerged,
  );
});

// --- Shape 2: ('host/owner/repo#N', 'host-owner-repo#N') hyphenated slug ---

void test("Shape 2: GitHub verified slug matches Python; legacy & slug CLI ref defer", (t) => {
  const id = ghId("acme/widget", "42");
  expectParity(
    t,
    {
      remote: GH,
      seed: [roundRow("github.com-acme-widget#42", { ref_identity: id })],
      reqRef: "github.com/acme/widget#42",
      modes: RCS,
    },
    expectMerged,
  );
  expectDefer(
    t,
    {
      remote: GH,
      seed: [roundRow("github.com-acme-widget#42")],
      reqRef: "github.com/acme/widget#42",
      modes: RC,
    },
    MIXED,
  );
  expectParity(
    t,
    {
      remote: GH,
      maxRounds: 1,
      seed: [roundRow("github.com/acme/widget#42", { ref_identity: id })],
      reqRef: "github.com-acme-widget#42",
      modes: RC,
    },
    (_m, out, rc) => assert.ok(rc === 3 && out.includes("inspect identity"), out),
  );
});

void test("Shape 2: non-GitHub verified slug, alias, and shorthand variants match Python", (t) => {
  const id = fgId("forge.example", "acme/widget", "42");
  expectParity(
    t,
    {
      remote: FG,
      assets: ALIAS_CANON,
      seed: [roundRow("forge.example-acme-widget#42", { repo: "canon", ref_identity: id })],
      reqRef: "forge.example/acme/widget#42",
      modes: RCS,
    },
    expectMerged,
  );
  for (const [seedRef, reqRef] of [
    ["forge.example/acme/widget#42", "forge.example/acme/widget.git#42"],
    ["forge.example/acme/widget#42", "acme/widget#42"],
    ["forge.example-acme-widget#42", "acme/widget#42"],
    ["acme-widget#42", "forge.example/acme/widget#42"],
    ["forge.example-acme-widget.git#42", "forge.example/acme/widget#42"],
  ] as const) {
    expectParity(
      t,
      { remote: FG, seed: [roundRow(seedRef, { ref_identity: id })], reqRef, modes: RC },
      expectMerged,
    );
  }
});

void test("Shape 2: non-GitHub case folding matches orch_gate_identity_kind.py:224", (t) => {
  const fgCase = "https://forge.example/Acme/Widget.git";
  expectParity(
    t,
    {
      remote: fgCase,
      seed: [
        roundRow("forge.example-Acme-Widget#42", {
          ref_identity: fgId("forge.example", "Acme/Widget", "42"),
        }),
      ],
      reqRef: "forge.example/Acme/Widget#42",
      modes: RC,
    },
    expectMerged,
  );
  const fgTilde = "https://forge.example/~alice/widget.git";
  const fgTildeId = fgId("forge.example", "~alice/widget", "42");
  expectParity(
    t,
    {
      remote: fgTilde,
      seed: [roundRow("alice-widget#42", { ref_identity: fgTildeId })],
      reqRef: "forge.example/~alice/widget#42",
      modes: RC,
    },
    expectMerged,
  );
  const foldDefers: readonly [string, string, string, string][] = [
    [fgCase, "Acme/Widget", "forge.example-acme-widget#42", "forge.example/Acme/Widget#42"],
    [FG, "acme/widget", "FORGE.EXAMPLE-acme-widget#42", "forge.example/acme/widget#42"],
    [FG, "acme/widget", "forge.example-acme-widget#42", "FORGE.EXAMPLE/acme/widget#42"],
    [FG, "acme/widget", "forge.example/acme/widget#42", "forge.example-acme-widget#42"],
    [fgTilde, "~alice/widget", "widget#42", "forge.example/~alice/widget#42"],
  ];
  for (const [remote, path, seedRef, reqRef] of foldDefers) {
    expectDefer(
      t,
      {
        remote,
        maxRounds: 1,
        seed: [roundRow(seedRef, { ref_identity: fgId("forge.example", path, "42") })],
        reqRef,
        modes: RC,
      },
      MIXED,
      pyRc3,
    );
  }
  expectDefer(
    t,
    {
      remote: FG,
      seed: [roundRow("forge.example-acme-widget#42")],
      reqRef: "forge.example/acme/widget#42",
      modes: RC,
    },
    MIXED,
  );
});

// --- Critical safety guard: distinct PRs with the same number MUST NEVER MERGE ---

void test("Distinct PRs: org-a vs org-b and forge-a vs forge-b never merge", (t) => {
  const orgA = "https://github.com/org-a/repo.git";
  const orgB = "https://github.com/org-b/repo.git";
  const orgBSeed = [
    roundRow("github.com/org-b/repo#12", { ref_identity: ghId("org-b/repo", "12") }),
  ];
  expectDefer(
    t,
    { remote: orgA, seed: orgBSeed, reqRef: "github.com/org-a/repo#12", modes: RC },
    TRANSFER,
    pyRc3,
  );
  expectParity(
    t,
    {
      remote: orgA,
      extraRemotes: [["upstream", orgB]],
      seed: orgBSeed,
      reqRef: "github.com/org-a/repo#12",
      modes: RC,
    },
    expectDistinct,
  );
  expectParity(
    t,
    {
      remote: "https://forge-a.example/org/repo.git",
      seed: [
        roundRow("forge-b.example/org/repo#12", {
          ref_identity: fgId("forge-b.example", "org/repo", "12"),
        }),
      ],
      reqRef: "forge-a.example/org/repo#12",
      modes: RC,
    },
    expectDistinct,
  );
});

void test("Distinct PRs: hyphen-ambiguous github.com/a-b/c#12 vs github.com/a/b-c#12 never merge", (t) => {
  const ab = "https://github.com/a-b/c.git";
  const bc = "https://github.com/a/b-c.git";
  for (const [seedRef, route] of [
    ["github.com-a-b-c#12", undefined],
    ["a-b-c#12", undefined],
    ["https:-github.com-a-b-c-pull-12", "pull"],
  ] as const) {
    const seed = [roundRow(seedRef, { ref_identity: ghId("a/b-c", "12", route) })];
    expectDefer(t, { remote: ab, seed, reqRef: "github.com/a-b/c#12", modes: RC }, TRANSFER, pyRc3);
    expectParity(
      t,
      { remote: ab, extraRemotes: [["twin", bc]], seed, reqRef: "github.com/a-b/c#12", modes: RC },
      expectDistinct,
    );
  }
  expectDefer(
    t,
    {
      remote: "https://forge.example/a-b/c.git",
      seed: [
        roundRow("forge.example-a-b-c#12", { ref_identity: fgId("forge.example", "a/b-c", "12") }),
      ],
      reqRef: "forge.example/a-b/c#12",
      modes: RC,
    },
    TRANSFER,
    pyRc3,
  );
  for (const legacyRef of ["github.com-a-b-c#12", "a-b-c#12", "https:-github.com-a-b-c-pull-12"]) {
    expectDefer(
      t,
      { remote: ab, seed: [roundRow(legacyRef)], reqRef: "github.com/a-b/c#12", modes: RC },
      MIXED,
    );
  }
});

// --- 64-char truncation & contradictory/incomplete ref_identity -> defer with zero writes ---

void test("64-char truncated cleaned URL / slug defers with zero writes", (t) => {
  const longSlug = "acme/" + "a".repeat(50);
  const longUrl = "acme/" + "a".repeat(45);
  expectDefer(
    t,
    {
      remote: `https://github.com/${longSlug}.git`,
      seed: [roundRow(`github.com-acme-${"a".repeat(50)}#42`.slice(0, 64))],
      reqRef: `github.com/${longSlug}#42`,
      modes: RC,
    },
    MIXED,
  );
  expectDefer(
    t,
    {
      remote: `https://github.com/${longUrl}.git`,
      seed: [roundRow(`https:-github.com-acme-${"a".repeat(45)}-pull-42`.slice(0, 64))],
      reqRef: `https://github.com/${longUrl}/pull/42`,
      modes: RC,
    },
    "unverified review history",
  );
  expectDefer(
    t,
    {
      remote: `https://forge.example/${longSlug}.git`,
      maxRounds: 1,
      seed: [
        roundRow(`forge.example-acme-${"a".repeat(50)}#42`.slice(0, 64), {
          ref_identity: fgId("forge.example", longSlug, "42"),
        }),
      ],
      reqRef: `forge.example/${longSlug}#42`,
      modes: RC,
    },
    MIXED,
    (_m, py) => assert.ok(py.stdout.includes("shadow=unresolved"), py.stdout),
  );
});

void test("Contradictory or incomplete ref_identity defers with zero writes", (t) => {
  const badCases: readonly [
    string,
    string,
    Proof,
    string,
    (py: ReturnType<typeof runPython>) => void,
  ][] = [
    [
      FG,
      "forge.example-acme-widget#42",
      fgId("forge.example", "acme/widget", "99"),
      "forge.example/acme/widget#42",
      (py) => assert.ok(py.stdout.includes("shadow=distinct"), py.stdout),
    ],
    [
      GH,
      "https:-github.com-acme-widget-pull-42",
      {
        version: 1,
        kind: "unverified",
        item_kind: "pr",
        item_id: "42",
        claim: "github.com/acme/widget",
      },
      "github.com/acme/widget#42",
      (py) => assert.equal(py.rc, 3, py.stdout),
    ],
    [
      FG,
      "forge.example-acme-widget#42",
      mkId("forge.example", "acme/widget", "42", "pr"),
      "forge.example/acme/widget#42",
      () => undefined,
    ],
    [
      GH,
      "https:-github.com-acme-widget-pull-42",
      ghId("acme/widget", "42", "pulls"),
      "github.com/acme/widget#42",
      (py) => assert.equal(py.rc, 3, py.stdout),
    ],
  ];
  for (const [remote, seedRef, refIdentity, reqRef, checkPy] of badCases) {
    expectDefer(
      t,
      {
        remote,
        maxRounds: 1,
        seed: [roundRow(seedRef, { ref_identity: refIdentity })],
        reqRef,
        modes: RC,
      },
      MIXED,
      (_m, py) => checkPy(py),
    );
  }
});

// --- Non-review-round commands preserve hasMixed = true ---

void test("Non-review-round admission still sets hasMixed=true and defers on mixed spellings", () => {
  for (const [remote, seedRef, id, reqRef] of [
    [
      GH,
      "https:-github.com-acme-widget-pull-42",
      ghId("acme/widget", "42", "pull"),
      "github.com/acme/widget#42",
    ],
    [
      FG,
      "forge.example-acme-widget#42",
      fgId("forge.example", "acme/widget", "42"),
      "forge.example/acme/widget#42",
    ],
  ] as const) {
    const { cwd, base, head } = makeRepo({ remote });
    const seed = JSON.stringify({ ...roundRow(seedRef, { ref_identity: id }), base, head }) + "\n";
    const { env, assets, tsLedger } = makeBox("", seed);
    const adm = admitRound(
      { cmd: "launch", ref: reqRef, repo_dir: cwd, assets, ledger: tsLedger, now: NOW },
      cwd,
      env,
    );
    assert.equal(adm.hasMixed("widget"), true, reqRef);
    assert.throws(
      () => adm.admissionHold("widget"),
      (err: unknown) => err instanceof Defer && err.message === MIXED,
    );
  }
});
