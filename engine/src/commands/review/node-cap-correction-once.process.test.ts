// O18-2: differential parity tests comparing TS (AO_ALLOW_PYTHON=0) vs Python (AO_ENGINE=python)
// across r1..r3, --cap reservation & cycle exhaustion, and bound post-cap correction verdicts.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import { refIdentity } from "../ledger/attempt.ts";
import type { Row } from "./projection.ts";
import { runReviewRoundCommand } from "./review-round-cli.ts";

const REPO_ROOT = resolve(fileURLToPath(new URL("../../../..", import.meta.url)));
const ORCH_PY = join(REPO_ROOT, "skills/agent-orchestration/scripts/orch.py");
const TEMP = realpathSync(mkdtempSync(join(tmpdir(), "ao-o18-2-diff-")));
after(() => rmSync(TEMP, { recursive: true, force: true }));

const NOW = "2026-12-25T10:00:00Z";
const TS_BASE = "2026-12-25T09:00:00+00:00";
const BASE_ENV: Record<string, string> = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  LC_ALL: "C.UTF-8",
  AO_HOST_ID: "host-o18-2-diff",
  AO_LEDGER_INDEX: "0",
  AO_NO_DAEMON: "1",
};
const COMMIT_ENV: Record<string, string> = {
  ...BASE_ENV,
  GIT_AUTHOR_NAME: "T",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "T",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
};
const ASSETS_YAML = [
  "version: 1",
  "providers:",
  "  codex:",
  "    type: codex",
  "    models: [gpt-6-2-sol]",
  "  claude:",
  "    type: claude",
  "    models: [claude-opus-5-5]",
  "preferences:",
  "  review:",
  "    max_rounds: 3",
  "",
].join("\n");

function makeRepo(name: string, forgeUrl?: string) {
  const cwd = join(TEMP, name);
  const remote = forgeUrl ?? join(TEMP, `${name}-origin.git`);
  mkdirSync(cwd, { recursive: true });
  if (forgeUrl === undefined)
    assert.equal(spawnSync("git", ["init", "--bare", remote], { env: COMMIT_ENV }).status, 0);
  const git = (...args: string[]) => {
    const res = spawnSync("git", args, { cwd, env: COMMIT_ENV, encoding: "utf8" });
    assert.equal(res.status, 0, res.stderr);
    return res.stdout.trim();
  };
  git("init", "-b", "main");
  git("remote", "add", "origin", remote);
  writeFileSync(
    join(cwd, "AGENTS.md"),
    '## Orchestration\n- Repo-name: demo\n- Review-options: {"post_cap_fix_review": "once", "on_cap": "final-review", "max_rounds": 3}\n',
  );
  writeFileSync(join(cwd, "app.ts"), "export const v = 1;\n");
  git("add", ".");
  git("commit", "-m", "base");
  const base = git("rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/main", base);
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");

  const step = (val: string, msg: string) => {
    writeFileSync(join(cwd, "app.ts"), `export const v = ${val};\n`);
    git("add", "app.ts");
    git("commit", "-m", msg);
    return git("rev-parse", "HEAD");
  };
  const h1 = step("2", "r1");
  const h2 = step("3", "r2");
  const h3 = step("4", "r3");
  const hFix = step("5", "fix");
  const hFix2 = step("6", "fix2");
  return { cwd, git, base, h1, h2, h3, hFix, hFix2 };
}

function makeTwin(name: string) {
  const home = join(TEMP, `sb-${name}`, "home");
  const cfg = join(home, ".config/agent-orchestration");
  mkdirSync(cfg, { recursive: true });
  const assets = join(cfg, "assets.yaml");
  const pyLedger = join(cfg, "py-ledger.jsonl");
  const tsLedger = join(cfg, "ts-ledger.jsonl");
  writeFileSync(assets, ASSETS_YAML);
  writeFileSync(pyLedger, "");
  writeFileSync(tsLedger, "");
  const env: Record<string, string> = {
    ...BASE_ENV,
    HOME: home,
    XDG_STATE_HOME: join(home, "state"),
    AGENT_ORCHESTRATION_ASSETS: assets,
  };
  return { home, assets, pyLedger, tsLedger, env };
}

const isHex32 = (s: string): boolean =>
  s.length === 32 && Array.from(s).every((c) => (c >= "0" && c <= "9") || (c >= "a" && c <= "f"));
