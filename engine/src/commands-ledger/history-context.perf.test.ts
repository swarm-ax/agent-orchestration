import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";
import { runLedgerCommand } from "./entry.ts";
import { readEvidence } from "./history-context-evidence.ts";

// Differential parity for `history --context` and `--quality-events`: orch.py and the port read
// the same synthetic temp HOME and config. Handled cases match stdout, stderr, exit code and leave
// the tree untouched; deferred cases hand over to Python and touch nothing.
const root = new URL("../../../", import.meta.url).pathname;
const orch = join(root, "skills/agent-orchestration/scripts/orch.py");

type Setup = {
  files?: Record<string, string | Buffer>;
  links?: Record<string, string>;
  fifos?: string[];
};

const row = (fields: Record<string, unknown>): string => JSON.stringify(fields) + "\n";

function usageRow(overrides: Record<string, unknown> = {}): string {
  return row({
    ts: "2026-12-01T10:00:00+00:00",
    event: "usage",
    role: "orchestrator",
    source: "claude",
    run_key: "rk-1",
    observed_at: "2026-12-01T10:00:00+00:00",
    thread_key: "t-1",
    repo: "orchard",
    ref: "item-1",
    usage: {
      context_input_tokens: { value: 25_000, provenance: "observed" },
      context_window: { value: 100_000, provenance: "observed" },
    },
    ...overrides,
  });
}

function tree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const visit = (path: string, name: string): void => {
    const info = lstatSync(path);
    if (info.isDirectory()) {
      out[name] = "dir";
      for (const child of readdirSync(path).sort()) visit(join(path, child), join(name, child));
    } else if (info.isSymbolicLink()) out[name] = `link ${readlinkSync(path)}`;
    else if (info.isFIFO()) out[name] = "fifo";
    else out[name] = `file ${readFileSync(path, "latin1")}`;
  };
  visit(dir, ".");
  return out;
}

function withBox<T>(
  setup: Setup,
  run: (box: { home: string; env: Record<string, string>; assets: string }) => T,
): T {
  const home = mkdtempSync(join(tmpdir(), "history-context-"));
  const state = join(home, ".config/agent-orchestration");
  mkdirSync(state, { recursive: true });
  try {
    for (const [rel, content] of Object.entries(setup.files ?? {})) {
      const target = join(state, rel);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content);
    }
    for (const rel of setup.fifos ?? []) {
      const target = join(state, rel);
      mkdirSync(dirname(target), { recursive: true });
      execFileSync("mkfifo", [target]);
    }
    for (const [rel, dest] of Object.entries(setup.links ?? {})) {
      const target = join(state, rel);
      mkdirSync(dirname(target), { recursive: true });
      symlinkSync(dest, target);
    }
    const assets = join(state, "assets.yaml");
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? "",
      HOME: home,
      LANG: "C.UTF-8",
    };
    return run({ home, env, assets });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

function checkParity(
  setup: Setup,
  argv: string[],
  expect: "handled" | "defer",
): { status: string; exitCode?: number; stdout?: string; reason?: string } {
  return withBox(setup, ({ home, env, assets }) => {
    const before = tree(home);
    const result = runLedgerCommand("history", argv, { cwd: home, assetsPath: assets, env });
    assert.deepEqual(tree(home), before, "engine must not write");
    assert.equal(result.status, expect, `expected ${expect}, got ${JSON.stringify(result)}`);
    if (result.status !== "handled") return result;
    const py = spawnSync("python3", [orch, "history", ...argv], {
      cwd: home,
      env,
      encoding: "utf8",
      timeout: PROCESS_HANG_TIMEOUT_MS,
    });
    assert.equal(py.error, undefined);
    assert.deepEqual(tree(home), before, "oracle must not write");
    assert.equal(
      result.exitCode,
      py.status,
      `exit code mismatch:\nTS: ${result.stdout}\nPY: ${py.stdout}\nPY err: ${py.stderr}`,
    );
    assert.equal(result.stdout, py.stdout, "stdout mismatch");
    assert.equal(result.stderr, py.stderr, "stderr mismatch");
    return result;
  });
}

