// Differential tests for `scope` Slice 2: `verified-forge` parity (Refs #618).
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";

import { parseYaml } from "../../core/entry.ts";
import { tree } from "../../slice-router/host-shape/tree.ts";
import { runScopeCommand } from "./scope-cli.ts";
import { createScopeRelation, resolveScopeInput } from "./scope-prior.ts";

const scripts = resolve(import.meta.dirname, "../../../../skills/agent-orchestration/scripts");
const box = mkdtempSync(join(tmpdir(), "ao-scope-vf-"));
after(() => rmSync(box, { recursive: true, force: true }));
const home = join(box, "home");
mkdirSync(home);
const env: Record<string, string> = {
  PATH: process.env.PATH ?? "",
  HOME: home,
  CODEX_HOME: join(home, "codex"),
  CLAUDE_CONFIG_DIR: join(home, "claude"),
  XDG_STATE_HOME: join(home, "state"),
  AO_HOST_ID: "fixture",
  T3CODE_THREAD_ID: "thr-fixture",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "f",
  GIT_AUTHOR_EMAIL: "f@example.invalid",
  GIT_COMMITTER_NAME: "f",
  GIT_COMMITTER_EMAIL: "f@example.invalid",
};
const DRIVER =
  "import contextlib,io,json,sys,uuid\nsys.path.insert(0,sys.argv[1])\n" +
  "uuid.uuid4=lambda:uuid.UUID(hex=sys.argv[3])\nimport orch\nout=io.StringIO()\n" +
  "with contextlib.redirect_stdout(out): code=orch.main(json.loads(sys.argv[2]))\n" +
  "sys.stdout.write(json.dumps([code,out.getvalue()]))\n";
const DIGEST_DRIVER =
  "import json,sys\nsys.path.insert(0,sys.argv[1])\nimport orch_identity_corrections\n" +
  "sys.stdout.write(orch_identity_corrections.digest(json.loads(sys.argv[2])))\n";
const ASSETS =
  "providers:\n  - id: claude\n    models:\n      - id: claude-opus-5-5\n" +
  "        effort: [low, medium, high]\n        status: available\n" +
  "preferences:\n  review:\n    max_rounds: 3\n";
const ALIAS_ASSETS = ASSETS.replace(
  "preferences:\n",
  "preferences:\n  ledger:\n    repo_aliases:\n      old-widget: widget\n",
);
const assetsPath = join(box, "assets.yaml");
const aliasAssetsPath = join(box, "alias-assets.yaml");
writeFileSync(assetsPath, ASSETS);
writeFileSync(aliasAssetsPath, ALIAS_ASSETS);

type Row = Record<string, unknown>;
type Repo = { dir: string; start: string; middle: string; head: string };
const TS = "2026-12-01T00:00:00+00:00";
const [OTHER_BASE, OTHER_HEAD] = ["c".repeat(40), "d".repeat(40)];
const ITEM = "github.com/acme/widget#12";
const PULL_URL = "https://github.com/acme/widget/pull/12";
const ISSUE_URL = "https://github.com/acme/widget/issues/12";
const FLAT_PULL = "https:-github.com-acme-widget-pull-12";
const FLAT_ISSUE = "https:-github.com-acme-widget-issues-12";

const mkForge = (auth: string, path: string, num: string, kind: string, proof: Row): Row => ({
  version: 1,
  authority: auth,
  repo_path: path,
  kind,
  item_id: num,
  proof,
});
const prFetch = (p = "acme/widget", n = "12"): Row =>
  mkForge("github.com", p, n, "pr", { fetch: `github.com/${p}` });
const prRoute = (route = "pull", p = "acme/widget", n = "12"): Row =>
  mkForge("github.com", p, n, "pr", { fetch: `github.com/${p}`, route });
const prAdapter = (p = "acme/widget", n = "12"): Row =>
  mkForge("github.com", p, n, "pr", { adapter: "github", target: `github.com/${p}#${n}` });
