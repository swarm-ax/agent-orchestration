// Synthetic repo and frozen Python writer fixture for `scope-related.process.test.ts`.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

import { skillFile } from "../../skill-dir.ts";
import { tree } from "../../slice-router/host-shape/tree.ts";
import { runScopeCommand } from "./scope-cli.ts";

const SKILL_VERSION = readFileSync(skillFile("SKILL.md"), "utf8")
  .split("\n")
  .find((line) => line.startsWith('  version: "'))
  ?.split('"')[1];
if (SKILL_VERSION === undefined) throw new Error("metadata.version not found in SKILL.md");

export type Row = Record<string, unknown>;
export type WriterMode = "default" | "split" | "anonymous" | "direct" | "legacy";

const scripts = resolve(import.meta.dirname, "../../../../skills/agent-orchestration/scripts");
const DRIVER =
  "import contextlib,io,json,sys,uuid\nsys.path.insert(0,sys.argv[1])\n" +
  "uuid.uuid4=lambda:uuid.UUID(hex=sys.argv[3])\nimport orch\nout=io.StringIO()\n" +
  "with contextlib.redirect_stdout(out): code=orch.main(json.loads(sys.argv[2]))\n" +
  "sys.stdout.write(json.dumps([code,out.getvalue()]))\n";
export const ASSETS =
  "providers:\n  - id: claude\n    models:\n      - id: claude-opus-5-5\n" +
  "        effort: [low, medium, high]\n        status: available\n" +
  "preferences:\n  review:\n    max_rounds: 3\n";
export const ITEM = "github.com/acme/widget#12";
export const TS = "2026-11-01T00:00:00+00:00";

export const readRows = (path: string): Row[] =>
  readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Row);

export const prForge = (path: string, num: string): Row => ({
  version: 1,
  authority: "github.com",
  repo_path: path,
  kind: "pr",
  item_id: num,
  proof: { fetch: `github.com/${path}` },
});
export const leg = (event: string, over: Row = {}): Row => ({
  event,
  repo: "widget",
  ts: TS,
  ...over,
});
export const storeMeta = (k: string): Row => ({
  idempotency_key: k.repeat(32),
  host_id: "fixture",
  skill_version: SKILL_VERSION,
});
export const foreignRound = (ref: string, repo = "other"): Row => ({
  event: "review-round",
  repo,
  ref,
  base: "a".repeat(40),
  head: "b".repeat(40),
  result: "clean",
  run_id: "for-1",
  ts: TS,
});

export type RepoHandle = {
  dir: string;
  base: string;
  head: string;
  g: (...args: string[]) => string;
};
export type ParityOpts = {
  ref?: string | undefined;
  repo?: RepoHandle | undefined;
  assets?: string | undefined;
  extraEnv?: Record<string, string> | undefined;
  full?: true | undefined;
  expectDefer?: true | undefined;
  expectPyCode?: number | undefined;
};
export type ScopeFixture = {
  box: string;
  mainRepo: RepoHandle;
  missingOpts: Record<string, string | null>;
  makeRepo: (name: string, remote?: string, policy?: string) => RepoHandle;
  writerSelect: (item: string, prior?: Row[]) => Row;
  writerCheck: (item: string, extra?: Record<string, string | null>, mode?: WriterMode) => Row;
  writerScopeRow: (ref: string, repoInfo?: RepoHandle) => Row;
  ownRound: (n: number, ref?: string, id?: Row) => Row;
  runParity: (label: string, history: Row[], opts?: ParityOpts) => void;
  cleanup: () => void;
};