void test("red-1: local catalog FIFO and symlink to FIFO defer without opening or blocking", () => {
  const ledger = usageRow({
    model: "fixture-quartz",
    usage: { context_input_tokens: { value: 25_000, provenance: "observed" } },
  });
  const baseArgs = ["--role", "orchestrator", "--context", "--now", "2026-12-01T12:00:00+00:00"];
  // Direct FIFO
  withBox(
    { files: { "ledger.jsonl": ledger }, fifos: ["catalog.local.yaml"] },
    ({ home, env, assets }) => {
      const res = runLedgerCommand("history", baseArgs, { cwd: home, assetsPath: assets, env });
      assert.equal(res.status, "defer");
      assert.equal(res.reason, "local catalog is not a plain file");
    },
  );
  // Symlink to FIFO
  withBox(
    {
      files: { "ledger.jsonl": ledger },
      fifos: ["pipe.yaml"],
      links: { "catalog.local.yaml": "pipe.yaml" },
    },
    ({ home, env, assets }) => {
      const res = runLedgerCommand("history", baseArgs, { cwd: home, assetsPath: assets, env });
      assert.equal(res.status, "defer");
      assert.equal(res.reason, "local catalog is not a plain file");
    },
  );
});

void test("red-2: unmodelled local catalog (index_versions: 1) defers instead of false-passing", () => {
  const ledger = usageRow({
    model: "fixture-quartz",
    usage: { context_input_tokens: { value: 25_000, provenance: "observed" } },
  });
  const res = checkParity(
    {
      files: {
        "ledger.jsonl": ledger,
        "catalog.local.yaml":
          "index_versions: 1\nmodels:\n  - id: fixture-quartz\n    context_window: 100000\n",
      },
    },
    ["--role", "orchestrator", "--context", "--now", "2026-12-01T12:00:00+00:00"],
    "defer",
  );
  assert.ok((res.reason ?? "").includes("catalog section is not a mapping"));
});

void test("red-3: 50k usage+complete pairs join non-quadratically and match Python", () => {
  const n = 50_000;
  const lines: string[] = [];
  const baseMs = Date.parse("2026-12-01T00:00:00Z");
  for (let i = 0; i < n; i++) {
    const ts = new Date(baseMs + i * 1000).toISOString().replace("Z", "+00:00");
    lines.push(
      `{"ts":"${ts}","event":"usage","role":"orchestrator","source":"claude","run_key":"r-${i}","observed_at":"${ts}","thread_key":"t-1","repo":"orchard","ref":"item-1","usage":{"context_input_tokens":{"value":${(i % 4) * 25_000 + 10_000},"provenance":"observed"},"context_window":{"value":100000,"provenance":"observed"}}}\n`,
    );
    lines.push(
      `{"ts":"${ts}","event":"complete","repo":"orchard","ref":"item-1","thread_key":"t-1","outcome":"${i % 10 === 0 ? "rework" : "ok"}"}\n`,
    );
  }
  const ledger = lines.join("");
  const argv = [
    "--role",
    "orchestrator",
    "--context",
    "--quality-events",
    "--now",
    "2026-12-02T00:00:00+00:00",
  ];
  withBox({ files: { "ledger.jsonl": ledger } }, ({ home, env, assets }) => {
    const t0 = performance.now();
    const res = runLedgerCommand("history", argv, { cwd: home, assetsPath: assets, env });
    const elapsed = performance.now() - t0;
    assert.equal(res.status, "handled", JSON.stringify(res));
    // timing-exception: no-wall-clock-assertions #1912 Guard the 50,000-pair history join against quadratic scaling.
    assert.ok(elapsed < 5000, `expected <5000ms for 50k pairs, took ${elapsed.toFixed(0)}ms`);
    const py = spawnSync("python3", [orch, "history", ...argv], {
      cwd: home,
      env,
      encoding: "utf8",
      timeout: PROCESS_HANG_TIMEOUT_MS,
    });
    assert.equal(res.exitCode, py.status);
    assert.equal(res.stdout, py.stdout);
    assert.equal(res.stderr, py.stderr);
  });
});

