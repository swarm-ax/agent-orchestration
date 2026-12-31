// Checkout, ledger, adapter and Python handoff probe for the plan transfer tests.
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";

import {
  appendRow,
  cleanRow,
  makeAdapter,
  makeRepoFixture,
} from "../../src/commands/landing/node-compositor-fixture.test.ts";

const cli = new URL("../../src/cli.ts", import.meta.url).pathname;
export const target = "github.com/org/demo#7";
export const plan = "plan-x";

export const fixture: (t: TestContext) => ReturnType<typeof setup> = setup;
function setup(t: TestContext) {
  const fx = makeRepoFixture("## Orchestration\n- Repo-name: demo\n- Land: squash merge\n");
  t.after(() => rmSync(fx.dir, { recursive: true, force: true }));
  const { dir, repo, base, head, assets } = fx;
  const [bin, work] = [join(dir, "bin"), join(dir, "work")];
  mkdirSync(bin);
  const seen = join(dir, "handoff.txt");
  const python = spawnSync("python3", ["-c", "import sys; print(sys.executable)"], {
    encoding: "utf8",
    env: fx.env,
  }).stdout.trim();
  // Records the working files when the engine first hands the command to Python.
  const shim = `#!/bin/sh\ncase "$1" in */adapter) ;; *) [ -e '${seen}' ] || (cd '${work}' && grep -r '' . | sort) > '${seen}';; esac\n`;
  writeFileSync(join(bin, "python3"), `${shim}exec '${python}' "$@"\n`);
  chmodSync(join(bin, "python3"), 0o755);
  const live = { repo: "github.com/org/demo", target, base, head, base_ref: "main" };
  const calls = join(dir, "calls");
  const adapter = makeAdapter(
    join(dir, "adapter"),
    `open(${JSON.stringify(calls)}, "a").write("x")\nprint('{"status":"not admitted"}' if req["operation"]=="status" else ${JSON.stringify(JSON.stringify(live))})`,
  );
  const state = join(dir, "state.json");
  writeFileSync(state, JSON.stringify(live));
  const [ledger, receipt] = [join(work, "ledger.jsonl"), join(work, "receipt.json")];
  const env = { ...fx.env, AO_ENGINE_SHADOW: "0", AO_NO_DAEMON: "1", LANG: "C.UTF-8" };
  const files = () =>
    readdirSync(work, { recursive: true, encoding: "utf8" })
      .sort()
      .map((name) => [name, readFileSync(join(work, name), "utf8")] as const);
  function reset(
    rows:
      | "plan"
      | "ambiguous"
      | "cap"
      | "missing"
      | "discovery"
      | "history"
      | "dirty"
      | "candidate" = "plan",
  ) {
    rmSync(work, { recursive: true, force: true });
    rmSync(seen, { force: true });
    rmSync(calls, { force: true });
    mkdirSync(work);
    const review = (ref: string) => {
      const identity = { version: 1, kind: "local", namespace: "demo", local_id: ref };
      const row = {
        repo: "demo",
        ref,
        base,
        head,
        ts: "2026-12-25T09:00:00Z",
        ref_identity: identity,
      };
      appendRow(ledger, { ...row, event: "implementation", model: "gpt-5.4", role: "implementer" });
      appendRow(ledger, {
        ...cleanRow(ref, base, head, `review-${ref}`),
        ref_identity: identity,
        ...(rows === "dirty" ? { dirty: true } : {}),
        ...(rows === "candidate"
          ? { candidate_sha256: "a".repeat(64), candidate_parent: "b".repeat(40) }
          : {}),
      });
    };
    if (rows === "missing") writeFileSync(ledger, "");
    else if (rows === "discovery") appendRow(ledger, cleanRow(target, base, head, "own"));
    else review(plan);
    if (rows === "ambiguous") review("plan-y");
    if (rows === "history") review(plan);
    if (rows === "cap")
      appendRow(ledger, {
        event: "review-cap",
        repo: "demo",
        ref: plan,
        decision: "ask",
        ts: "2026-12-25T11:00:00Z",
      });
  }
  const shared = [
    "land-check",
    "--ref",
    target,
    "--repo",
    repo,
    "--risk",
    "low",
    "--base",
    base,
    "--head",
    head,
    "--ledger",
    ledger,
    "--assets",
    assets,
  ];
  const args = (ref: string, source: readonly string[]) => [
    ...shared,
    "--target",
    target,
    "--write-receipt",
    receipt,
    ...source,
    `--plan-ref=${ref}`,
  ];
  const run = (mode: "ts" | "python", argv: readonly string[]) => {
    const { status, stdout, stderr } = spawnSync(process.execPath, [cli, ...argv], {
      cwd: repo,
      encoding: "utf8",
      input: "",
      timeout: 40_000,
      env: { ...env, AO_ENGINE: mode, PATH: `${bin}:${fx.env["PATH"] ?? ""}` },
    });
    return { exitCode: status, stdout, stderr };
  };
  const receiptText = () => (existsSync(receipt) ? readFileSync(receipt, "utf8") : null);
  return {
    args,
    shared,
    receiptText,
    env,
    files,
    reset,
    repo,
    base,
    head,
    ledger,
    run,
    calls,
    seen,
    live: ["--adapter", adapter],
    file: ["--forge-state", state],
  };
}

// Compare lock names and SQLite headers across different SQLite builds.
// Gate telemetry allocates a fresh timestamp and idempotency key on each run.
export function comparable(files: ReturnType<ReturnType<typeof fixture>["files"]>): unknown[] {
  return files.map(([name, data]) =>
    name !== "ledger.jsonl" || !data
      ? [name, name.endsWith(".lock.sqlite") ? data.startsWith("SQLite format 3") : data]
      : [
          name,
          data
            .trimEnd()
            .split("\n")
            .map((line) => {
              const row = JSON.parse(line) as Record<string, unknown>;
              if (row["event"] !== "friction" && row["event"] !== "gate") return line;
              const { ts: _ts, idempotency_key: _key, ...event } = row;
              return event;
            }),
        ],
  );
}
