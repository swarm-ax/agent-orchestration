// Bounded re-read determinism, fail-closed predicate guards, and mixed Python/TS coexistence
// (§6.2) for E3-select (issue #618).
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { runSelect, type RoutingEnv, type RoutingResult } from "./entry.ts";
import { selectInvalidates } from "./select-tail.ts";

const ORCH_PY = join(import.meta.dirname, "../../../skills/agent-orchestration/scripts/orch.py");
const ENTRY_URL = new URL("./entry.ts", import.meta.url).href;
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

function createBox() {
  const root = mkdtempSync(join(tmpdir(), "select-coexist-"));
  const [home, work] = [join(root, "home"), join(root, "work")];
  mkdirSync(join(home, "plans"), { recursive: true });
  mkdirSync(work, { recursive: true });
  const assetsPath = join(home, "assets.yaml");
  const ledger = join(home, "ledger.jsonl");
  writeFileSync(assetsPath, BASE_ASSETS);
  writeFileSync(ledger, "");
  const env: Record<string, string | undefined> = {
    PATH: process.env.PATH,
    HOME: home,
    XDG_STATE_HOME: join(home, "state"),
    XDG_CACHE_HOME: join(home, "cache"),
    AGENT_ORCHESTRATION_ASSETS: assetsPath,
    LANG: "C.UTF-8",
    PYTHONDONTWRITEBYTECODE: "1",
    TZ: process.env.TZ,
    AO_HOST_ID: "test-host",
    GIT_CONFIG_NOSYSTEM: "1",
  };
  spawnSync("git", ["init", "-q"], { cwd: work, env });
  spawnSync("git", ["remote", "add", "origin", "https://github.com/acme/orchard.git"], {
    cwd: work,
    env,
  });
  writeFileSync(join(work, "AGENTS.md"), "## Orchestration\n\n- Repo-name: orchard\n");
  return { root, work, ledger, env: { cwd: work, assetsPath, repoRoot: work, env } as RoutingEnv };
}

await test("selectInvalidates fails closed on legacy_item_refs, repo_transfers, and empty repo", () => {
  type Assets = Parameters<typeof selectInvalidates>[0]["assets"];
  const disjoint = { event: "review-round", repo: "other-repo", ref: "#303", run_id: "r-1" };
  const mapOf = (key: string, val: unknown): Assets =>
    new Map([["preferences", new Map([["review", new Map([[key, val]])]])]]) as Assets;
  assert.equal(
    selectInvalidates({
      repo: "orchard",
      ref: "#101",
      assets: mapOf("legacy_item_refs", new Map([["a", ["b"]]])),
      runIds: [],
    })(disjoint),
    true,
  );
  assert.equal(
    selectInvalidates({
      repo: "orchard",
      ref: "#101",
      assets: mapOf("repo_transfers", new Map([["a", "b"]])),
      runIds: [],
    })(disjoint),
    true,
  );
  assert.equal(
    selectInvalidates({ repo: "", ref: "#101", assets: new Map(), runIds: [] })(disjoint),
    true,
  );
  // F5 direct predicate checks: linkedIssues, parent_row_id/amendment_of, resolves, 64-char prefix
  const withLink = selectInvalidates({
    repo: "orchard",
    ref: PULL,
    assets: new Map(),
    runIds: ["obs-1"],
    linkedIssues: ["github.com/acme/tracker#77"],
  });
  assert.equal(withLink({ event: "review-cap", repo: "tracker", ref: "#77" }), true);
  assert.equal(withLink({ event: "review-cap", repo: "tracker", ref: "#88" }), false);
  assert.equal(
    withLink({ event: "review-round", repo: "other", ref: "#99", parent_row_id: "p1" }),
    true,
  );
  assert.equal(
    withLink({ event: "review-round", repo: "other", ref: "#99", amendment_of: "a1" }),
    true,
  );
  assert.equal(
    withLink({ event: "review-round", repo: "other", ref: "#99", resolves: ["obs-1"] }),
    true,
  );
  assert.equal(
    withLink({ event: "review-round", repo: "other", ref: "#99", resolves: ["other-run"] }),
    false,
  );
  const p64 = "a".repeat(64);
  assert.equal(
    selectInvalidates({ repo: "orchard", ref: p64, assets: new Map(), runIds: [] })({
      event: "review-round",
      repo: "other",
      ref: `${p64}z`,
    }),
    true,
  );
});