void test("parity: empty ledger, refusals, archives, buckets, repo aliases, local catalog, and --quality-events", () => {
  const now = "2026-12-01T14:00:00+00:00";
  // Empty ledger
  checkParity({}, ["--role", "orchestrator", "--context", "--now", now], "handled");
  // Refusals
  checkParity({}, ["--context"], "handled");
  checkParity({}, ["--role", "implementer", "--context"], "handled");
  checkParity({}, ["--role", "orchestrator", "--context", "--last", "0"], "handled");
  checkParity({}, ["--role", "orchestrator", "--context", "--since", now], "handled");
  checkParity({}, ["--role", "orchestrator", "--context", "--repo", "orchard"], "handled");

  // Rich synthetic ledger with archive + active file, all 7 bucket types, repo alias, local catalog
  const archive = [
    usageRow({
      run_key: "a-1",
      observed_at: "2026-12-01T08:00:00+00:00",
      thread_key: "t-a",
      repo: "orchard-old",
      ref: "item-1",
      model: "fixture-quartz",
      usage: { context_input_tokens: { value: 10_000, provenance: "estimated" } },
      quality: { rework: 1, stall: 0 },
    }),
    row({
      ts: "2026-12-01T08:10:00+00:00",
      event: "complete",
      repo: "orchard-old",
      ref: "item-1",
      thread_key: "t-a",
      outcome: "rework",
    }),
    row({
      ts: "2026-12-01T08:15:00+00:00",
      event: "friction",
      repo: "orchard",
      ref: "item-1",
      thread_key: "t-a",
      failure_class: "context-cap",
    }),
  ].join("");

  const active = [
    // 25-<50%
    usageRow({
      run_key: "b-1",
      observed_at: "2026-12-01T09:00:00+00:00",
      thread_key: "t-a",
      repo: null,
      ref: "item-1",
      usage: {
        context_input_tokens: { value: 30_000, provenance: "observed" },
        context_window: { value: 100_000, provenance: "observed" },
      },
    }),
    // 50-<75%
    usageRow({
      run_key: "b-2",
      observed_at: "2026-12-01T09:30:00+00:00",
      thread_key: "t-b",
      repo: "orchard",
      ref: "item-2",
      usage: {
        context_input_tokens: { value: 60_000, provenance: "observed" },
        context_window: { value: 100_000, provenance: "observed" },
      },
    }),
    // 75-<100%
    usageRow({
      run_key: "b-3",
      observed_at: "2026-12-01T10:00:00+00:00",
      thread_key: "t-b",
      repo: "orchard",
      ref: "item-2",
      usage: {
        context_input_tokens: { value: 90_000, provenance: "observed" },
        context_window: { value: 100_000, provenance: "observed" },
      },
    }),
    // >=100%
    usageRow({
      run_key: "b-4",
      observed_at: "2026-12-01T10:30:00+00:00",
      thread_key: "t-b",
      repo: "orchard",
      ref: "item-2",
      usage: {
        context_input_tokens: { value: 120_000, provenance: "observed" },
        context_window: { value: 100_000, provenance: "observed" },
      },
    }),
    // unknown window (no model, no window)
    usageRow({
      run_key: "b-5",
      observed_at: "2026-12-01T11:00:00+00:00",
      thread_key: "t-b",
      repo: "orchard",
      ref: "item-2",
      usage: { context_input_tokens: { value: 50_000, provenance: "observed" } },
    }),
    // unknown context
    usageRow({
      run_key: "b-6",
      observed_at: "2026-12-01T11:30:00+00:00",
      thread_key: "t-b",
      repo: "orchard",
      ref: "item-2",
      usage: { context_window: { value: 100_000, provenance: "observed" } },
    }),
    row({
      ts: "2026-12-01T09:10:00+00:00",
      event: "board-nudge",
      repo: "orchard",
      ref: "item-1",
      thread_key: "t-a",
      reason: "lag",
    }),
    row({
      ts: "2026-12-01T10:05:00+00:00",
      event: "review-round",
      repo: "orchard",
      ref: "item-2",
      thread_key: "t-b",
      result: "findings",
    }),
    row({
      ts: "2026-12-01T10:15:00+00:00",
      event: "stalled-tick",
      repo: "orchard",
      ref: "item-2",
      thread_key: "t-b",
      classification: "stalled",
    }),
  ].join("");

  const setup: Setup = {
    files: {
      "assets.yaml":
        "version: 1\npreferences:\n  ledger:\n    repo_aliases: {orchard-old: orchard}\n",
      "catalog.local.yaml": "models:\n  - id: fixture-quartz\n    context_window: 100000\n",
      "ledger.jsonl.archive-0000000000000001": archive,
      "ledger.jsonl": active,
    },
  };

  for (const extra of [
    [],
    ["--no-quality-events"],
    ["--hide-amounts"],
    ["--last", "3"],
    ["--ref", "item-1"],
    ["--full"],
  ]) {
    checkParity(setup, ["--role", "orchestrator", "--context", "--now", now, ...extra], "handled");
  }
  const eventView = checkParity(
    setup,
    ["--role", "orchestrator", "--context", "--quality-events", "--now", now],
    "handled",
  );
  assert.ok((eventView.stdout ?? "").includes("quality events by context window share"));
});

