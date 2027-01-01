// Differential of the whole reviewer `select` of an item: stdout, exit code and the ledger rows of
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

// orch.py and `runSelect` on copies of one sandbox. A deferred call writes nothing.
import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";
import { pythonRegex } from "../parity/regex.ts";
import { resetWrite, writeGuard } from "../slice-router/wrote.ts";
import { runSelect, type RoutingEnv } from "./entry.ts";
import {
  type Case,
  foreignAnswers,
  foreignDefers,
  namedRepoAnswers,
  ownerAnswers,
  ownerDefers,
  otherAnswers,
  otherDefers,
  resetAnswers,
  grantPreviews,
  trackedCases,
  trackedNotes,
  trackedDefers,
  runOrchPython,
} from "./reviewer-other-cases.test.ts";

const ASSETS = [
  "version: 1",
  "providers:",
  "  - id: claude",
  "    status: ok",
  "  - id: codex",
  "    status: ok",
  "",
].join("\n");

const STALE = [
  "followups:",
  "  - kind: resume",
  "    ref: item-9",
  "    needs: provider:codex/gpt-6-2-sol",
  "    recorded_at: 2026-01-02T03:04:05+00:00",
  "",
].join("\n");

const REVIEW = [
  "--available",
  "claude:claude-opus-5-5,codex:gpt-6-2-sol",
  "--implementer",
  "claude-opus-5-5",
  "--complexity",
  "standard",
  "--risk",
  "low",
];
const ROLE = ["--role", "reviewer"];
const RECEIPT = [
  "--run-id",
  "auto",
  "--rubric",
  "size=1,uncertainty=1,deps=0,consequences=1,verification=1,coordination=0",
];

type Row = Record<string, unknown>;
const round = (at: number, ref: string, repo = "orchard"): Row => ({
  event: "review-round",
  ts: `2026-03-01T1${at}:00:00+00:00`,
  repo,
  ref,
  run_id: `run-${at}0`,
  ref_identity: { version: 1, kind: "local", namespace: repo, local_id: ref },
  round: at + 1,
  outcome: "findings",
});

const named = (ref: string): Row => ({
  version: 1,
  kind: "local",
  namespace: "orchard",
  local_id: ref,
  external: "unverified",
});
const PULL = "github.com/acme/orchard#7";
const foreign: Row = { event: "review-round", repo: "grove", ref: "#7", round: 1, result: "clean" };
const proven = (at: number): Row => ({
  ...round(at, PULL),
  ref_identity: {
    version: 1,
    authority: "github.com",
    repo_path: "acme/orchard",
    kind: "pr",
    item_id: "7",
    proof: { fetch: "github.com/acme/orchard" },
  },
});

/** A plan whose one open row names `#7`, with this "Needs owner" cell and state. */
const planOf = (owner: string, state: string, closed = ""): string => `# P

## Current state
${closed}
| ID | Item | PR/issue | State | Needs owner | Note | After | Updated |
| --- | --- | --- | --- | --- | --- | --- | --- |
| A | work | #7 | ${state} | ${owner} | | | |
`;

type Sandbox = { root: string; env: RoutingEnv };