const normRow = (row: Row, ledgerPath: string): Row => {
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(row).sort()) {
    const v = row[k];
    if ((k === "cycle" || k === "idempotency_key") && typeof v === "string" && isHex32(v))
      out[k] = `<${k}>`;
    else if (typeof v === "string") out[k] = v.replaceAll(ledgerPath, "<ledger>");
    else out[k] = v;
  }
  return out;
};

const withoutPaths = ({ paths, ...row }: Row): Row => {
  if (paths === undefined) return row;
  const list = paths as readonly string[];
  assert.ok(list.length > 0 && list.every((p) => typeof p === "string" && p !== ""));
  assert.deepEqual(list, [...new Set(list)].sort());
  assert.ok(row.event === "review-round" && row.result !== "clean");
  return row;
};

const readNorm = (path: string, stripPaths = false): Row[] =>
  !existsSync(path)
    ? []
    : readFileSync(path, "utf8")
        .split("\n")
        .filter((l) => l !== "")
        .map((l) => {
          const row = JSON.parse(l) as Row;
          return normRow(stripPaths ? withoutPaths(row) : row, path);
        });

function comparePair(repoDir: string, sb: ReturnType<typeof makeTwin>, argv: readonly string[]) {
  const common = [...argv, "--repo-dir", repoDir, "--assets", sb.assets, "--now", NOW];
  const py = spawnSync("python3", [ORCH_PY, "review-round", ...common, "--ledger", sb.pyLedger], {
    cwd: repoDir,
    env: { ...sb.env, AO_ENGINE: "python", _AO_HANDED_OFF: "1" },
    encoding: "utf8",
  });
  const ts = runReviewRoundCommand([...common, "--ledger", sb.tsLedger], {
    cwd: repoDir,
    env: { ...sb.env, AO_ALLOW_PYTHON: "0" },
    home: sb.home,
  });
  assert.equal(ts.status, "handled", `TS deferred: ${JSON.stringify(ts)}\nPY: ${py.stdout}`);
  assert.equal(ts.exitCode, py.status, `exit mismatch:\nTS: ${ts.stdout}\nPY: ${py.stdout}`);
  assert.equal(
    ts.stdout.replaceAll(sb.tsLedger, "<ledger>"),
    py.stdout.replaceAll(sb.pyLedger, "<ledger>"),
  );
  assert.deepEqual(readNorm(sb.tsLedger, true), readNorm(sb.pyLedger));
  return { py, ts };
}

function appendBound(
  ledgers: readonly string[],
  opts: {
    ref: string;
    cycle: string;
    base: string;
    head: string;
    selection: string;
    workerRun: string;
  },
) {
  const id = refIdentity("demo", opts.ref);
  const rung = "codex:gpt-6-2-sol@high";
  const rows: Row[] = [
    {
      event: "select",
      role: "implementer",
      repo: "demo",
      ref: opts.ref,
      ts: TS_BASE,
      provider: "claude",
      model: "claude-opus-5-5",
      effort: "high",
      risk: "high",
      complexity: "hard",
      run_id: "impl",
    },
    {
      event: "select-receipt",
      repo: "demo",
      ref: opts.ref,
      run_id: opts.selection,
      role: "reviewer",
      complexity: "hard",
      risk: "low",
      provisional: false,
      service_tier: "default",
      rubric: null,
      rung,
      candidates: [rung],
      score_breakdown: { [rung]: { capability: 50 } },
      cycle: opts.cycle,
      base: opts.base,
      head: opts.head,
      review_families: ["openai", "anthropic"],
      usable_review_families: ["openai", "anthropic"],
      ts: TS_BASE,
      ref_identity: id,
    },
    {
      event: "select",
      repo: "demo",
      ref: opts.ref,
      run_id: opts.selection,
      role: "reviewer",
      complexity: "hard",
      risk: "low",
      rung,
      requested: rung,
      provider: "codex",
      model: "gpt-6-2-sol",
      effort: "high",
      service_tier: "default",
      worker_run: opts.workerRun,
      cycle: opts.cycle,
      base: opts.base,
      head: opts.head,
      ts: TS_BASE,
      ref_identity: id,
    },
    {
      event: "review-cap",
      repo: "demo",
      ref: opts.ref,
      decision: "final-review",
      cycle: opts.cycle,
      cap_v1: 1,
      spend_run: "r3",
      candidate: "FIX",
      fix_origin: [opts.base, opts.head],
      base: opts.base,
      head: opts.head,
      selection: opts.selection,
      worker_run: opts.workerRun,
      ts: TS_BASE,
      ref_identity: id,
    },
  ];
  const suffix = `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`;
  for (const path of ledgers) writeFileSync(path, readFileSync(path, "utf8") + suffix);
}