void test("event shares count each event once per bucket and independently across buckets", () => {
  const stamp = "2026-12-01T10:15:00+00:00";
  const ledger =
    usageRow() +
    usageRow({ observed_at: "2026-12-01T10:05:00+00:00", ref: null }) +
    usageRow({
      usage: {
        context_input_tokens: { value: 75_000 },
        context_window: { value: 100_000 },
      },
    }) +
    row({ ts: "2026-12-01T09:55:00+00:00", event: "complete", thread_key: "t-1" }) +
    row({ ts: "2026-12-01T09:55:00+00:00", event: "complete", repo: "orchard", ref: "item-1" }) +
    row({ ts: "2026-12-01T09:55:00+00:00", event: "complete", thread_key: "t-1", ref: "item-1" }) +
    row({ ts: stamp, event: "complete", repo: "orchard", ref: "item-1", outcome: "rework" }) +
    row({ ts: stamp, event: "complete", repo: "orchard", ref: "item-1", outcome: "rework" }) +
    row({ ts: stamp, event: "complete", thread_key: "t-1", ref: "item-1", outcome: "stall" }) +
    row({ ts: "2026-12-01T10:35:00+00:00", event: "complete", thread_key: "t-1" }) +
    row({ ts: "2026-12-01T12:01:00+00:00", event: "complete", thread_key: "t-1" });
  const args = [
    "--role",
    "orchestrator",
    "--context",
    "--quality-events",
    "--now",
    "2026-12-01T12:00:00+00:00",
  ];
  const answer = checkParity({ files: { "ledger.jsonl": ledger } }, args, "handled");
  const lines = answer.stdout?.split("\n") ?? [];
  assert.ok(lines.includes("25–<50%: rework 2/4, stall 1/4, missed notice n/a"));
  assert.ok(lines.includes("75–<100%: rework 2/3, stall 1/3, missed notice n/a"));
  assert.equal(checkParity({}, args, "handled").stdout, "ok: no matching usage rows\n");
  checkParity(
    { files: { "ledger.jsonl": usageRow({ observed_at: "2026-12-01T10:00.5Z" }) } },
    args,
    "defer",
  );
});

void test("context keeps the last matching rows in ledger order across tied timestamps", () => {
  const args = [
    "--role",
    "orchestrator",
    "--context",
    "--now",
    "2026-12-01T14:00:00+00:00",
    "--ref",
    "item-1",
    "--last",
  ];
  const archive = usageRow({ model: "a" }) + usageRow({ model: "b" }) + usageRow({ model: "c" });
  const active =
    usageRow({ model: "d" }) +
    usageRow({ role: "reviewer" }) +
    usageRow({ model: "e" }) +
    usageRow({ ref: "other" });
  const files = { "ledger.jsonl.archive-0000000000000001": archive, "ledger.jsonl": active };
  withBox({ files }, ({ assets }) => {
    const evidence = readEvidence(dirname(assets), new Map(), "item-1", 2);
    assert.deepEqual(
      evidence.rows.map((r) => r.model),
      ["d", "e"],
    );
    assert.equal(evidence.refRepos.get("other"), "orchard");
  });
  for (const n of ["1", "2", "3", "5", "6", "2147483647"]) {
    checkParity({ files }, [...args, n], "handled");
  }
  checkParity({ files: { "ledger.jsonl": "{bad json\n" + active } }, [...args, "1"], "defer");
});

