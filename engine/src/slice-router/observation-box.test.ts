// The fixture of the unverified observation row at the review cap (#908): three proven rounds of one
// pull request, and each gate call over that ledger, from the engine without Python or from Python.
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";

import { cleanRow, makeRepoFixture } from "../commands/landing/node-compositor-fixture.test.ts";
import { runNodePorted } from "./wire-node.ts";

export type Row = Record<string, unknown>;
export const target = "github.com/org/demo#7";
/** What one call answered, and the bytes it added to the ledger. */
export interface Call {
  readonly exit: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly wrote: string;
}
/** Asks Python's `orch.py`; a process test supplies it, so this fixture starts no process. */
export type Python = (
  argv: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
) => Omit<Call, "wrote">;

interface Box {
  answers: (
    extra: readonly Row[],
  ) => Promise<Record<string, { code: number | undefined; text: string }>>;
  calls: (rounds: number, extra: readonly Row[], python?: Python) => Promise<Record<string, Call>>;
  /** The rows `calls` writes: the first `rounds` rounds, then `extra`. */
  ledger: (rounds: number, extra: readonly Row[]) => Row[];
  round: (run: string) => Row;
  cap: Row;
}
export const unverified = {
  version: 1,
  kind: "unverified",
  item_kind: "unknown",
  item_id: "7",
  claim: "",
};
export const proven = {
  version: 1,
  kind: "pr",
  authority: "github.com",
  repo_path: "org/demo",
  item_id: "7",
  proof: { fetch: "github.com/org/demo" },
};
export const friction: Row = {
  event: "friction",
  repo: "demo",
  ref: "#7",
  note: "n",
  ref_identity: unverified,
};
const POLICY =
  "## Orchestration\n- Repo-name: demo\n- Land: squash merge\n" +
  '- Review-options: {"max_rounds":3,"round_counting":"review"}\n';

/** Three rounds of the pull request's own, and each call without Python over that ledger. */
export function box(t: TestContext, mode: "plain" | "named" | "named-final" = "plain"): Box {
  const fx = makeRepoFixture(POLICY);
  t.after(() => rmSync(fx.dir, { recursive: true, force: true }));
  // The default ledger sits beside the assets, so no call names one.
  const ledger = join(dirname(fx.assets), "ledger.jsonl");
  const env = { ...fx.env, AGENT_ORCHESTRATION_ASSETS: fx.assets, AO_ALLOW_PYTHON: "0" };
  const round = (run: string): Row => ({
    ...cleanRow(target, fx.base, fx.head, run),
    implementer: "alpha",
    reviewer: "codex:gpt-6-2-sol",
    ref_identity: proven,
  });
  const common = ["--ref", target, "--assets", fx.assets, "--repo-dir", fx.repo];
  const span = ["--base", fx.base, "--head", fx.head];
  const pool = "claude:claude-sonnet-5-5,codex:gpt-6-2-sol";
  const observed = join(fx.dir, "observed.json");
  const commands: Record<string, readonly string[]> = {
    "dispatch-check": [
      "dispatch-check",
      "--role",
      "reviewer",
      "--harness",
      "t3",
      "--expected",
      "codex:gpt-6-2-sol@high",
      "--observed",
      observed,
      ...common,
    ],
    "land-check": ["land-check", "--risk", "low", ...span, ...common],
    select: [
      "select",
      "--role",
      "reviewer",
      "--risk",
      "low",
      "--complexity",
      "standard",
      "--run-id",
      "turn",
      "--available",
      pool,
      "--implementer",
      "claude-opus-5-5",
      ...common,
    ],
    "review-round": [
      "review-round",
      "--result",
      "clean",
      "--run-id",
      "next",
      "--evidence",
      "diff-ok",
      ...span,
      ...common,
    ],
  };
  if (mode !== "plain") {
    delete commands["select"];
    for (const [name, args] of Object.entries(commands)) {
      const final = name === "dispatch-check" && mode === "named-final";
      commands[name] = [
        ...args,
        "--repo-name",
        "demo",
        ...(final ? ["--final-review", ...span] : []),
      ];
    }
  }
  const seen = {
    providerInstanceId: "codex",
    model: "gpt-6-2-sol",
    childRunId: "run-1",
    options: [{ id: "effort", value: "high" }],
  };
  writeFileSync(observed, JSON.stringify(seen));
  const cap: Row = {
    event: "review-cap",
    repo: "demo",
    ref: target,
    base: fx.base,
    head: fx.head,
    decision: "final-review",
    ts: "2026-12-25T11:00:00Z",
  };
  async function answers(extra: readonly Row[]) {
    const rows = [round("one"), round("two"), round("three"), ...extra];
    const text = rows.map((row) => JSON.stringify(row) + "\n").join("");
    const out: Record<string, { code: number | undefined; text: string }> = {};
    for (const [name, argv] of Object.entries(commands)) {
      writeFileSync(ledger, text);
      let printed = "";
      const code = await runNodePorted(argv, {
        defaultEngine: "ts",
        allowPython: false,
        cwd: fx.repo,
        env,
        stdout: (chunk) => (printed += chunk),
        stderr: (chunk) => (printed += chunk),
        follow: new Map(),
        beforeRun: () => ({ status: "run", argv: [...argv], pythonPrefix: undefined }),
      });
      out[name] = { code, text: printed };
    }
    return out;
  }
  const written = (rounds: number, extra: readonly Row[]): Row[] => [
    ...[round("one"), round("two"), round("three")].slice(0, rounds),
    ...extra,
  ];
  /** Each call over `rounds` rounds and `extra` rows, with what it wrote, from `python` if given. */
  async function calls(rounds: number, extra: readonly Row[], python?: Python) {
    const text = written(rounds, extra)
      .map((row) => JSON.stringify(row) + "\n")
      .join("");
    const out: Record<string, Call> = {};
    for (const [name, argv] of Object.entries(commands)) {
      writeFileSync(ledger, text);
      let stdout = "";
      let stderr = "";
      let exit: number | null | undefined;
      if (python) ({ exit, stdout, stderr } = python(argv, fx.repo, env));
      else
        exit = await runNodePorted(argv, {
          defaultEngine: "ts",
          allowPython: false,
          cwd: fx.repo,
          env,
          stdout: (chunk) => (stdout += chunk),
          stderr: (chunk) => (stderr += chunk),
          follow: new Map(),
          beforeRun: () => ({ status: "run", argv: [...argv], pythonPrefix: undefined }),
        });
      const wrote = readFileSync(ledger, "utf8").slice(text.length);
      out[name] = { exit: exit ?? null, stdout, stderr, wrote };
    }
    return out;
  }
  return { answers, calls, ledger: written, round, cap };
}