function sandbox(spec: Case): Sandbox {
  const root = mkdtempSync(join(tmpdir(), "reviewer-select-"));
  const [home, work] = [join(root, "home"), join(root, "work")];
  for (const folder of [work, join(home, "plans")]) mkdirSync(folder, { recursive: true });
  writeFileSync(join(home, "assets.yaml"), spec.assets ?? ASSETS);
  const env = environment(home);
  spawnSync("git", ["init", "-q"], { cwd: work, env });
  if (spec.historicalName !== undefined) {
    writeFileSync(
      join(work, "AGENTS.md"),
      "## Orchestration\n\n- Repo-name: " + spec.historicalName + "\n",
    );
    spawnSync("git", ["add", "AGENTS.md"], { cwd: work, env });
    spawnSync(
      "git",
      ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "old"],
      { cwd: work, env },
    );
  }
  const commits = spec.moved === true ? movedPast(work, env, spec.forked === true) : {};
  const tipped = (text: string): string =>
    Object.entries(commits).reduce((out, [name, sha]) => out.replaceAll(name, sha), text);
  const rows = (spec.rows ?? []).map((row) => tipped(`${JSON.stringify(row)}\n`));
  const damaged = spec.damaged === undefined ? "" : tipped(`${spec.damaged.line}\n`);
  const archived = spec.damaged?.archive === true;
  writeFileSync(join(home, "ledger.jsonl"), rows.join("") + (archived ? "" : damaged));
  if (archived) writeFileSync(join(home, "ledger.jsonl.archive-0000000000000001"), damaged);
  if (spec.plan !== undefined) writeFileSync(join(home, "plans/p.md"), spec.plan);
  for (const [name, content] of Object.entries(spec.home ?? {}))
    writeFileSync(join(home, name), content);
  if (spec.remotePath !== "") {
    const url = `https://github.com/${spec.remotePath ?? "acme/orchard"}.git`;
    spawnSync("git", ["remote", "add", "origin", url], { cwd: work, env });
  }
  const policy = `## Orchestration\n\n- Repo-name: orchard\n${spec.policy ?? ""}`;
  writeFileSync(join(work, "AGENTS.md"), policy);
  if (spec.locked === true) {
    const other = join(root, "other");
    spawnSync("git", ["init", "-q", other], { env });
    writeFileSync(join(other, "AGENTS.md"), "## Orchestration\n\n- Repo-name: orchard\n");
  }
  if (spec.broken !== undefined) breakPolicy(join(root, "other"), spec.broken, env);
  return { root, env: routing(root, { ...env, ...spec.env }) };
}

/** The commit `origin/HEAD` names, left one behind the checkout's own `HEAD`. */
function movedPast(
  cwd: string,
  env: Record<string, string | undefined>,
  forked: boolean,
): Record<string, string> {
  const git = (...args: string[]): string =>
    spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], {
      cwd,
      env,
      encoding: "utf8",
    }).stdout.trim();
  git("commit", "-q", "--allow-empty", "-m", "base");
  const tip = git("rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/main", tip);
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  git("commit", "-q", "--allow-empty", "-m", "work");
  const head = git("rev-parse", "HEAD");
  if (forked) {
    git("update-ref", "refs/remotes/fork/main", head);
    git("symbolic-ref", "refs/remotes/fork/HEAD", "refs/remotes/fork/main");
  }
  const side = git("commit-tree", `${tip}^{tree}`, "-p", tip, "-m", "side");
  // Keep both copies loose-only. A freshly copied empty pack directory trips the journal's race guard.
  rmdirSync(join(cwd, ".git/objects/pack"));
  return { $TIP: tip, $HEAD: head, $SIDE: side };
}

function breakPolicy(
  other: string,
  how: NonNullable<Case["broken"]>,
  env: Record<string, string | undefined>,
): void {
  const path = join(other, "AGENTS.md");
  spawnSync("git", ["init", "-q", other], { env });
  if (how === "directory") mkdirSync(path);
  else if (how === "dangling") symlinkSync("nowhere", path);
  else writeFileSync(path, "## Orchestration\n");
}

const environment = (home: string): Record<string, string | undefined> => ({
  PATH: process.env.PATH,
  HOME: home,
  XDG_STATE_HOME: join(home, "state"),
  AGENT_ORCHESTRATION_ASSETS: join(home, "assets.yaml"),
  LANG: "C.UTF-8",
  PYTHONDONTWRITEBYTECODE: "1",
  TZ: process.env.TZ,
  AO_HOST_ID: "h",
  GIT_CONFIG_NOSYSTEM: "1",
});

const routing = (root: string, env: Record<string, string | undefined>): RoutingEnv => ({
  cwd: join(root, "work"),
  assetsPath: join(root, "home/assets.yaml"),
  repoRoot: join(root, "work"),
  env,
});