void test("parity: corrupt lines, odd values, and deferrals", () => {
  const now = "2026-12-01T14:00:00+00:00";
  const base = ["--role", "orchestrator", "--context", "--now", now];

  // Corrupt JSON line defers
  checkParity({ files: { "ledger.jsonl": usageRow() + "{bad json\n" } }, base, "defer");
  // Non-object JSON line defers (strict=True)
  checkParity({ files: { "ledger.jsonl": usageRow() + "[1, 2]\n" } }, base, "defer");
  // Runtime evidence defers
  checkParity(
    { files: { "ledger.jsonl": usageRow() + row({ ts: now, event: "runtime-evidence" }) } },
    base,
    "defer",
  );
  // Refresh row is handled natively with matched-pair comparison parity
  checkParity({ files: { "ledger.jsonl": usageRow({ refresh: true }) } }, base, "handled");
  // Fast service tier defers
  checkParity(
    {
      files: {
        "ledger.jsonl": usageRow({ service_tier: "fast", tier_thread: "t-1" }),
      },
    },
    base,
    "defer",
  );
  // Configured quality preference is handled natively with parity
  checkParity(
    {
      files: {
        "assets.yaml": "version: 1\npreferences:\n  history:\n    quality_min_turns: 3\n",
        "ledger.jsonl": usageRow(),
      },
    },
    base,
    "handled",
  );
  // Thread-less repo event beside plans/ is answered: a plan without Current state owns nothing
  checkParity(
    {
      files: {
        "plans/demo.md": "# Demo\n",
        "ledger.jsonl":
          usageRow() +
          row({
            ts: "2026-12-01T10:10:00+00:00",
            event: "complete",
            repo: "orchard",
            ref: "item-1",
            outcome: "rework",
          }),
      },
    },
    base,
    "handled",
  );
  // Non-directory `plans` beside any quality event (even with thread_key) defers
  checkParity(
    {
      files: {
        plans: "not a directory\n",
        "ledger.jsonl":
          usageRow() +
          row({
            ts: "2026-12-01T10:10:00+00:00",
            event: "complete",
            repo: "orchard",
            ref: "item-1",
            thread_key: "t-1",
            outcome: "rework",
          }),
      },
    },
    base,
    "defer",
  );
  // Float context_window in local catalog defers
  checkParity(
    {
      files: {
        "catalog.local.yaml": "models:\n  - id: fixture-quartz\n    context_window: 100000.0\n",
        "ledger.jsonl": usageRow({
          model: "fixture-quartz",
          usage: { context_input_tokens: { value: 25_000, provenance: "observed" } },
        }),
      },
    },
    base,
    "defer",
  );
  // Conflicting flags defer
  checkParity({}, [...base, "--gates"], "defer");
  checkParity({}, [...base, "--quality-events", "--no-quality-events"], "defer");
});

void test("parity: configured quality signals", () => {
  const ledger =
    usageRow() +
    ["findings", "regression", "clean"]
      .map((result, at) =>
        row({
          ts: `2026-12-01T10:1${at}:00+00:00`,
          event: "review-round",
          thread_key: "t-1",
          ref: "item-1",
          result,
        }),
      )
      .join("") +
    row({
      ts: "2026-12-01T10:20:00+00:00",
      event: "friction",
      thread_key: "t-1",
      ref: "item-1",
      category: "tooling",
      severity: "high",
    });
  const base = ["--role", "orchestrator", "--context", "--now", "2026-12-01T14:00:00+00:00"];
  for (const signals of [
    "{review-round.result.clean: stall, friction.category.tooling.severity.high: missed_notice}",
    "{friction.category.tooling.severity.low: rework}",
    "{}",
    "[]",
    "off",
    "{complete.outcome.ok: unknown}",
    "{complete.outcome: rework}",
    "{complete.cause.ok: rework}",
    "{nothing.outcome.ok: rework}",
    "{complete.outcome.a b: rework}",
  ])
    for (const view of ["--quality-events", "--no-quality-events"])
      checkParity(
        {
          files: {
            "assets.yaml": `preferences:\n  history:\n    quality_signals: ${signals}\n`,
            "ledger.jsonl": ledger,
          },
        },
        [...base, view],
        "handled",
      );
});