void test("O18-2 parity: r1..r3, --cap ORIGINAL/FIX/exhaustion, and bound FIX verdicts match Python", () => {
  const [repo, sb] = [
    makeRepo("diff-full", "https://github.com/acme/demo.git"),
    makeTwin("diff-full"),
  ];
  const ref = "github.com/acme/demo#401";
  const roundArgs = (id: string, head: string, extra: readonly string[]) => [
    "--ref",
    ref,
    "--run-id",
    id,
    "--reviewer",
    "codex:gpt-6-2-sol@high",
    "--implementer",
    "claude-opus-5-5",
    "--base",
    repo.base,
    "--head",
    head,
    "--evidence",
    `ev-${id}`,
    ...extra,
  ];
  comparePair(
    repo.cwd,
    sb,
    roundArgs("r1", repo.h1, ["--result", "findings", "--finding-class", "security=1"]),
  );
  comparePair(
    repo.cwd,
    sb,
    roundArgs("r2", repo.h2, ["--result", "findings", "--finding-class", "security=1"]),
  );
  comparePair(
    repo.cwd,
    sb,
    roundArgs("r3", repo.h3, ["--result", "findings", "--finding-class", "security=1"]),
  );
  comparePair(repo.cwd, sb, ["--cap", "--ref", ref]);
  comparePair(repo.cwd, sb, ["--cap", "--ref", ref, "--base", repo.base, "--head", repo.h3]);
  comparePair(repo.cwd, sb, ["--cap", "--ref", ref, "--base", repo.base, "--head", repo.hFix]);
  comparePair(repo.cwd, sb, ["--cap", "--ref", ref, "--base", repo.base, "--head", repo.hFix2]);

  // Bound FIX verdicts parity (clean, non-blocking follow-up, blocking security).
  for (const [label, extra] of [
    ["clean", ["--result", "clean"]],
    ["followup", ["--result", "findings", "--finding-class", "follow-up=1"]],
    ["blocking", ["--result", "findings", "--finding-class", "security=1"]],
  ] as const) {
    const [r, twin] = [makeRepo(`diff-${label}`), makeTwin(`diff-${label}`)];
    const pRef = `PR-50-${label}`;
    for (const [id, head] of [
      ["r1", r.h1],
      ["r2", r.h2],
      ["r3", r.h3],
    ] as const) {
      comparePair(r.cwd, twin, [
        ...`--ref ${pRef} --run-id ${id} --reviewer codex:gpt-6-2-sol@high --implementer claude-opus-5-5`.split(
          " ",
        ),
        ...`--result findings --finding-class security=1 --base ${r.base} --head ${head} --evidence ev-${id}`.split(
          " ",
        ),
      ]);
    }
    const fixedCycle = "a".repeat(32);
    appendBound([twin.pyLedger, twin.tsLedger], {
      ref: pRef,
      cycle: fixedCycle,
      base: r.base,
      head: r.hFix,
      selection: "sel-fix-1",
      workerRun: "w-fix-1",
    });
    const verdict = [
      ...`--ref ${pRef} --selection sel-fix-1 --implementer claude-opus-5-5`.split(" "),
      ...extra,
      ...`--base ${r.base} --head ${r.hFix} --evidence ev-final`.split(" "),
    ];
    comparePair(r.cwd, twin, verdict);
    if (label === "clean") {
      comparePair(r.cwd, twin, verdict);
      const final = readNorm(twin.tsLedger).filter(
        (row) => row.run_id === "w-fix-1" && row.event === "review-round",
      );
      assert.equal(final.length, 1);
      assert.equal(final[0]?.risk, "high");
      assert.equal(final[0].implementer_run, "impl");
    }
  }
});

