// Bounded re-read determinism, fail-closed predicate guards, and mixed Python/TS coexistence
// (§6.2) for E3-select (issue #618).
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  appendFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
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

await test("bounded re-read: three consecutive under-lock conflicts reload twice then defer cleanly", () => {
  const box = createBox();
  try {
    const attempts: number[] = [];
    const lockMeter = { waitMs: 0, attempts: 0 };
    let reloads = 0;
    const argv = [...REVIEW_ARGS, "--ref", PULL, "--run-id", "auto"];
    const env: RoutingEnv = {
      ...box.env,
      lockMeter,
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
    assert.deepEqual(attempts, [0, 1, 2]);
    assert.equal(reloads, 2);
    // The deferred call still counts its tries, and no wait: nobody else held a lock.
    assert.deepEqual(lockMeter, { waitMs: 0, attempts: 3 });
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
        const child = spawn("python3", argv, {
          cwd: box.work,
          env: { ...box.env.env, _AO_HANDED_OFF: "1" },
          stdio: "ignore",
        });
        child.once("error", reject);
        child.once("close", (code) => resolve(code));
      });
    const [tsResults, pyCodes] = await Promise.all([
      Promise.all(["#101", "#102", "#103"].map(runTs)),
      Promise.all(["#201", "#202", "#203"].map(runPy)),
    ]);
    for (const r of tsResults) {
      assert.equal(r.kind, "handled", r.kind === "defer" ? r.reason : undefined);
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

function gitCmd(cwd: string, env: RoutingEnv["env"], args: string[], input?: string): string {
  const res = spawnSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args],
    { cwd, env, input, encoding: "utf8" },
  );
  assert.equal(res.status, 0, `git ${args.join(" ")} failed: ${res.stderr}`);
  return res.stdout.trim();
}

function pySelectCode(work: string, env: RoutingEnv["env"], argv: readonly string[]): number {
  const res = spawnSync("python3", ["-S", ORCH_PY, "select", ...argv], {
    cwd: work,
    env: { ...env, _AO_HANDED_OFF: "1" },
    encoding: "utf8",
  });
  return res.status ?? -1;
}

function cloneCoexistBox(box: ReturnType<typeof createBox>) {
  const root = `${box.root}-fresh`;
  cpSync(box.root, root, { recursive: true });
  const [home, work] = [join(root, "home"), join(root, "work")];
  const assetsPath = join(home, "assets.yaml");
  const ledger = join(home, "ledger.jsonl");
  const env: Record<string, string | undefined> = {
    ...box.env.env,
    HOME: home,
    XDG_STATE_HOME: join(home, "state"),
    XDG_CACHE_HOME: join(home, "cache"),
    AGENT_ORCHESTRATION_ASSETS: assetsPath,
  };
  return { root, work, ledger, env: { cwd: work, assetsPath, repoRoot: work, env } as RoutingEnv };
}

await test("R3-1: foreign review-round with 4301-digit integer before lock defers like fresh read (Python exits 3)", () => {
  const box = createBox();
  const freshBox = cloneCoexistBox(box);
  try {
    const argv = [...REVIEW_ARGS, "--ref", "#101", "--run-id", "auto"];
    const hugeRow = `{"event":"review-round","ts":"2026-03-01T10:00:00+00:00","repo":"other-repo","ref":"#999","big":${"9".repeat(4301)}}\n`;
    let reloads = 0;
    const fast = runSelect(argv, {
      ...box.env,
      selectHooks: {
        beforeLock: (attempt) => {
          if (attempt === 0) appendFileSync(box.ledger, hugeRow);
        },
        onReload: () => {
          reloads += 1;
        },
      },
    });
    appendFileSync(freshBox.ledger, hugeRow);
    const fresh = runSelect(argv, freshBox.env);
    assert.equal(reloads, 1);
    assert.equal(fast.kind, "defer", `expected defer, got ${JSON.stringify(fast)}`);
    assert.deepEqual(fast, fresh);
    assert.equal(readFileSync(box.ledger, "utf8"), hugeRow);
    assert.equal(pySelectCode(freshBox.work, freshBox.env.env, argv), 3);
  } finally {
    rmSync(box.root, { recursive: true, force: true });
    rmSync(freshBox.root, { recursive: true, force: true });
  }
});

await test("R3-2: foreign same-number round with shallow ancestor removed before lock defers (Python exits 3)", () => {
  const box = createBox();
  const freshBox = cloneCoexistBox(box);
  const setupRepo = (b: ReturnType<typeof createBox>) => {
    const policy = (name: string) =>
      `## Orchestration\n\n- Repo-name: ${name}\n- Review-options: {"max_rounds": 1}\n`;
    writeFileSync(join(b.work, "AGENTS.md"), policy("grove"));
    gitCmd(b.work, b.env.env, ["add", "AGENTS.md"]);
    gitCmd(b.work, b.env.env, ["commit", "-q", "-m", "old-name"]);
    writeFileSync(join(b.work, "AGENTS.md"), policy("orchard"));
    gitCmd(b.work, b.env.env, ["add", "AGENTS.md"]);
    gitCmd(b.work, b.env.env, ["commit", "-q", "-m", "new-name"]);
    const head = gitCmd(b.work, b.env.env, ["rev-parse", "HEAD"]);
    writeFileSync(join(b.work, ".git", "shallow"), `${head}\n`);
    writeFileSync(
      b.ledger,
      `${JSON.stringify({ event: "review-round", ts: "2026-03-01T10:00:00+00:00", repo: "grove", ref: "#7", round: 1, outcome: "findings" })}\n`,
    );
  };
  try {
    setupRepo(box);
    setupRepo(freshBox);
    const argv = [...REVIEW_ARGS, "--ref", PULL, "--run-id", "auto"];
    const beforeLedger = readFileSync(box.ledger, "utf8");
    const fast = runSelect(argv, {
      ...box.env,
      selectHooks: {
        beforeLock: (attempt) => {
          if (attempt === 0) unlinkSync(join(box.work, ".git", "shallow"));
        },
      },
    });
    unlinkSync(join(freshBox.work, ".git", "shallow"));
    const fresh = runSelect(argv, freshBox.env);
    assert.equal(fast.kind, "defer", `expected defer, got ${JSON.stringify(fast)}`);
    assert.equal(fresh.kind, "defer", `expected defer, got ${JSON.stringify(fresh)}`);
    assert.equal(readFileSync(box.ledger, "utf8"), beforeLedger);
    assert.equal(pySelectCode(freshBox.work, freshBox.env.env, argv), 3);
  } finally {
    rmSync(box.root, { recursive: true, force: true });
    rmSync(freshBox.root, { recursive: true, force: true });
  }
});

await test("R3-3: foreign same-number round with missing head commit written before lock defers (Python exits 3)", () => {
  const box = createBox();
  const freshBox = cloneCoexistBox(box);
  const setupRepo = (b: ReturnType<typeof createBox>) => {
    writeFileSync(
      join(b.work, "AGENTS.md"),
      '## Orchestration\n\n- Repo-name: orchard\n- Review-options: {"max_rounds": 1}\n',
    );
    gitCmd(b.work, b.env.env, ["add", "AGENTS.md"]);
    gitCmd(b.work, b.env.env, ["commit", "-q", "-m", "init"]);
    const tree = gitCmd(b.work, b.env.env, ["rev-parse", "HEAD^{tree}"]);
    const commitBody = `tree ${tree}\nauthor t <t@example.invalid> 1700000000 +0000\ncommitter t <t@example.invalid> 1700000000 +0000\n\nmissing\n`;
    const missingSha = gitCmd(
      b.work,
      b.env.env,
      ["hash-object", "-t", "commit", "--stdin"],
      commitBody,
    );
    writeFileSync(
      b.ledger,
      `${JSON.stringify({ event: "review-round", ts: "2026-03-01T10:00:00+00:00", repo: "grove", ref: "#7", head: missingSha, round: 1, outcome: "findings" })}\n`,
    );
    return commitBody;
  };
  try {
    const commitBody = setupRepo(box);
    const freshBody = setupRepo(freshBox);
    const argv = [...REVIEW_ARGS, "--ref", PULL, "--run-id", "auto"];
    const beforeLedger = readFileSync(box.ledger, "utf8");
    const fast = runSelect(argv, {
      ...box.env,
      selectHooks: {
        beforeLock: (attempt) => {
          if (attempt === 0)
            gitCmd(
              box.work,
              box.env.env,
              ["hash-object", "-t", "commit", "-w", "--stdin"],
              commitBody,
            );
        },
      },
    });
    gitCmd(
      freshBox.work,
      freshBox.env.env,
      ["hash-object", "-t", "commit", "-w", "--stdin"],
      freshBody,
    );
    const fresh = runSelect(argv, freshBox.env);
    assert.equal(fast.kind, "defer", `expected defer, got ${JSON.stringify(fast)}`);
    assert.equal(fresh.kind, "defer", `expected defer, got ${JSON.stringify(fresh)}`);
    assert.equal(readFileSync(box.ledger, "utf8"), beforeLedger);
    assert.equal(pySelectCode(freshBox.work, freshBox.env.env, argv), 3);
  } finally {
    rmSync(box.root, { recursive: true, force: true });
    rmSync(freshBox.root, { recursive: true, force: true });
  }
});

await test("F1: floor row without --run-id defers when foreign round commit materializes on a local branch (Python exits 3)", () => {
  const box = createBox();
  const freshBox = cloneCoexistBox(box);
  const setupRepo = (b: ReturnType<typeof createBox>) => {
    writeFileSync(
      join(b.work, "AGENTS.md"),
      '## Orchestration\n\n- Repo-name: orchard\n- Review-options: {"max_rounds": 1}\n',
    );
    gitCmd(b.work, b.env.env, ["add", "AGENTS.md"]);
    gitCmd(b.work, b.env.env, ["commit", "-q", "-m", "init"]);
    const tree = gitCmd(b.work, b.env.env, ["rev-parse", "HEAD^{tree}"]);
    const commitBody = `tree ${tree}\nauthor t <t@example.invalid> 1700000000 +0000\ncommitter t <t@example.invalid> 1700000000 +0000\n\nmissing\n`;
    const missingSha = gitCmd(
      b.work,
      b.env.env,
      ["hash-object", "-t", "commit", "--stdin"],
      commitBody,
    );
    writeFileSync(
      b.ledger,
      `${JSON.stringify({ event: "review-round", ts: "2026-03-01T10:00:00+00:00", repo: "grove", ref: "#7", head: missingSha, round: 1, outcome: "findings" })}\n`,
    );
    return commitBody;
  };
  try {
    const commitBody = setupRepo(box);
    const freshBody = setupRepo(freshBox);
    const argv = [...REVIEW_ARGS, "--ref", PULL];
    const beforeLedger = readFileSync(box.ledger, "utf8");
    const materialize = (b: ReturnType<typeof createBox>, body: string) => {
      const oid = gitCmd(b.work, b.env.env, ["hash-object", "-t", "commit", "-w", "--stdin"], body);
      gitCmd(b.work, b.env.env, ["update-ref", "refs/heads/fetched", oid]);
    };
    const fast = runSelect(argv, {
      ...box.env,
      selectHooks: {
        beforeLock: (attempt) => {
          if (attempt === 0) materialize(box, commitBody);
        },
      },
    });
    materialize(freshBox, freshBody);
    const fresh = runSelect(argv, freshBox.env);
    assert.equal(fast.kind, "defer", `expected defer, got ${JSON.stringify(fast)}`);
    assert.equal(fresh.kind, "defer", `expected defer, got ${JSON.stringify(fresh)}`);
    assert.equal(readFileSync(box.ledger, "utf8"), beforeLedger);
    assert.equal(pySelectCode(freshBox.work, freshBox.env.env, argv), 3);
  } finally {
    rmSync(box.root, { recursive: true, force: true });
    rmSync(freshBox.root, { recursive: true, force: true });
  }
});