void test("parity: unknown windows and unlinked rows name their next command", () => {
  const base = ["--role", "orchestrator", "--context", "--now", "2026-12-01T14:00:00+00:00"];
  const bare = (model: string | null, extra: Record<string, unknown> = {}): string =>
    usageRow({ model, usage: {}, ...extra });
  const linked = bare("m-b") + bare("m-a") + bare("m-b") + bare("m-a") + bare(null);
  const covered = linked.concat(
    ...["complete", "stalled-tick"].map((event) =>
      row({ ts: "2026-12-01T10:10:00+00:00", event, thread_key: "t-1", ref: "item-1" }),
    ),
  );
  const unlinked = { thread_key: null, ref: null };
  const seen: string[] = [];
  for (const ledger of [
    linked,
    covered,
    bare(null),
    bare("m", unlinked),
    bare("m", { ...unlinked, source: "codex" }) + bare("m", { ...unlinked, source: "codex" }),
    bare(null, { ...unlinked, source: "t3" }),
    bare(null, { ...unlinked, source: "other" }),
    bare(null, unlinked) + bare(null, { ...unlinked, source: "codex" }),
  ])
    for (const extra of [[], ["--hide-amounts", "--last", "007", "--no-quality-events"]])
      seen.push(
        checkParity({ files: { "ledger.jsonl": ledger } }, [...base, ...extra], "handled").stdout ??
          "",
      );
  for (const path of [
    "note: add context_window for m-a in ",
    'then set -- --from codex --sessions "',
    'action: recapture in a fresh ledger with the command above, then report on "$usage_ledger"',
    "note: no eligible events for ",
  ])
    assert.ok(seen.join("").includes(path), path);
  checkParity({ files: { "ledger.jsonl": linked } }, [...base, "--ref", "item-1"], "handled");
  const enabledNone = "preferences:\n  history:\n    quality_signals: {}\n";
  const files = { "assets.yaml": enabledNone, "ledger.jsonl": linked };
  const named = checkParity({ files }, [...base, "--quality-events"], "handled");
  assert.ok(
    (named.stdout ?? "").includes("action: update the local catalog as above"),
    named.stdout,
  );
});

const OWNER = "thread-owner-1";
const ownerHash = createHash("sha256").update(OWNER).digest("hex");

const ownedPlan = (
  rows: readonly string[],
  fields = `- Owner thread: \`${OWNER}\`\n- Repo: acme/orchard\n`,
  head = "| ID | Item | State | PR / issue | Needs owner |",
): string =>
  [
    "# Plan — café",
    "",
    "## Current state",
    "",
    fields,
    head,
    `|${" --- |".repeat(head.split("|").length - 2)}`,
    ...rows,
    "",
  ].join("\n");

// Thread-less events: only a plan's owner links them to the owner's usage rows.
const threadless = (ref: string, repo: string | undefined = "orchard"): string =>
  row({
    ts: "2026-12-01T10:10:00+00:00",
    event: "review-round",
    repo,
    ref,
    result: "regression",
  }) +
  row({
    ts: "2026-12-01T10:11:00+00:00",
    event: "complete",
    repo,
    ref,
    outcome: "rework",
  });

const ownedUsage = (): string =>
  usageRow({ thread_key: ownerHash, ref: undefined, repo: undefined });

const ownerArgs =
  "--role orchestrator --context --quality-events --now 2026-12-01T14:00:00+00:00".split(" ");

const snapshotFile = (extra: Record<string, unknown> = {}): string =>
  JSON.stringify({
    repo: "orchard",
    threads: [{ id: OWNER, ref: "item-1", state: "running", role: "orchestrator" }],
    ...extra,
  });