const ghIssue = (p = "acme/widget", n = "12"): Row =>
  mkForge("github.com", p, n, "issue", { fetch: `github.com/${p}`, route: "issues" });
const impl = (over: Row): Row => ({
  event: "implementation",
  repo: "widget",
  ref: ITEM,
  base: OTHER_BASE,
  head: OTHER_HEAD,
  role: "implementer",
  provider: "claude",
  model: "claude-opus-5-5",
  effort: "high",
  family: "anthropic",
  ts: TS,
  ...over,
});
const work = (event: string, over: Row = {}): Row => ({
  event,
  repo: "widget",
  ref: ITEM,
  ts: TS,
  ...over,
});

function makeRepo(name: string, remote: string, repoName = "widget"): Repo {
  const dir = join(box, name);
  mkdirSync(dir, { recursive: true });
  const g = (...a: string[]) => execFileSync("git", a, { cwd: dir, env, encoding: "utf8" }).trim();
  g("init", "-q", "-b", "main", "--template=");
  mkdirSync(join(dir, ".agents"));
  writeFileSync(join(dir, ".agents/orchestration.md"), `- Repo-name: ${repoName}\n`);
  g("add", ".agents");
  const commit = (m: string) => (
    g("commit", "-q", "--allow-empty", "-m", m),
    g("rev-parse", "HEAD")
  );
  const [start, middle, head] = [commit("base"), commit("middle"), commit("head")];
  g("remote", "add", "origin", remote);
  return { dir, start, middle, head };
}

const gh = makeRepo("widget", "https://github.com/acme/widget.git");
const forge = makeRepo("forge", "https://forge.example/team/example.git", "example");

function rowDigest(row: Row): string {
  const res = spawnSync("python3", ["-c", DIGEST_DRIVER, scripts, JSON.stringify(row)], {
    cwd: box,
    env,
    encoding: "utf8",
  });
  assert.equal(res.status, 0, res.stderr);
  return res.stdout.trim();
}

