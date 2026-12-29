// End-to-end differential matrix (ledger-lock design §6.1 & §6.2) through the real `runSelect`
// command: fast(S0 -> S1) must equal fresh(S1) in exit code, hold reason, action stdout, defer
// reason, and ledger state; reload_count === 0 on disjoint writes and === 1 on relevant mutations.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { pythonRegex } from "../parity/regex.ts";
import { runSelect, type RoutingEnv, type RoutingResult } from "./entry.ts";

const BASE_ASSETS =
  "version: 1\nproviders:\n  - id: claude\n    status: ok\n  - id: codex\n    status: ok\n";
const REVIEW_ARGS = [
  "--role",
  "reviewer",
  "--available",
  "claude:claude-opus-5-5,codex:gpt-6-2-sol",
  "--implementer",
  "claude-opus-5-5",
  "--complexity",
  "standard",
  "--risk",
  "low",
];
const PULL = "github.com/acme/orchard#7";
const TS = pythonRegex('"ts":"[^"]*"', "g");
const KEY = pythonRegex('"idempotency_key":"[0-9a-f]{32}"', "g");
const IDS = pythonRegex("[0-9a-f]{32}", "g");
const masked = (text: string): string =>
  text.replaceAll(TS, '"ts":""').replaceAll(KEY, '"idempotency_key":""').replaceAll(IDS, "ID");
const jsonLine = (row: Record<string, unknown>): string => `${JSON.stringify(row)}\n`;
const appendRows =
  (...rows: Record<string, unknown>[]) =>
  (box: Box) => {
    for (const row of rows) appendFileSync(box.ledger, jsonLine(row));
  };

const provenId = (num: number, repoPath = "acme/orchard") => ({
  version: 1,
  authority: "github.com",
  repo_path: repoPath,
  kind: "pr",
  item_id: String(num),
  proof: { fetch: `github.com/${repoPath}` },
});
const shorthandId = (num: number) => ({
  version: 1,
  kind: "unverified",
  item_kind: "unknown",
  item_id: String(num),
  claim: "",
});
const provenRound = (at: number, num = 7, runId = `run-${at}0`): Record<string, unknown> => ({
  event: "review-round",
  ts: `2026-03-01T1${at}:00:00+00:00`,
  repo: "orchard",
  ref: `github.com/acme/orchard#${num}`,
  run_id: runId,
  ref_identity: provenId(num),
  round: at + 1,
  outcome: "findings",
});

type Box = {
  root: string;
  home: string;
  work: string;
  ledger: string;
  tip: string;
  env: RoutingEnv;
};
type Setup = {
  assets?: string;
  rows?: readonly Record<string, unknown>[];
  archive?: string;
  moved?: boolean;
};

function makeEnv(home: string): Record<string, string | undefined> {
  return {
    PATH: process.env.PATH,
    HOME: home,
    XDG_STATE_HOME: join(home, "state"),
    XDG_CACHE_HOME: join(home, "cache"),
    AGENT_ORCHESTRATION_ASSETS: join(home, "assets.yaml"),
    LANG: "C.UTF-8",
    PYTHONDONTWRITEBYTECODE: "1",
    TZ: process.env.TZ,
    AO_HOST_ID: "test-host",
    GIT_CONFIG_NOSYSTEM: "1",
  };
}

function moveCheckoutPastOrigin(cwd: string, env: Record<string, string | undefined>): string {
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
  return tip;
}

function createBox(setup: Setup = {}): Box {
  const root = mkdtempSync(join(tmpdir(), "select-tail-matrix-"));
  const [home, work] = [join(root, "home"), join(root, "work")];
  mkdirSync(join(home, "plans"), { recursive: true });
  mkdirSync(work, { recursive: true });
  writeFileSync(join(home, "assets.yaml"), setup.assets ?? BASE_ASSETS);
  const ledger = join(home, "ledger.jsonl");
  writeFileSync(ledger, (setup.rows ?? []).map(jsonLine).join(""));
  if (setup.archive !== undefined)
    writeFileSync(`${ledger}.archive-0000000000000001`, setup.archive);
  const env = makeEnv(home);
  spawnSync("git", ["init", "-q"], { cwd: work, env });
  spawnSync("git", ["remote", "add", "origin", "https://github.com/acme/orchard.git"], {
    cwd: work,
    env,
  });
  writeFileSync(join(work, "AGENTS.md"), "## Orchestration\n\n- Repo-name: orchard\n");
  const tip = setup.moved === true ? moveCheckoutPastOrigin(work, env) : "";
  return {
    root,
    home,
    work,
    ledger,
    tip,
    env: { cwd: work, assetsPath: join(home, "assets.yaml"), repoRoot: work, env },
  };
}