await test("bounded re-read: two consecutive under-lock conflicts reload once then defer cleanly", () => {
  const box = createBox();
  try {
    const attempts: number[] = [];
    let reloads = 0;
    const argv = [...REVIEW_ARGS, "--ref", PULL, "--run-id", "auto"];
    const env: RoutingEnv = {
      ...box.env,
      selectHooks: {
        beforeLock: (attempt) => {
          attempts.push(attempt);
          appendFileSync(
            box.ledger,
            `${JSON.stringify({
              event: "review-round",
              ts: `2026-03-01T1${attempt}:00:00+00:00`,
              repo: "orchard",
              ref: PULL,
              run_id: `race-${attempt}`,
              ref_identity: {
                version: 1,
                authority: "github.com",
                repo_path: "acme/orchard",
                kind: "pr",
                item_id: "7",
                proof: { fetch: "github.com/acme/orchard" },
              },
              round: attempt + 1,
              outcome: "findings",
            })}\n`,
          );
        },
        onReload: () => {
          reloads += 1;
        },
      },
    };
    const res = runSelect(argv, env);
    assert.deepEqual(attempts, [0, 1]);
    assert.equal(reloads, 1);
    assert.deepEqual(res, { kind: "defer", reason: "the ledger changed meanwhile" });
    const receipts = readFileSync(box.ledger, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((r) => r["event"] === "select-receipt");
    assert.equal(receipts.length, 0);
  } finally {
    rmSync(box.root, { recursive: true, force: true });
  }
});

await test("§6.2 mixed Python and TS select coexistence on shared ledger and reviews.lock.sqlite", async () => {
  const box = createBox();
  try {
    const runTs = (ref: string): Promise<RoutingResult> =>
      new Promise((resolve, reject) => {
        const argv = [...REVIEW_ARGS, "--repo", "orchard", "--ref", ref, "--run-id", "auto"];
        const script = `import { runSelect } from ${JSON.stringify(ENTRY_URL)}; process.stdout.write(JSON.stringify(runSelect(${JSON.stringify(argv)}, ${JSON.stringify(box.env)})));`;
        const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
          cwd: box.work,
          env: box.env.env,
          stdio: ["ignore", "pipe", "pipe"],
        });
        let [out, err] = ["", ""];
        child.stdout.on("data", (d: Buffer) => (out += d.toString("utf8")));
        child.stderr.on("data", (d: Buffer) => (err += d.toString("utf8")));
        child.once("error", reject);
        child.once("close", (code) =>
          code === 0 ? resolve(JSON.parse(out) as RoutingResult) : reject(new Error(err)),
        );
      });
    const runPy = (ref: string): Promise<number | null> =>
      new Promise((resolve, reject) => {
        const argv = [
          "-S",
          ORCH_PY,
          "select",
          ...REVIEW_ARGS,
          "--repo",
          "orchard",
          "--ref",
          ref,
          "--run-id",
          "auto",
        ];
        const child = spawn("python3", argv, { cwd: box.work, env: box.env.env, stdio: "ignore" });
        child.once("error", reject);
        child.once("close", (code) => resolve(code));
      });
    const [tsResults, pyCodes] = await Promise.all([
      Promise.all(["#101", "#102", "#103"].map(runTs)),
      Promise.all(["#201", "#202", "#203"].map(runPy)),
    ]);
    for (const r of tsResults) {
      assert.equal(r.kind, "handled");
      assert.equal(r.exitCode, 0);
    }
    for (const code of pyCodes) assert.equal(code, 0);
    const receipts = readFileSync(box.ledger, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((r) => r["event"] === "select-receipt");
    assert.equal(receipts.length, 6);
    assert.deepEqual(receipts.map((r) => String(r["ref"])).sort(), [
      "#101",
      "#102",
      "#103",
      "#201",
      "#202",
      "#203",
    ]);
  } finally {
    rmSync(box.root, { recursive: true, force: true });
  }
});