const TS = pythonRegex('"ts":"[^"]*"', "g");
const KEY = pythonRegex('"idempotency_key":"[0-9a-f]{32}"', "g");
const IDS = pythonRegex("[0-9a-f]{32}", "g");
const masked = (text: string): string =>
  text.includes("owner answer:")
    ? text
    : text.replace(TS, '"ts":""').replace(KEY, '"idempotency_key":""').replace(IDS, "ID");
const ledger = (box: Sandbox): string =>
  masked(readFileSync(join(box.root, "home/ledger.jsonl"), "utf8"));

function both(spec: Case) {
  const box = sandbox(spec);
  const root = `${box.root}-port`;
  try {
    cpSync(box.root, root, { recursive: true });
    const env = { ...environment(join(root, "home")), ...spec.env };
    const port: Sandbox = { root, env: routing(root, env) };
    const at = REVIEW.indexOf(spec.without ?? "");
    const review = at < 0 ? REVIEW : REVIEW.toSpliced(at, 2);
    const args = [...review, ...(spec.args ?? [...ROLE, "--ref", "#7"])];
    if (spec.locked === true)
      for (const copy of [box, port]) chmodSync(join(copy.root, "work/AGENTS.md"), 0);
    if (spec.broken === "mode")
      for (const copy of [box, port]) chmodSync(join(copy.root, "other/AGENTS.md"), 0);
    const done = runOrchPython(["select", ...args], {
      cwd: box.env.cwd,
      env: { ...box.env.env, _AO_HANDED_OFF: "1" },
      timeoutMs: PROCESS_HANG_TIMEOUT_MS,
    });
    const before = ledger(port);
    resetWrite();
    const result = runSelect(args, port.env);
    // The launcher must not hand a call that wrote back to Python.
    const marked = writeGuard(args) !== undefined;
    return {
      python: {
        code: done.status,
        stderr: done.stderr,
        stdout: masked(done.stdout.replaceAll(`${box.root}/`, `${port.root}/`)),
        ledger: ledger(box),
      },
      result,
      before,
      after: ledger(port),
      marked,
    };
  } finally {
    rmSync(box.root, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
}

const stamp = (hours: number): string =>
  `${new Date(Date.now() + hours * 3_600_000).toISOString().slice(0, 19)}+00:00`;

/** A Codex pool with one monthly window, its reset written as given. */
const monthlyPool = (used: number, resets: string | undefined): string =>
  `${ASSETS}    windows:\n      - {window: monthly, used_percent: ${used}, observed_at: "${stamp(-0.1)}"${
    resets === undefined ? "" : `, resets_at: ${resets}`
  }}\n`;

const granting = (...entries: string[]): string =>
  `${ASSETS}preferences:\n  approved_emergency:\n${entries.map((entry) => `    - ${entry}\n`).join("")}`;
const HARD = "{complexity: [hard, frontier], risk: [high]}";
const OFFERS = ["--available", "claude:claude-fable-5-2,codex:gpt-6-2-sol"];
const reviewed = (implemented: string, seen: string, base = "$TIP"): readonly Row[] => [
  { event: "implementation", ...planned(implemented, base) },
  { ...round(0, "cut-a"), base, head: seen },
];
const planned = (head: string, base: string): Row => {
  const { event: _event, round: _round, outcome: _outcome, ...row } = round(0, "cut-a");
  return { ...row, base, head };
};

const PREFIXES = "preferences:\n  board:\n    state_prefixes:\n      needs-owner: [decide]\n";
export const answered: readonly Case[] = [
  ...foreignAnswers,
  ...namedRepoAnswers(ASSETS),
  ...ownerAnswers,
  ...grantPreviews,
  { name: "a question for the owner", plan: planOf("yes: ship it?", "pending") },
  { name: "a row waiting on the owner", plan: planOf("no", "needs owner") },
  {
    name: "a configured needs-owner state",
    assets: ASSETS + PREFIXES,
    plan: planOf("no", "decide"),
  },
  {
    name: "a plan the port cannot read",
    plan: planOf("no", "pending") + "  \u2028\n",
  },
  {
    name: "a label the plan spells",
    args: [...ROLE, "--ref", "Cut-A"],
    plan: planOf("yes: ship it?", "pending").replace("#7", "cut-a"),
  },
  {
    name: "an owner question over a range",
    plan: planOf("yes: ship it?", "pending").replace("#7", "#1-#2 and #5-#9"),
  },
  {
    name: "an owner question over a range with a repository",
    plan: planOf("yes: ship it?", "pending").replace("#7", "acme/orchard#5 - 9"),
  },

  ...otherAnswers(proven),
  ...resetAnswers(granting, [...ROLE, "--ref", "#7", ...RECEIPT]),
  ...trackedCases(ASSETS),
  ...trackedNotes(ASSETS, STALE, [0, 1, 2].map(proven)),
  ...[
    ["near its reset", 30, `"${stamp(24)}"`],
    ["early in its month", 5, `"${stamp(24 * 27)}"`],
    ["with a reset date", 30, `"${stamp(48).slice(0, 10)}"`],
    ["without a reset", 30, undefined],
    ["with a reset that is no date", 30, '"soon"'],
    ["with a reset past a month's end", 30, '"2027-02-30T00:00:00+00:00"'],
  ].map(([label, used, resets]) => ({
    name: `a monthly window ${String(label)}`,
    assets: monthlyPool(Number(used), resets === undefined ? undefined : String(resets)),
  })),
  ...[
    ["for an offered model", granting("claude-fable-5-2")],
    ["for one of its efforts", granting("claude-fable-5-2@max")],
    ["for a pool's models", granting('"claude:*"')],
    ["for another pool's models", granting('"gm:*"')],
    ["past its date", granting("{target: claude-fable-5-2, until: 2026-01-01T00:00:00+00:00}")],
    ["on this call", granting("{target: claude-fable-5-2, when: {risk: [low]}}")],
    ["off this call", granting(`{target: claude-fable-5-2, when: ${HARD}}`)],
    ["Python drops", granting("claude-fable-9", "{target: claude-fable-5-2, tier: fast}")],
  ].flatMap(([label, assets]) =>
    ["standard", "hard"].map((complexity) => ({
      name: `an approval ${String(label)} at ${complexity} work`,
      assets: String(assets),
      args: [...ROLE, "--ref", "#7", ...OFFERS, "--complexity", complexity],
    })),
  ),
  { name: "past a local plan: no remote HEAD", rows: reviewed("$HEAD", "$HEAD", "a".repeat(40)) },
  {
    name: "past a local plan: two remote HEADs",
    moved: true,
    forked: true,
    rows: reviewed("$HEAD", "$HEAD"),
  },
  {
    name: "past a local plan: an implementation with no review",
    moved: true,
    rows: reviewed("$HEAD", "$HEAD").slice(0, 1),
  },
  {
    name: "past a local plan: a review on another base",
    moved: true,
    rows: [
      ...reviewed("$HEAD", "$HEAD").slice(0, 1),
      ...reviewed("$HEAD", "$HEAD", "$HEAD").slice(1),
    ],
  },
  {
    name: "past a local plan: an implementation outside this history",
    moved: true,
    rows: reviewed("$SIDE", "$SIDE"),
  },
  { name: "a floor row" },
  { name: "the role left implicit", args: ["--ref", "#7"] },
  { name: "a receipt with a rubric", args: [...ROLE, "--ref", "item-1", ...RECEIPT] },
  {
    name: "a label at its cap",
    args: [...ROLE, "--ref", "cut-a"],
    rows: [0, 1, 2].map((at) => round(at, "cut-a")),
  },
  {
    name: "another repository's round under the number",
    args: [...ROLE, "--ref", PULL],
    rows: [foreign],
  },
  {
    name: "a cap after an advisory",
    args: [...ROLE, "--ref", PULL],
    rows: [...[0, 1, 2].map((at) => proven(at)), foreign],
  },
  { name: "a stale follow-up note", assets: ASSETS + STALE },
  {
    name: "a reviewer of the author's family",
    args: [...ROLE, "--ref", "#7", "--available", "claude:claude-opus-5-5"],
  },
  {
    name: "an owner question over ranges that leave the number out",
    plan: planOf("yes: ship it?", "pending").replace("#7", "#2-#4, #8-9, 2026-12-01, #5-2026"),
  },
  {
    name: "an unreadable plan that names the ref only in prose",
    plan: planOf("no", "pending").replace("| #7 |", "| #3 |") + "after #7\u2028\n",
  },
  { name: "a plan row that needs no owner", plan: planOf("no", "pending") },
  {
    name: "a closed plan's open question",
    plan: planOf("yes: ship it?", "pending", "<!-- orch:closed 2026-01-01 -->"),
  },
  {
    name: "a reviewer pool with model_efforts by canonical id",
    assets:
      "version: 1\nproviders:\n  - id: claude\n    status: ok\n  - id: codex\n    status: ok\n    model_efforts:\n      gpt-6-2-sol: [low, high]\n",
  },
  {
    name: "a reviewer pool with model_efforts by alias",
    assets:
      "version: 1\nproviders:\n  - id: claude\n    status: ok\n  - id: codex\n    status: ok\n    model_efforts:\n      gpt-6.2-sol: [high]\n",
  },
  {
    name: "usage and gate rows it drops unread",
    rows: [
      { event: "usage", ts: "2026-03-01T10:00:00+00:00", cost: 1.5e-3, run_key: "a\\b" },
      { event: "gate", ts: "2026-03-01T10:00:00+00:00", name: "x" },
    ],
  },
  {
    name: "a checkout moved past a tip no plan is based on",
    moved: true,
    rows: [{ event: "implementation", repo: "orchard", base: "a".repeat(40) }],
  },
];

for (const spec of answered)
  await test(`select answers ${spec.name}`, () => {
    const { python, result, before, after, marked } = both(spec);
    if (spec.expected === "silent")
      assert.doesNotMatch(python.stdout, pythonRegex("owner answer:|note: earlier decision"));
    else if (spec.expected !== undefined)
      assert.ok(python.stdout.includes(spec.expected), python.stdout);
    assert.equal(marked, after !== before);
    assert.equal(result.kind === "defer" ? result.reason : undefined, undefined);
    if (result.kind === "defer") return;
    assert.deepEqual(
      {
        code: result.exitCode,
        stderr: result.stderr,
        stdout: masked(result.stdout),
        ledger: after,
      },
      python,
    );
  });

const python = "--ref needs Python";

const deferred: ReadonlyArray<Case & { reason: string }> = [
  ...foreignDefers(ASSETS),
  ...otherDefers(proven),
  ...ownerDefers,
  ...trackedDefers(
    ASSETS,
    planOf("no", "pending", '<!-- orch:paused {"item A": "hold"} -->\n- Repo: acme/orchard'),
  ),
  { name: "a phase", args: [...ROLE, "--ref", "#7", "--phase", "plan"], reason: python },
  { name: "a current pick", args: [...ROLE, "--ref", "#7", "--current", "x:y"], reason: python },
  { name: "coordination", args: [...ROLE, "--ref", "#7", "--coordination", "1"], reason: python },
  { name: "another role", args: ["--role", "implementer", "--ref", "#7"], reason: python },
  {
    name: "a torn line in the ledger",
    damaged: { line: '{"event":"usage", broken' },
    reason: "ledger row needs Python",
  },
  {
    name: "a line that is no object in an archive",
    damaged: { line: "123", archive: true },
    reason: "ledger row needs Python",
  },
  {
    name: "a usage row with a number past Python's digit limit",
    damaged: { line: `{"event":"usage","n":1${"0".repeat(4300)}}` },
    reason: "non-finite JSON number",
  },
  {
    name: "a usage row past a digit limit the environment lowers",
    env: { PYTHONINTMAXSTRDIGITS: "640" },
    damaged: { line: `{"event":"usage","n":1${"0".repeat(699)}}` },
    reason: "non-finite JSON number",
  },
  {
    name: "a usage row with an escaped NUL",
    damaged: { line: '{"event":"usage","k":"\\u0000"}' },
    reason: "escaped NUL in JSON",
  },
  {
    name: "an owner question before the ledger is read",
    plan: planOf("yes: ship it?", "pending"),
    damaged: { line: '{"event":"usage", broken' },
    reason: "ledger row needs Python",
  },
  {
    name: "a claim-rules ref before the ledger is read",
    args: [...ROLE, "--ref", "r#7"],
    damaged: { line: '{"event":"usage", broken' },
    reason: "ref form needs the claim rules",
  },
  ...[false, true].map((archive) => ({
    name: `a local plan that could move here${archive ? ", from an archive" : ""}`,
    moved: true,
    rows: reviewed("$HEAD", "$HEAD"),
    damaged: {
      line: '{"event":"review-round","repo":"orchard","base":"$TIP","head":"$HEAD"}',
      archive,
    },
    reason: "a local plan may move its rounds here",
  })),
  {
    name: "an approval until a reset",
    assets: granting("{target: claude-fable-5-2, until: next-reset}"),
    reason: "a pending grant",
  },
  {
    name: "board options of the repository",
    policy: '- Board: {"state_prefixes":{"needs-owner":["decide"]}}\n',
    plan: planOf("no", "decide"),
    reason: "repository policy overrides Board options",
  },
  {
    name: "a named ref with rounds of its own",
    args: [...ROLE, "--ref", "PR-7"],
    rows: [{ ...round(0, "PR-7"), ref_identity: named("PR-7") }],
    reason: "an unverified number's own rounds mark the row",
  },
  {
    name: "a checkout whose own policy is unreadable",
    args: [...ROLE, "--ref", "#7", "--repo-dir", "../other"],
    locked: true,
    reason: "repository policy cannot be read",
  },
  ...(["mode", "directory", "dangling"] as const).map((broken) => ({
    name: `another checkout whose policy is broken: ${broken}`,
    args: [...ROLE, "--ref", "#7", "--repo", "acme/orchard", "--repo-dir", "../other"],
    broken,
    reason: "repository policy cannot be read",
  })),
  {
    name: "a plan that is not UTF-8",
    home: { "plans/q.md": new Uint8Array([0xff, 0xfe]) },
    reason: "plan is not readable UTF-8",
  },
  { name: "no risk", without: "--risk", reason: python },
  { name: "no complexity", without: "--complexity", reason: python },
  { name: "a blank ref", args: [...ROLE, "--ref", " "], reason: python },
  {
    name: "a reviewer pool with invalid model_efforts",
    assets:
      "version: 1\nproviders:\n  - id: claude\n    status: ok\n  - id: codex\n    status: ok\n    model_efforts: [low]\n",
    reason: "the assets file needs the full check",
  },
];

for (const spec of deferred)
  await test(`select defers ${spec.name}`, () => {
    const { python: oracle, result, before, after, marked } = both(spec);
    if (spec.expected !== undefined) {
      assert.equal(oracle.code, 0);
      const output = oracle.stdout;
      if (spec.expected === "silent")
        assert.ok(!output.includes("owner answer:") && !output.includes("note: earlier decision"));
      else assert.ok(output.includes(spec.expected), output);
      if (spec.expected === "owner answer:") assert.equal(oracle.ledger, before);
    }
    if (spec.oracle === "unmarked") {
      assert.equal(oracle.code, 0);
      assert.ok(!oracle.stdout.includes("advisory:") && !oracle.ledger.includes("ref_shadow"));
    }
    if (spec.oracle === "grant") {
      assert.equal(oracle.code, 0);
      assert.equal(oracle.stdout.includes("note: grant for claude-fable-5-2 skipped:"), true);
      assert.notEqual(oracle.ledger, before);
    }
    if (spec.oracle === "hold") {
      assert.equal(oracle.code, 3);
      assert.equal(oracle.ledger === before, true);
    }
    if (spec.oracle === "advisory") {
      assert.equal(oracle.stdout.includes("advisory:"), true);
      assert.equal(oracle.ledger.includes("ref_shadow"), true);
    }
    assert.equal(marked, false);
    assert.deepEqual(result, { kind: "defer", reason: spec.reason });
    assert.equal(after, before);
  });