function cloneBox(box: Box): Box {
  const root = `${box.root}-fresh`;
  cpSync(box.root, root, { recursive: true });
  const [home, work] = [join(root, "home"), join(root, "work")];
  return {
    root,
    home,
    work,
    ledger: join(home, "ledger.jsonl"),
    tip: box.tip,
    env: { cwd: work, assetsPath: join(home, "assets.yaml"), repoRoot: work, env: makeEnv(home) },
  };
}

const normalizeResult = (res: RoutingResult): RoutingResult =>
  res.kind === "defer" ? res : { ...res, stdout: masked(res.stdout) };

type Cell = {
  name: string;
  ref: string;
  runId?: string | null;
  setup?: Setup;
  mutate: (box: Box) => void;
  expectReloads: 0 | 1;
};

const cell = (
  name: string,
  ref: string,
  expectReloads: 0 | 1,
  mutate: (box: Box) => void,
  extra?: { runId?: string | null; setup?: Setup },
): Cell => ({ name, ref, expectReloads, mutate, ...extra });

const ALIAS_ASSETS = `${BASE_ASSETS}preferences:\n  ledger:\n    repo_aliases:\n      old-orchard: orchard\n`;
const LEGACY_ASSETS = `${BASE_ASSETS}preferences:\n  review:\n    legacy_item_refs:\n      "github.com/acme/orchard#7": ["orchard:old-7"]\n`;
const TRANSFER_ASSETS = `${BASE_ASSETS}preferences:\n  review:\n    repo_transfers:\n      old-orchard: orchard\n`;
const PLAN_OWNER =
  "# P\n\n## Current state\n| ID | Item | PR/issue | State | Needs owner | Note | After | Updated |\n| --- | --- | --- | --- | --- | --- | --- | --- |\n| A | work | github.com/acme/orchard#101 | pending | yes: ship? | | | |\n";