const toPy = (value: unknown): unknown => {
  if (value === null || value === undefined) return null;
  if (typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(toPy);
  return new Map(
    Object.entries(value as Row).flatMap(([k, v]) => (v === undefined ? [] : [[k, toPy(v)]])),
  );
};

let seq = 0;
function runParity(
  label: string,
  history: Row[],
  opts: {
    repo?: Repo;
    ref?: string;
    author?: string;
    assets?: string;
    deferred?: true;
  } = {},
): Row[] {
  const target = opts.repo ?? gh;
  const path = join(box, `case-${String(seq++)}.jsonl`);
  const seed = history.map((r) => `${JSON.stringify(r)}\n`).join("");
  writeFileSync(path, seed);
  const argv = [
    "--repo",
    target.dir,
    "--base",
    target.start,
    "--head",
    target.head,
    "--ref",
    opts.ref ?? ITEM,
    "--assets",
    opts.assets ?? assetsPath,
    "--ledger",
    path,
    "--now",
    "2026-12-01T00:10:00Z",
    "--author-role",
    "implementer",
    "--author",
    opts.author ?? "claude:claude-opus-5-5@high",
  ];
  const snap = opts.deferred === true ? tree(box) : undefined;
  const res = runScopeCommand(Object.freeze(argv), {
    cwd: target.dir,
    env: { ...env, AO_ENGINE: "ts", AO_ALLOW_PYTHON: "0" },
  });
  if (opts.deferred === true) {
    assert.deepEqual(res, { status: "defer", reason: "scope receipt identity" }, label);
    assert.deepEqual(tree(box), snap, `${label}: zero writes before defer`);
    assert.equal(readFileSync(path, "utf8"), seed, `${label}: ledger unchanged`);
    return [];
  }
  assert.equal(res.status, "handled", `${label}: ${JSON.stringify(res)}`);
  const actualBytes = readFileSync(path, "utf8");
  const written = actualBytes
    .split("\n")
    .filter(Boolean)
    .slice(history.length)
    .map((line) => JSON.parse(line) as Row);
  const key =
    typeof written[0]?.idempotency_key === "string" ? written[0].idempotency_key : "0".repeat(32);
  writeFileSync(path, seed);
  const py = spawnSync(
    "python3",
    ["-c", DRIVER, scripts, JSON.stringify(["scope", ...argv]), key],
    { cwd: target.dir, env: { ...env, AO_ENGINE: "python" }, encoding: "utf8" },
  );
  assert.equal(py.status, 0, py.stderr);
  const [pyCode, pyOut] = JSON.parse(py.stdout) as [number, string];
  assert.deepEqual([res.exitCode, res.stdout, res.stderr], [pyCode, pyOut, py.stderr], label);
  assert.equal(actualBytes, readFileSync(path, "utf8"), `${label}: ledger bytes differ`);
  return written;
}

void test("alternate verified-forge implementation rows match Python on prior range, repeat, and conflict", () => {
  const shadow = [{ reader: "scope", current: "distinct", shadow: "same" }];
  const sameRange = { base: gh.start, head: gh.head };
  const priorRange = { base: gh.start, head: gh.middle };
  const low = { author: "claude:claude-opus-5-5@low" };

  for (const [name, patch] of [
    ["URL impl with proof.route", { ref: PULL_URL, ref_identity: prRoute("pull") }],
    ["flattened impl with proof.route", { ref: FLAT_PULL, ref_identity: prRoute("pull") }],
    ["flattened impl with proof.adapter", { ref: FLAT_PULL, ref_identity: prAdapter() }],
    ["path#N impl with proof.adapter", { ref: "acme/widget#12", ref_identity: prAdapter() }],
    [
      "uppercase impl + ref_shadow",
      { ref: "GitHub.com/Acme/Widget#12", ref_identity: prFetch(), ref_shadow: shadow },
    ],
    [
      "flattened impl + ref_shadow",
      { ref: FLAT_PULL, ref_identity: prRoute("pull"), ref_shadow: shadow },
    ],
    ["github.com issue impl on PR target", { ref: FLAT_ISSUE, ref_identity: ghIssue() }],
    ["legacy qualified canonical impl", { ref: ITEM }],
    ["legacy qualified URL impl", { ref: PULL_URL }],
  ] as const) {
    const written = runParity(`prior ${name}`, [impl({ ...priorRange, ...patch })]);
    if (patch.ref !== ITEM) assert.deepEqual(written[0]?.ref_shadow, shadow, name);
    const same = impl({ ...sameRange, ...patch });
    runParity(`same-range ${name}`, [same]);
    if (patch.ref === ITEM) runParity(`same-range conflict ${name}`, [same], low);
  }

  for (const [name, id] of [
    ["same-label proof.adapter", prAdapter()],
    ["same-label proof.route", prRoute("pull")],
  ] as const) {
    runParity(`prior ${name}`, [impl({ ...priorRange, ref_identity: id })]);
    runParity(`repeat ${name}`, [impl({ ...sameRange, ref_identity: id })]);
    runParity(`conflict ${name}`, [impl({ ...sameRange, ref_identity: id })], low);
  }

  const urlPrior = runParity(
    "URL vs canonical prior",
    [impl({ ...priorRange, ref_identity: prFetch() })],
    {
      ref: PULL_URL,
    },
  );
  assert.deepEqual(urlPrior[0]?.ref_shadow, shadow);
  runParity("URL vs canonical same-range", [impl({ ...sameRange, ref_identity: prFetch() })], {
    ref: PULL_URL,
  });
  runParity(
    "URL vs flat adapter repeat",
    [impl({ ...sameRange, ref: FLAT_PULL, ref_identity: prAdapter() })],
    {
      ref: PULL_URL,
    },
  );
  runParity(
    "URL vs flat adapter conflict",
    [impl({ ...sameRange, ref: FLAT_PULL, ref_identity: prAdapter() })],
    {
      ref: PULL_URL,
      ...low,
    },
  );

  const forgePullUrl = "https://forge.example/team/example/pull/7";
  const altForgeMr = impl({
    repo: "example",
    ref: "https:-forge.example-team-example---merge_requests-7",
    base: forge.start,
    head: forge.middle,
    ref_identity: mkForge("forge.example", "team/example", "7", "pr", {
      fetch: "forge.example/team/example",
      route: "merge_requests",
    }),
  });
  runParity("non-GitHub pull URL vs alt merge_requests prior", [altForgeMr], {
    repo: forge,
    ref: forgePullUrl,
  });
  runParity(
    "non-GitHub pull URL vs alt merge_requests same",
    [{ ...altForgeMr, head: forge.head }],
    {
      repo: forge,
      ref: forgePullUrl,
    },
  );
});

void test("own-verified review-cap, github issue, aliased repo, path#N, uppercase, and legacy qualified rows match Python", () => {
  const shadow = [{ reader: "dispatch", current: "same", shadow: "unresolved" }];

  for (const [name, patch] of [
    ["cap canonical", { ref: ITEM, ref_identity: prFetch() }],
    ["cap path#N", { ref: "acme/widget#12", ref_identity: prFetch() }],
    ["cap uppercase", { ref: "GitHub.com/Acme/Widget#12", ref_identity: prFetch() }],
    ["cap flattened route", { ref: FLAT_PULL, ref_identity: prRoute("pull") }],
    ["cap proof.adapter", { ref: ITEM, ref_identity: prAdapter() }],
    [
      "cap final-review",
      {
        ref: "acme/widget#12",
        decision: "final-review",
        base: gh.start,
        head: gh.middle,
        ref_identity: prFetch(),
      },
    ],
  ] as const)
    runParity(name, [work("review-cap", { decision: "close-and-redesign", ...patch })]);

  runParity(
    "github.com issue target with own-verified PR & issue history",
    [
      work("select-receipt", { ref: ITEM, ref_identity: prFetch() }),
      work("select-receipt", { ref: FLAT_ISSUE, ref_identity: ghIssue() }),
      work("review-cap", { ref: ITEM, decision: "close-and-redesign", ref_identity: prFetch() }),
      work("review-round", {
        ref: "acme/widget#12",
        result: "clean",
        base: gh.start,
        head: gh.middle,
        ref_identity: prFetch(),
      }),
      impl({ ref: ITEM, base: gh.start, head: gh.middle, ref_identity: prFetch() }),
    ],
    { ref: ISSUE_URL },
  );
  runParity("PR target with github.com issue receipt & cap", [
    work("select-receipt", { ref: FLAT_ISSUE, ref_identity: ghIssue() }),
    work("review-cap", { ref: ISSUE_URL, decision: "close-and-redesign", ref_identity: ghIssue() }),
  ]);

  const aliasOpts = { assets: aliasAssetsPath };
  for (const [name, row] of [
    [
      "aliased verified receipt",
      work("select-receipt", { repo: "old-widget", ref_identity: prFetch() }),
    ],
    [
      "aliased path#N receipt",
      work("select-receipt", {
        repo: "old-widget",
        ref: "acme/widget#12",
        ref_identity: prFetch(),
      }),
    ],
    [
      "aliased verified cap",
      work("review-cap", {
        repo: "old-widget",
        decision: "close-and-redesign",
        ref_identity: prFetch(),
      }),
    ],
    [
      "aliased legacy receipt",
      work("select-receipt", { repo: "old-widget", ref: "GitHub.com/Acme/Widget#12" }),
    ],
    [
      "aliased prior same-ref impl",
      impl({ repo: "old-widget", base: gh.start, head: gh.middle, ref_identity: prFetch() }),
    ],
    [
      "aliased prior alt-ref impl",
      impl({
        repo: "old-widget",
        ref: "acme/widget#12",
        base: gh.start,
        head: gh.middle,
        ref_identity: prFetch(),
      }),
    ],
    [
      "aliased same-range conflict",
      impl({ repo: "old-widget", base: gh.start, head: gh.head, ref_identity: prFetch() }),
    ],
  ] as const)
    runParity(name, [row], aliasOpts);

  for (const [name, row] of [
    ["receipt path#N", work("select-receipt", { ref: "acme/widget#12", ref_identity: prFetch() })],
    [
      "receipt cleaned path#N",
      work("select-receipt", { ref: "acme-widget#12", ref_identity: prFetch() }),
    ],
    [
      "receipt uppercase canonical",
      work("select-receipt", { ref: "GitHub.com/Acme/Widget#12", ref_identity: prFetch() }),
    ],
    [
      "receipt uppercase path#N",
      work("select-receipt", {
        ref: "Acme/Widget#12",
        ref_identity: prFetch(),
        ref_shadow: shadow,
      }),
    ],
    ["receipt legacy canonical", work("select-receipt", { ref: ITEM })],
    ["receipt legacy uppercase", work("select-receipt", { ref: "GitHub.com/Acme/Widget#12" })],
    ["receipt legacy pull URL", work("select-receipt", { ref: PULL_URL })],
    ["receipt legacy issue URL", work("select-receipt", { ref: ISSUE_URL })],
    ["floor legacy uppercase", work("select-floor", { ref: "GitHub.com/Acme/Widget#12" })],
    [
      "check legacy uppercase",
      work("dispatch-check", { ref: "GitHub.com/Acme/Widget#12", result: "ok" }),
    ],
    [
      "round legacy uppercase",
      work("review-round", {
        ref: "GitHub.com/Acme/Widget#12",
        result: "clean",
        base: OTHER_BASE,
        head: OTHER_HEAD,
      }),
    ],
  ] as const)
    runParity(name, [row]);
});

void test("negative controls defer without writes and locked mode performs zero git calls", () => {
  const def = { deferred: true } as const;
  const sr = (o: Row) => work("select-receipt", o);
  const cap = (o: Row) => work("review-cap", { decision: "close-and-redesign", ...o });
  const shadow = [{ reader: "scope", current: "distinct", shadow: "same" }];
  const shadowRow = sr({ ref: "acme/widget#12", ref_identity: prFetch(), ref_shadow: shadow });
  const corr = {
    event: "identity-correction",
    repo: "widget",
    ref: ITEM,
    target_digest: rowDigest(shadowRow),
    ref_identity: prFetch(),
  };

  runParity("identity-correction after ref_shadow row", [shadowRow, corr], def);
  runParity("identity-correction before ref_shadow row", [corr, shadowRow], def);

  for (const [name, patch] of [
    ["pin", { pin: true }],
    ["pinned", { pinned: true }],
    ["cap_decision", { cap_decision: "stop" }],
    ["disputed_authorship", { disputed_authorship: true }],
    ["author_conflict", { author_conflict: true }],
    ["blocking", { blocking: true }],
    ["findings", { findings: ["blocking"] }],
    ["linked_issues", { linked_issues: ["#99"] }],
    ["parent_row_id", { parent_row_id: "p1" }],
    ["amendment_of", { amendment_of: "p1" }],
    ["obligation", { obligation: true }],
    ["result blocking", { result: "blocking" }],
    ["result redesign", { result: "redesign" }],
    ["result hold", { result: "hold" }],
    ["result error", { result: "error" }],
    ["result findings", { event: "review-round", result: "findings" }],
  ] as const) {
    const base = { ref: "acme/widget#12", ref_identity: prFetch(), ...patch };
    runParity(`control (${name}) on alt receipt`, [sr(base)], def);
    runParity(`control (${name}) on alt cap`, [cap(base)], def);
  }

  runParity("legacy review-cap without ref_identity", [cap({})], def);
  runParity(
    "contradictory label repo path",
    [sr({ ref: "github.com/acme/other#12", ref_identity: prFetch() })],
    def,
  );
  runParity(
    "issues flat ref with pr adapter",
    [sr({ ref: FLAT_ISSUE, ref_identity: prAdapter() })],
    def,
  );

  const [fUrl, fFlat] = [
    "https://forge.example/team/example/pull/7",
    "https:-forge.example-team-example-issues-7",
  ];
  const fIssue = mkForge("forge.example", "team/example", "7", "issue", {
    fetch: "forge.example/team/example",
    route: "issues",
  });
  runParity(
    "non-GitHub same-repo pull vs issue",
    [impl({ repo: "example", ref: fFlat, ref_identity: fIssue })],
    { repo: forge, ref: fUrl, ...def },
  );
  runParity(
    "non-GitHub foreign-repo pull vs issue",
    [sr({ repo: "other", ref: fFlat, ref_identity: fIssue })],
    { repo: forge, ref: fUrl, ...def },
  );

  const badFetch = { ...prFetch(), proof: { fetch: "github.com/ acme/widget" } };
  runParity(
    "same-repo whitespace proof.fetch",
    [sr({ ref: "acme/widget#12", ref_identity: badFetch })],
    def,
  );
  runParity(
    "foreign-repo whitespace proof.fetch",
    [sr({ repo: "other", ref: "acme/widget#12", ref_identity: badFetch })],
    def,
  );

  // F1 regression: legacy receipts (no ref_identity) must NOT suppress plan-overlap holds.
  const localPlan = { version: 1, kind: "local", namespace: "widget", local_id: "topic" };
  const planWork = impl({ ref: "topic", base: gh.start, head: gh.middle, ref_identity: localPlan });
  const planRev = { ...planWork, event: "review-round", result: "clean" };
  for (const [name, targetRef, legacyRef] of [
    ["canonical ref + same-ref legacy impl", ITEM, ITEM],
    ["canonical ref + URL legacy impl", ITEM, PULL_URL],
    ["URL ref + canonical legacy impl", PULL_URL, ITEM],
    ["URL ref + URL legacy impl", PULL_URL, PULL_URL],
  ] as const) {
    const written = runParity(
      `F1 plan-overlap (${name})`,
      [impl({ ref: legacyRef }), planWork, planRev],
      {
        ref: targetRef,
      },
    );
    assert.deepEqual(written, [], `${name}: zero writes on plan-overlap hold`);
  }
  const verifiedBoundary = runParity(
    "F1 positive control: verified fetch impl establishes independent boundary",
    [impl({ ref: ITEM, ref_identity: prFetch() }), planWork, planRev],
    { ref: PULL_URL },
  );
  assert.equal(verifiedBoundary.length, 1);

  const resolved = resolveScopeInput("widget", ITEM, { cwd: gh.dir, env });
  const parsedAssets = parseYaml(ALIAS_ASSETS);
  assert.ok(resolved && parsedAssets instanceof Map);
  let gitCalls = 0;
  const rel = createScopeRelation(
    { repo: "widget", ref: ITEM, base: gh.start, head: gh.head },
    ITEM,
    resolved,
    {
      locked: true,
      assets: parsedAssets,
      where: { cwd: gh.dir, env },
      git: () => {
        gitCalls++;
        throw new Error("locked scan must not call git");
      },
    },
  );
  assert.ok(rel);
  type Arg = Parameters<typeof rel.ignoreOther>[0];
  for (const row of [
    work("review-cap", {
      ref: "acme/widget#12",
      decision: "close-and-redesign",
      ref_identity: prFetch(),
    }),
    work("select-receipt", {
      repo: "old-widget",
      ref: "GitHub.com/Acme/Widget#12",
      ref_identity: prFetch(),
    }),
    work("select-receipt", { ref: FLAT_ISSUE, ref_identity: ghIssue() }),
    work("select-receipt", { ref: "GitHub.com/Acme/Widget#12" }),
  ])
    assert.equal(rel.ignoreOther(toPy(row) as Arg), true);
  assert.equal(
    rel.ignoreOther(toPy(work("select-receipt", { repo: "other", ref: "#12" })) as Arg),
    false,
  );
  assert.equal(gitCalls, 0, "ctx.locked === true must make zero git calls");
});