function movedRepo(name = "moved") {
  const { cwd, git, base, h1 } = makeRepo(name);
  git("checkout", "--detach", base);
  writeFileSync(
    join(cwd, "AGENTS.md"),
    `## Orchestration\n- Repo-name: demo\n- Review-options: {"on_cap":"final-review","max_rounds":1,"cross_family_high_risk":true${name === "once" ? ',"post_cap_fix_review":"once"' : ""}}\n`,
  );
  git("commit", "-am", "new base");
  const next = git("rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/main", next);
  git("cherry-pick", h1);
  const preserved = git("rev-parse", "HEAD");
  writeFileSync(join(cwd, "app.ts"), "export const v = 2;\r\n");
  git("commit", "-am", "CRLF only");
  const crlf = git("rev-parse", "HEAD");
  git("checkout", "--detach", h1);
  writeFileSync(join(cwd, "app.ts"), "export const v = 2;\r\n");
  git("commit", "-am", "old CRLF");
  const oldCr = git("rev-parse", "HEAD");
  git("checkout", "--detach", preserved);
  writeFileSync(join(cwd, "z.ts"), "added\n");
  git("add", "z.ts");
  git("commit", "-m", "unchanged app.ts is no longer last");
  const extra = git("rev-parse", "HEAD");
  git("checkout", "--detach", preserved);
  writeFileSync(join(cwd, "app.ts"), "changed\n");
  git("commit", "-am", "new patch");
  const changed = git("rev-parse", "HEAD");
  git("checkout", "--detach", h1);
  git("merge", "--no-edit", next);
  const merge = git("rev-parse", "HEAD");
  git("checkout", "--detach", preserved);
  const heads: Record<string, string> = {
    crlf,
    keptCR: crlf,
    extra,
    changed,
    merge,
    missing: "a".repeat(40),
  };
  return { cwd, git, base, h1, next, preserved, changed, oldCr, heads };
}

// Recording only. Run the same trace on separate ledgers and compare both streams and rows.
// Changed/missing patches must hold without appending. Missing/wrong selections and excluded
// authors must ask for selection without appending. Clean, merge, fresh and blocking append one
// verdict. A second writer replaying the same run must not append another. The --cap query and
// --merge-from --land are separate routes. Unsupported paths must defer before replay/lock/write.
let moved: ReturnType<typeof movedRepo> | undefined;
function movedFixture(mode: string, forged: boolean) {
  const fixture = forged || mode === "once" ? movedRepo(mode) : (moved ??= movedRepo());
  if (forged) fixture.git("remote", "set-url", "origin", "https://github.com/acme/demo.git");
  return fixture;
}
function prepareMoved(mode: string) {
  const forged = ["forged", "cleanedForge"].includes(mode);
  const repo = movedFixture(mode, forged);
  const { cwd, git, base, h1, next } = repo;
  const sb = makeTwin(mode);
  const ref = forged ? "github.com/acme/demo#401" : mode === "slash" ? "fix/x" : "feature";
  const head = repo.heads[mode] ?? repo.preserved;
  git("checkout", "--detach", mode === "missing" ? repo.preserved : head);
  const shared = {
    repo: "demo",
    ref: mode === "slash" ? "fix-x" : mode === "cleanedForge" ? "github.com-acme-demo#401" : ref,
    base,
    head: mode === "keptCR" ? repo.oldCr : h1,
    ts: TS_BASE,
    ref_identity: forged
      ? {
          version: 1,
          kind: "pr",
          authority: "github.com",
          repo_path: "acme/demo",
          item_id: "401",
          proof: { fetch: "github.com/acme/demo" },
        }
      : refIdentity("demo", ref),
  };
  const implementer = "claude-opus-5-5";
  const review = {
    ...shared,
    event: "review-round",
    role: "reviewer",
    dirty: false,
    implementer,
  };
  const rows: Row[] = [
    {
      ...review,
      run_id: "r1",
      charge_v1: 1,
      result: "findings",
      finding_classes: { security: 1 },
    },
    {
      ...shared,
      event: "review-cap",
      decision: "final-review",
      worker_run: "final",
      cycle: "cy",
    },
    { ...review, run_id: "final", result: "clean", cap_decision: "land", exact_run: true },
  ];
  if (["intermediate", "fresh"].includes(mode))
    rows.push({
      ...review,
      base: next,
      head: repo.changed,
      run_id: "earlier",
      result: "clean",
      full_rebase: true,
      cap_decision: "land",
      implementer: "gpt-6-2-sol",
    });
  if (mode === "once") {
    Object.assign(rows[1] as Row, { cap_v1: 1, spend_run: "r1", candidate: "ORIGINAL" });
    Object.assign(rows[2] as Row, { cap_cycle: "cy" });
  }
  if (mode === "scope")
    rows.push({
      ...shared,
      event: "implementation",
      ref: "other",
      model: "gpt-6-2-sol",
      base: next,
      head,
      role: "implementer",
      run_id: "writer",
    });
  const rung = "codex:gpt-6-2-sol@high";
  if (mode !== "unbound") {
    const selection = {
      ...shared,
      ref: mode === "alias" ? "other" : shared.ref,
      ...(forged
        ? { ref_identity: { version: 1, kind: "local", namespace: "demo", local_id: ref } }
        : {}),
      base: next,
      head,
      role: "reviewer",
      run_id: "sel",
      rung,
    };
    rows.push(
      { ...selection, event: "select-receipt" },
      {
        ...selection,
        ...(["once", "families"].includes(mode) ? { review_families: [1] } : {}),
        event: "select",
        requested: rung,
        risk: mode === "intermediate" ? "high" : "low",
        worker_run: mode === "wrong" ? "other" : "worker",
        model: "gpt-6-2-sol",
        provider: "codex",
        effort: "high",
      },
    );
  }
  for (const path of [sb.pyLedger, sb.tsLedger])
    writeFileSync(path, rows.map((r) => JSON.stringify(r) + "\n").join(""));
  const verdict = mode === "blocking" ? ["findings", "--finding-class", "security=1"] : ["clean"];
  const range = ["--ref", ref, "--base", next, "--head", head];
  const worker = ["--run-id", "worker", "--implementer", implementer, "--reviewer", rung];
  const args = [...range, ...worker, "--evidence", "ev", "--result", ...verdict];
  return { cwd, sb, args, rows, forged };
}
const cases =
  "forged cleanedForge slash scope once alias crlf keptCR families repeat extra changed merge missing unbound wrong intermediate fresh clean blocking";