const MATRIX: readonly Cell[] = [
  cell(
    "disjoint: usage row with same PR and run_id",
    "#101",
    0,
    appendRows({ event: "usage", repo: "orchard", ref: "#101", run_id: "sel-1" }),
    { runId: "sel-1" },
  ),
  cell(
    "disjoint: gate and quota-sample rows",
    "#101",
    0,
    appendRows(
      { event: "gate", repo: "orchard", ref: "#101" },
      { event: "quota-sample", provider: "codex" },
    ),
  ),
  cell(
    "disjoint: stalled-tick, board-nudge, runtime-evidence without ref",
    "#101",
    0,
    appendRows(
      { event: "stalled-tick", classification: "stalled" },
      { event: "board-nudge", repo: "orchard" },
      { event: "runtime-evidence", probe: "ok" },
    ),
  ),
  cell(
    "disjoint: same-repo shorthand select-receipt for another PR",
    "#101",
    0,
    appendRows({
      event: "select-receipt",
      repo: "orchard",
      ref: "#202",
      run_id: "o-0",
      ref_identity: shorthandId(202),
    }),
  ),
  cell(
    "disjoint: same-repo forge review-round for another PR",
    PULL,
    0,
    appendRows(provenRound(0, 99, "other-round-99")),
  ),
  cell(
    "disjoint: other-repo select-receipt, complete, review-round, retro",
    "#101",
    0,
    appendRows(
      { event: "select-receipt", repo: "other-repo", ref: "#303", run_id: "o-1" },
      { event: "complete", repo: "other-repo", ref: "#304", run_id: "o-2" },
      { event: "review-round", repo: "other-repo", ref: "#305", run_id: "o-3" },
      { event: "retro", repo: "other-repo" },
    ),
  ),
  cell(
    "disjoint: local ref target with unrelated other-repo numbered PR",
    "feat-x",
    0,
    appendRows({ event: "review-round", repo: "other-repo", ref: "#303", run_id: "o-4" }),
  ),
  cell(
    "disjoint: archive with usage/blank lines + live ledger (seen.pos = batch.line_count)",
    PULL,
    0,
    appendRows(provenRound(0, 88, "disjoint-88")),
    {
      setup: {
        archive: `${jsonLine({ event: "usage", n: 1 })}\n${jsonLine(provenRound(0, 7, "arch-0"))}`,
        rows: [provenRound(1, 7, "live-1")],
      },
    },
  ),
  cell(
    "relevant: 3rd review-round reaches cap (exit 3 hold)",
    PULL,
    1,
    appendRows(provenRound(2)),
    {
      setup: { rows: [provenRound(0), provenRound(1)] },
    },
  ),
  cell(
    "relevant: review-cap for same PR fails closed",
    "#101",
    1,
    appendRows({ event: "review-cap", repo: "orchard", ref: "#101" }),
  ),
  cell(
    "relevant: complete for same PR triggers re-read",
    "#101",
    1,
    appendRows({ event: "complete", repo: "orchard", ref: "#101" }),
  ),
  cell(
    "relevant: duplicate explicit --run-id on different repo/PR",
    "#101",
    1,
    appendRows({
      event: "select-receipt",
      repo: "other-repo",
      ref: "#303",
      run_id: "fixed-run-99",
    }),
    { runId: "fixed-run-99" },
  ),
  cell(
    "relevant: moved_review matching observed round run_id in another repo",
    PULL,
    1,
    appendRows({
      event: "review-round",
      repo: "other-repo",
      ref: "#999",
      run_id: "observed-run-7",
    }),
    { setup: { rows: [provenRound(0, 7, "observed-run-7")] } },
  ),
  cell(
    "relevant: cross-repo ref_shadow (#7 in another repo adds advisory + ref_shadow)",
    PULL,
    1,
    appendRows({ event: "review-round", repo: "grove", ref: "#7", round: 1, result: "clean" }),
  ),
  cell(
    "relevant: cross-repo same local ref (feat-x)",
    "feat-x",
    1,
    appendRows({ event: "review-round", repo: "other-repo", ref: "feat-x" }),
  ),
  cell(
    "relevant: cross-repo local substring (feat-x2 vs feat-x)",
    "feat-x",
    1,
    appendRows({ event: "review-round", repo: "other-repo", ref: "feat-x2" }),
  ),
  cell(
    "relevant: cross-repo reverse local prefix (feat-x vs feat-x2)",
    "feat-x2",
    1,
    appendRows({ event: "review-round", repo: "other-repo", ref: "feat-x" }),
  ),
  cell(
    "relevant: 63-char prefix collision across repos",
    "a".repeat(63),
    1,
    appendRows({ event: "review-round", repo: "other-repo", ref: `${"a".repeat(63)}b` }),
  ),
  cell(
    "relevant: percent-escaped ref (%23101) in another repo",
    "#101",
    1,
    appendRows({ event: "review-round", repo: "other-repo", ref: "%23101" }),
  ),
  cell(
    "relevant: same-repo select-receipt without ref",
    "#101",
    1,
    appendRows({ event: "select-receipt", repo: "orchard", run_id: "no-ref-1" }),
  ),
  cell(
    "relevant: same-repo local ref against numbered target",
    "#101",
    1,
    appendRows({ event: "review-round", repo: "orchard", ref: "feat-x" }),
  ),
  cell("relevant: same-repo retro", "#101", 1, appendRows({ event: "retro", repo: "orchard" })),
  cell(
    "relevant: repo_aliases maps old-orchard to orchard",
    "#101",
    1,
    appendRows({ event: "review-cap", repo: "old-orchard", ref: "#101" }),
    { setup: { assets: ALIAS_ASSETS } },
  ),
  cell(
    "relevant: legacy_item_refs defers consistently with fresh read",
    "#101",
    0,
    appendRows({ event: "review-round", repo: "other-repo", ref: "#303" }),
    { setup: { assets: LEGACY_ASSETS } },
  ),
  cell(
    "relevant: repo_transfers defers consistently with fresh read",
    "#101",
    0,
    appendRows({ event: "review-round", repo: "other-repo", ref: "#303" }),
    { setup: { assets: TRANSFER_ASSETS } },
  ),
  cell(
    "relevant: REPO_REF_OPTIONAL with ref or missing repo",
    "#101",
    1,
    appendRows({ event: "board-nudge", ref: "#101" }),
  ),
  cell(
    "relevant: global identity-correction event",
    "#101",
    1,
    appendRows({ event: "identity-correction", repo: "other-repo", ref: "#999" }),
  ),
  cell(
    "relevant: global capacity event",
    "#101",
    1,
    appendRows({ event: "capacity", provider: "codex" }),
  ),
  cell(
    "relevant: unknown future event fails closed",
    "#101",
    1,
    appendRows({ event: "future-governance-event", repo: "other-repo", ref: "#999" }),
  ),
  cell(
    "relevant: plan transfer implementation matching origin/HEAD tip",
    "#101",
    1,
    (box) =>
      appendFileSync(
        box.ledger,
        jsonLine({ event: "implementation", repo: "other-repo", ref: "#999", base: box.tip }),
      ),
    { setup: { moved: true } },
  ),
  cell("relevant: concurrent edit to AGENTS.md adding Board block", "#101", 1, (box) =>
    appendFileSync(
      join(box.work, "AGENTS.md"),
      '- Board: {"state_prefixes":{"needs-owner":["decide"]}}\n',
    ),
  ),
  cell(
    "relevant: concurrent edit to plans/p.md adding owner question",
    "github.com/acme/orchard#101",
    1,
    (box) => writeFileSync(join(box.home, "plans/p.md"), PLAN_OWNER),
  ),
  cell("relevant: concurrent edit to assets.yaml", "#101", 1, (box) =>
    writeFileSync(
      join(box.home, "assets.yaml"),
      "version: 1\nproviders:\n  - id: claude\n    status: ok\n  - id: codex\n    status: exhausted\n",
    ),
  ),
  cell("relevant: concurrent git HEAD change", "#101", 1, (box) =>
    writeFileSync(join(box.work, ".git/HEAD"), "ref: refs/heads/elsewhere\n"),
  ),
  cell("relevant: physical rotation of ledger.jsonl", "#101", 1, (box) => {
    renameSync(box.ledger, `${box.ledger}.archive-0000000000000001`);
    writeFileSync(box.ledger, "");
  }),
  cell("relevant: physical malformed JSON line in tail", "#101", 1, (box) =>
    appendFileSync(box.ledger, '{"event":"usage", broken\n'),
  ),
  cell("disjoint: CRLF usage line in tail", "#101", 0, (box) =>
    appendFileSync(box.ledger, '{"event":"usage"}\r\n'),
  ),
  cell(
    "relevant: select-floor path (no --run-id) with review-cap",
    "#101",
    1,
    appendRows({ event: "review-cap", repo: "orchard", ref: "#101" }),
    { runId: null },
  ),
];