export function createScopeFixture(): ScopeFixture {
  const box = mkdtempSync(join(tmpdir(), "ao-scope-related-"));
  const home = join(box, "home");
  mkdirSync(home);
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    HOME: home,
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
  const makeRepo = (
    name: string,
    remote = "https://github.com/acme/widget.git",
    policy?: string,
  ) => {
    const dir = join(box, name);
    mkdirSync(dir, { recursive: true });
    const g = (...args: string[]) =>
      execFileSync("git", args, { cwd: dir, env, encoding: "utf8" }).trim();
    g("init", "-q", "-b", "main", "--template=");
    if (policy !== undefined) {
      mkdirSync(join(dir, ".agents"), { recursive: true });
      writeFileSync(join(dir, ".agents/orchestration.md"), policy);
      g("add", ".agents");
    }
    g("commit", "-q", "--allow-empty", "-m", "base");
    const base = g("rev-parse", "HEAD");
    g("commit", "-q", "--allow-empty", "-m", "head");
    const head = g("rev-parse", "HEAD");
    g("remote", "add", "origin", remote);
    return { dir, base, head, g };
  };
  const mainRepo = makeRepo("widget");
  const assetsPath = join(box, "assets.yaml");
  writeFileSync(assetsPath, ASSETS);
  const pyOrch = (
    argv: string[],
    cwd: string,
    extra: Record<string, string> = {},
    uuid = "0".repeat(32),
  ) => {
    const res = spawnSync("python3", ["-c", DRIVER, scripts, JSON.stringify(argv), uuid], {
      cwd,
      env: { ...env, AO_ENGINE: "python", PYTHONDONTWRITEBYTECODE: "1", ...extra },
      encoding: "utf8",
    });
    assert.equal(res.status, 0, res.stderr);
    const [code, out] = JSON.parse(res.stdout) as [number, string];
    return { code, out, stderr: res.stderr };
  };
  const writeHistoryRows = (
    item: string,
    prior: Row[],
    extraFlags: Record<string, string | null>,
    mode: WriterMode = "default",
  ): Row[] => {
    const scratch = mkdtempSync(join(box, "writer-"));
    const wHome = join(scratch, "home");
    mkdirSync(wHome);
    const wAssets = join(wHome, "assets.yaml");
    const wLedger = join(wHome, "ledger.jsonl");
    writeFileSync(
      wAssets,
      mode === "split"
        ? ASSETS.replace("preferences:\n", "preferences:\n  ledger: {layout: split}\n")
        : ASSETS,
    );
    if (mode === "split") writeFileSync(wLedger + ".order", "S");
    const unv = { version: 1, kind: "unverified", item_kind: "unknown", item_id: item, claim: "" };
    const rung = "claude:claude-opus-5-5@high";
    const oldReceipt: Row = {
      event: "select-receipt",
      repo: "widget",
      ref: `#${item}`,
      role: "reviewer",
      complexity: "standard",
      risk: "low",
      rubric: null,
      rung,
      service_tier: "default",
      candidates: [rung],
      provider_instance: "claude",
      score_breakdown: { [rung]: { capability: 2.0, measured_cost: [1, 2.5] } },
      provisional: false,
      run_id: "old-1",
      exact_shorthand: true,
      ref_identity: unv,
      task_shape: "x",
      quota_reason_mask: 0,
      host_id: "fixture",
      skill_version: "1.0.0",
      idempotency_key: "0".repeat(32),
      ts: "2026-12-01T00:00:00+00:00",
    };
    const bind: Row[] =
      mode === "legacy" ? [{ ...oldReceipt, event: "select", worker_run: "old-run" }] : [];
    writeFileSync(
      wLedger,
      [oldReceipt, ...prior, ...bind].map((r) => JSON.stringify(r) + "\n").join(""),
    );
    const baseFlags: Record<string, string | null> = {
      "--assets": wAssets,
      "--ledger": wLedger,
      "--repo-dir": mainRepo.dir,
      "--ref": `#${item}`,
      "--role": "reviewer",
      "--selection": mode === "direct" ? null : "old-1",
      "--worker-run": mode === "direct" ? null : "old-run",
      "--expected": mode === "direct" ? rung : null,
      "--provider": "claude",
      "--model": "claude-opus-5-5",
      "--effort": "high",
      "--service-tier": "default",
      "--now": "2026-12-01T00:05:00Z",
      ...extraFlags,
    };
    const argv = [
      "dispatch-check",
      ...Object.entries(baseFlags).flatMap(([k, v]) => (v === null ? [] : [k, v])),
    ];
    const extraEnv: Record<string, string> =
      mode === "anonymous"
        ? { HOME: wHome, T3CODE_THREAD_ID: "", AO_HOST_ID: "", XDG_STATE_HOME: wAssets }
        : { HOME: wHome, XDG_STATE_HOME: join(wHome, "state") };
    pyOrch(argv, mainRepo.dir, extraEnv);
    return readRows(wLedger);
  };
  const missingOpts: Record<string, string | null> = {
    "--provider": null,
    "--model": null,
    "--effort": null,
    "--service-tier": null,
    "--executed-model": "claude-opus-5-5",
  };
  const writerSelect = (item: string, prior: Row[] = []): Row => {
    const row = writeHistoryRows(item, prior, missingOpts).find((r) => r.event === "select");
    assert.ok(
      row &&
        row.exact_run === true &&
        row.exact_shorthand === true &&
        Array.isArray(row.ref_shadow),
    );
    return row;
  };
  const writerCheck = (
    item: string,
    extra: Record<string, string | null> = {},
    mode: WriterMode = "default",
  ): Row => {
    const row = writeHistoryRows(item, [], extra, mode).find((r) => r.event === "dispatch-check");
    assert.ok(row);
    return row;
  };
  const writerScopeRow = (ref: string, repoInfo = mainRepo): Row => {
    const ledger = join(box, `seed-scope-${Math.random().toString(16).slice(2)}.jsonl`);
    writeFileSync(ledger, "");
    const r = pyOrch(
      [
        "scope",
        "--repo",
        repoInfo.dir,
        "--base",
        repoInfo.base,
        "--head",
        repoInfo.head,
        "--ref",
        ref,
        "--assets",
        assetsPath,
        "--ledger",
        ledger,
        "--now",
        "2026-12-01T00:00:00Z",
        "--author-role",
        "implementer",
        "--author",
        "claude:claude-opus-5-5@high",
      ],
      repoInfo.dir,
    );
    assert.equal(r.code, 0, r.out);
    const [written] = readRows(ledger);
    assert.ok(written);
    return written;
  };
  const ownRound = (n: number, ref = ITEM, id: Row = prForge("acme/widget", "12")): Row => ({
    event: "review-round",
    repo: "widget",
    ref,
    base: mainRepo.base,
    head: mainRepo.head,
    result: "clean",
    run_id: `rev-${String(n)}`,
    ref_identity: id,
    ts: TS,
  });
  let seq = 0;
  const runParity = (label: string, history: Row[], opts: ParityOpts = {}): void => {
    const targetRepo = opts.repo ?? mainRepo;
    const path = join(box, `case-${String(seq++)}.jsonl`);
    const seed = history.map((r) => JSON.stringify(r) + "\n").join("");
    writeFileSync(path, seed);
    const argv = [
      "--repo",
      targetRepo.dir,
      "--base",
      targetRepo.base,
      "--head",
      targetRepo.head,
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
      "claude:claude-opus-5-5@high",
      ...(opts.full ? ["--full"] : []),
    ];
    const callerEnv = { ...env, ...opts.extraEnv, AO_ENGINE: "ts", AO_ALLOW_PYTHON: "0" };
    const snapshot = opts.expectDefer ? tree(box) : undefined;
    const result = runScopeCommand(Object.freeze(argv), { cwd: targetRepo.dir, env: callerEnv });
    if (opts.expectDefer) {
      assert.deepEqual(result, { status: "defer", reason: "scope receipt identity" }, label);
      assert.deepEqual(tree(box), snapshot, `${label}: deferred call modified files`);
      if (opts.expectPyCode !== undefined) {
        const py = pyOrch(["scope", ...argv], targetRepo.dir, opts.extraEnv);
        assert.equal(py.code, opts.expectPyCode, `${label}: ${py.out}`);
      }
      return;
    }
    assert.equal(result.status, "handled", `${label}: ${JSON.stringify(result)}`);
    const actualBytes = readFileSync(path, "utf8");
    const written = readRows(path).slice(history.length);
    const key =
      typeof written[0]?.idempotency_key === "string" ? written[0].idempotency_key : "0".repeat(32);
    writeFileSync(path, seed);
    const py = pyOrch(["scope", ...argv], targetRepo.dir, opts.extraEnv, key);
    assert.deepEqual(
      [result.exitCode, result.stdout, result.stderr],
      [py.code, py.out, py.stderr],
      label,
    );
    assert.equal(actualBytes, readFileSync(path, "utf8"), `${label}: written file differs`);
  };
  return {
    box,
    mainRepo,
    missingOpts,
    makeRepo,
    writerSelect,
    writerCheck,
    writerScopeRow,
    ownRound,
    runParity,
    cleanup: (): void => rmSync(box, { recursive: true, force: true }),
  };
}

if (import.meta.main) {
  void test("scope-related harness builds real Python writer rows", () => {
    const fx = createScopeFixture();
    try {
      const row = fx.writerSelect("12");
      assert.equal(row.event, "select");
      assert.equal(row.exact_shorthand, true);
    } finally {
      fx.cleanup();
    }
  });
}