void test("parity: plan item owners link thread-less events", () => {
  const plain = ownedPlan(["| item-1 | work | pending | | no |"]);
  const cases: [name: string, files: Record<string, string>][] = [
    ["id", { "plans/demo.md": plain, "ledger.jsonl": ownedUsage() + threadless("item-1") }],
    [
      "CRLF",
      {
        "plans/demo.md": plain.replaceAll("\n", "\r\n"),
        "ledger.jsonl": ownedUsage() + threadless("item-1"),
      },
    ],
    [
      "forge numbers",
      {
        "plans/demo.md": ownedPlan(["| a | work | pending | #7, #20-#22 | no |"]),
        "ledger.jsonl": ownedUsage() + threadless("#7") + threadless("PR-7") + threadless("#20"),
      },
    ],
    [
      "named forge repo and link",
      {
        "plans/demo.md": ownedPlan([
          "| a | work | pending | acme/cedar#9 [#4](https://github.com/acme/maple/pull/4) | no |",
        ]),
        "ledger.jsonl":
          ownedUsage() + threadless("#9", "cedar") + threadless("PR-4", "maple") + threadless("#9"),
      },
    ],
    [
      "run label",
      {
        "plans/demo.md": ownedPlan(["| a | work | pending | TICKET-5 | no |"]),
        "ledger.jsonl": ownedUsage() + threadless("TICKET-5"),
      },
    ],
    [
      "legacy IDs",
      {
        "plans/demo.md": ownedPlan(
          ["| A1 | port \\| pipes | pending | | no |"],
          undefined,
          "| Work | What | State | PR / issue | Needs owner |",
        ),
        "ledger.jsonl": ownedUsage() + threadless("A1"),
      },
    ],
    [
      "snapshot owner and repo",
      {
        "plans/demo.md": ownedPlan(["| item-1 | work | pending | | no |"], ""),
        "plans/demo.threads.json": snapshotFile({ owner_thread: OWNER }),
        "ledger.jsonl": ownedUsage() + threadless("item-1"),
      },
    ],
    [
      "default repo and alias",
      {
        "assets.yaml":
          "version: 1\npreferences:\n  board:\n    default_repo: Acme/Grove\n  ledger:\n    repo_aliases:\n      grove: orchard\n",
        "plans/demo.md": ownedPlan(
          ["| item-1 | work | pending | | no |"],
          `- Owner thread: ${OWNER}\n`,
        ),
        "ledger.jsonl": ownedUsage() + threadless("item-1"),
      },
    ],
    [
      "repo from the ref's only ledger repo",
      {
        "plans/demo.md": ownedPlan(
          ["| item-1 | work | pending | | no |"],
          `- Owner thread: ${OWNER}\n`,
        ),
        "ledger.jsonl": ownedUsage() + threadless("item-1"),
      },
    ],
  ];
  for (const [name, files] of cases) {
    const linked = checkParity({ files }, ownerArgs, "handled");
    const bare = Object.fromEntries(
      Object.entries(files).filter(([file]) => !file.startsWith("plans/")),
    );
    const unlinked = checkParity({ files: bare }, ownerArgs, "handled");
    assert.notEqual(linked.stdout, unlinked.stdout, `${name}: the owner changes the answer`);
  }
});

void test("parity: plans that name no single owner, and ones Python alone reads", () => {
  const ledger = ownedUsage() + threadless("item-1");
  const item = ["| item-1 | work | pending | | no |"];
  const other = ownedPlan(item, "- Owner thread: other-thread\n- Repo: acme/orchard\n");
  checkParity(
    { files: { "plans/a.md": ownedPlan(item), "plans/b.md": other, "ledger.jsonl": ledger } },
    ownerArgs,
    "handled",
  );
  checkParity(
    {
      files: {
        "plans/a.md": ownedPlan(item, "- Owner thread: <owning-thread-id>\n"),
        "plans/a.log.md": ownedPlan(item),
        "ledger.jsonl": ledger,
      },
    },
    ownerArgs,
    "handled",
  );
  const deferred: Setup[] = [
    {
      files: {
        "plans/a.md": ownedPlan(item, ""),
        "plans/a.threads.json": "{",
        "ledger.jsonl": ledger,
      },
    },
    { files: { "plans/a.md/x": "", "ledger.jsonl": ledger } },
    { files: { "ledger.jsonl": ledger }, fifos: ["plans/a.md"] },
    { files: { "plans/a.md": Buffer.from([0xff, 0x0a]), "ledger.jsonl": ledger } },
  ];
  for (const setup of deferred) checkParity(setup, ownerArgs, "defer");
});