for (const entry of MATRIX) {
  await test(`§6.1 matrix: ${entry.name}`, () => {
    const fastBox = createBox(entry.setup);
    const freshBox = cloneBox(fastBox);
    try {
      const runFlag = entry.runId === null ? [] : ["--run-id", entry.runId ?? "auto"];
      const argv = [...REVIEW_ARGS, "--ref", entry.ref, ...runFlag];
      const state = { reloads: 0, mutated: false };
      const fastEnv: RoutingEnv = {
        ...fastBox.env,
        selectHooks: {
          beforeLock: (attempt) => {
            if (attempt === 0) {
              entry.mutate(fastBox);
              state.mutated = true;
            }
          },
          onReload: () => {
            state.reloads += 1;
          },
        },
      };
      const fast = normalizeResult(runSelect(argv, fastEnv));
      if (!state.mutated) entry.mutate(fastBox);
      entry.mutate(freshBox);
      const fresh = normalizeResult(runSelect(argv, freshBox.env));

      assert.equal(state.reloads, entry.expectReloads, `reload_count mismatch for ${entry.name}`);
      assert.deepEqual(fast, fresh, `fast(S0->S1) diverged from fresh(S1) for ${entry.name}`);
      assert.equal(
        masked(readFileSync(fastBox.ledger, "utf8")),
        masked(readFileSync(freshBox.ledger, "utf8")),
        `ledger state diverged for ${entry.name}`,
      );
    } finally {
      rmSync(fastBox.root, { recursive: true, force: true });
      rmSync(freshBox.root, { recursive: true, force: true });
    }
  });
}