for (const mode of cases.split(" ")) {
  void test(`post-cap moved base: ${mode}`, () => {
    const { cwd, sb, args, rows, forged } = prepareMoved(mode);
    if (
      forged ||
      ["scope", "once", "alias", "slash", "crlf", "keptCR", "families"].includes(mode)
    ) {
      const common = [...args, "--repo-dir", cwd, "--assets", sb.assets, "--now", NOW];
      const py = spawnSync(
        "python3",
        [ORCH_PY, "review-round", ...common, "--ledger", sb.pyLedger],
        { cwd, env: { ...sb.env, AO_ENGINE: "python", _AO_HANDED_OFF: "1" }, encoding: "utf8" },
      );
      assert.equal(
        py.status,
        ["scope", "once", "slash", "keptCR", "families"].includes(mode) ? 0 : 1,
        py.stdout,
      );
      const expected =
        forged || mode === "alias"
          ? "--final-review"
          : mode === "slash"
            ? "selected-review"
            : mode === "crlf"
              ? "(app.ts)"
              : "review complete";
      assert.ok(py.stdout.includes(expected), py.stdout);
      const seed = readFileSync(sb.tsLedger, "utf8");
      const trace = join(sb.home, "commands");
      writeFileSync(
        join(sb.home, "git"),
        '#!/bin/sh\necho "$@" >> "$HOME/commands"\nPATH="${PATH#*:}" exec git "$@"\n',
        { mode: 0o755 },
      );

      const ts = runReviewRoundCommand([...common, "--ledger", sb.tsLedger], {
        cwd,
        env: { ...sb.env, PATH: sb.home + ":" + sb.env.PATH, AO_ALLOW_PYTHON: "0" },
        home: sb.home,
      });
      assert.equal(ts.status, "defer", JSON.stringify(ts));
      const commands = readFileSync(trace, "utf8");
      assert.ok(!commands.includes("merge-tree"), commands);
      assert.equal(readFileSync(sb.tsLedger, "utf8"), seed);
      assert.equal(existsSync(sb.tsLedger + ".reviews.lock.sqlite"), false);
      return;
    }
    const { py, ts } = comparePair(cwd, sb, args);
    assert.equal(ts.stderr, py.stderr);
    if (mode === "repeat") {
      const again = comparePair(cwd, sb, args);
      assert.equal(again.ts.stderr, again.py.stderr);
    }
    const written = readNorm(sb.tsLedger).slice(rows.length);
    if (["clean", "fresh", "blocking", "repeat", "merge"].includes(mode)) {
      assert.equal(written.length, 1, py.stdout);
      assert.equal(written[0]?.full_rebase, true);
      assert.equal(written[0].cap_decision, mode === "blocking" ? "close-and-redesign" : "land");
    } else {
      assert.equal(written.length, 0);
      const messages: Record<string, string> = {
        extra: "(z.ts)",
        changed: "(app.ts)",
        missing: "commit unavailable",
      };
      assert.ok(py.stdout.includes(messages[mode] ?? "--final-review"), py.stdout);
    }
  });
}
