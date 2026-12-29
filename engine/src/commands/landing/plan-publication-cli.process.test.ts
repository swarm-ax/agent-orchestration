// The installed command, without a Python fallback, against real writers that finish between the
// approval and the receipt. Set AO_TEST_LAND_CHECK_BINARY to run the same cases on a native build.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";

import {
  changeBeforeReceipt,
  fixture,
  POINTS,
  recorded,
  SCRIPTS,
  STALE,
  WRITERS,
  type Fixture,
} from "./plan-publication-fixture.test.ts";

const binary = process.env["AO_TEST_LAND_CHECK_BINARY"];
const NODE = [process.execPath, resolve(import.meta.dirname, "../../cli.ts")];
const ENGINES = [["Node", NODE], ...(binary === undefined ? [] : [["the binary", [binary]]])] as [
  string,
  readonly string[],
][];
const ADAPTERS = ["github", "an external adapter"] as const;
const SAYS = {
  "a blocking round": "review findings: r2",
  "a cap ask": "review-round --cap",
  "an author run": "obtain an independent review",
};

/** The same model through another route: another id, the author's own family. */
const ROUTED = `models:
  - id: openrouter/gemini-4-neon
    name: Gemini 4 Neon (routed)
    family: google
    cost: normal
`;

type More = Readonly<Record<string, string>>;
function cli(fx: Fixture, command: readonly string[], words: readonly string[], more: More) {
  const [file = "", ...lead] = command;
  const res = spawnSync(file, [...lead, "land-check", ...words], {
    cwd: fx.repo,
    encoding: "utf8",
    timeout: 90_000,
    env: { ...fx.env, AO_ENGINE: "ts", ...more },
  });
  return { exitCode: res.status, stdout: res.stdout, stderr: res.stderr };
}
/** Runs the command a hold printed. */
function rerun(fx: Fixture, command: readonly string[], stdout: string, more: More = {}) {
  const printed = stdout.split("; rerun orch.py land-check ")[1]?.trim();
  assert.ok(printed !== undefined, stdout);
  const words = spawnSync("sh", ["-c", `printf '%s\\0' ${printed}`], { encoding: "utf8" });
  const python = { AO_PYTHON_CLI: join(SCRIPTS, "orch.py") };
  return cli(fx, command, words.stdout.split("\0").slice(0, -1), { ...python, ...more });
}

/** A step that is handed over fails instead of reaching Python. */
const alone = (fx: Fixture, command: readonly string[]) =>
  cli(fx, command, fx.args, { AO_ALLOW_PYTHON: "0", AO_PYTHON_CLI: join(SCRIPTS, "orch.py") });

for (const [engine, command] of ENGINES)
  for (const adapter of ADAPTERS) {
    for (const point of POINTS)
      for (const writer of WRITERS)
        void test(`${engine}, ${adapter}: ${writer} during ${point} withdraws the approval`, (t) => {
          const fx = fixture(t, "plan-x", adapter !== "github");
          fx.reset([]);
          changeBeforeReceipt(fx, writer, point);
          const result = alone(fx, command);
          assert.ok(existsSync(fx.done), result.stdout + result.stderr);
          assert.equal(result.exitCode, 3, result.stdout + result.stderr);
          assert.ok(result.stdout.includes(SAYS[writer]), result.stdout);
          assert.equal(fx.receiptText(), STALE);
          const actual = fx.files();

          rmSync(join(fx.bin, "git"), { force: true });
          rmSync(fx.second, { force: true });
          rmSync(fx.work, { recursive: true });
          cpSync(fx.done + ".work", fx.work, { recursive: true });
          assert.deepEqual(result, fx.python());
          assert.deepEqual(actual, fx.files());
        });

    void test(`${engine}, ${adapter}: stable evidence publishes once`, (t) => {
      const fx = fixture(t, "plan-x", adapter !== "github");
      fx.reset([]);
      const result = alone(fx, command);
      const [calls, files] = [fx.forgeCalls(), fx.files()];
      fx.reset([]);
      assert.deepEqual(result, fx.python());
      assert.equal(result.exitCode, 0);
      assert.deepEqual(files, fx.files());
      assert.equal(calls, fx.forgeCalls().repeat(2));
    });

    for (const [name, author, claimed, reviewer, code, text] of [
      [
        "a review by the author's own family holds",
        "google:gemini-4-neon@high",
        "anthropic:claude-opus-5-6@high",
        "google:openrouter/gemini-4-neon@high",
        3,
        "run select --role reviewer --implementer gemini-4-neon",
      ],
      [
        "a cross-family review writes the receipt Python accepts",
        "google:gemini-4-neon@high",
        "google:gemini-4-neon@high",
        "anthropic:claude-opus-5-6@high",
        0,
        "review receipt: cross-family google -> anthropic",
      ],
    ] as const)
      void test(`${engine}, ${adapter}: with no change, ${name}`, (t) => {
        const fx = fixture(t, "plan-x", adapter !== "github");
        writeFileSync(join(dirname(fx.assets), "catalog.local.yaml"), ROUTED);
        fx.reset([], []);
        const script = recorded(fx, author, claimed, reviewer);
        const options = { cwd: fx.repo, encoding: "utf8", env: fx.env } as const;
        const wrote = spawnSync("sh", ["-c", script], options);
        assert.equal(wrote.status, 0, wrote.stdout + wrote.stderr);
        const ledger = readFileSync(fx.ledger);
        rmSync(fx.ledger + ".selection-cache.json", { force: true });
        const oracle = fx.python();
        assert.equal(oracle.exitCode, code, oracle.stdout + oracle.stderr);
        assert.ok(oracle.stdout.includes(text), oracle.stdout);
        const receipt = fx.receiptText();
        const files = fx.files();
        fx.reset([], []);
        writeFileSync(fx.ledger, ledger);
        assert.deepEqual(alone(fx, command), oracle);
        assert.equal(fx.receiptText(), receipt);
        assert.deepEqual(fx.files(), files);
        if (code !== 0) return;
        const at = fx.args.indexOf("--write-receipt");
        const use = [...fx.args.slice(0, at), "--receipt", fx.args[at + 1] ?? ""];
        const words = [...use, ...fx.args.slice(at + 2), "--operation", "merge"];
        const orch = ["python3", join(SCRIPTS, "orch.py")];
        const merged = cli(fx, orch, words, { AO_ENGINE: "python" });
        // GitHub's own rule stops a direct merge after the receipt is accepted.
        const end =
          adapter === "github" ? "GitHub direct merge cannot condition" : "action: merged";
        assert.ok(merged.stdout.includes(end), merged.stdout + merged.stderr);
      });

    for (const [name, rows] of [
      [
        "an older dirty round",
        (fx: Fixture) => ({ ...fx.rows.review, run_id: "old", dirty: true }),
      ],
      [
        "a harmless report",
        () => ({
          event: "report",
          repo: "demo",
          ref: "7",
          ref_identity: {
            version: 1,
            kind: "unverified",
            item_kind: "unknown",
            item_id: "7",
            claim: "",
          },
        }),
      ],
    ] as const)
      void test(`${engine}, ${adapter}: ${name} holds, and its rerun lands through Python`, (t) => {
        const fx = fixture(t, "plan-x", adapter !== "github");
        const row = rows(fx);
        const { implementation, review, start } = fx.rows;
        // The dirty round is older than the clean one, so the whole ledger is replaced.
        fx.reset(name === "a harmless report" ? [...start, row] : [implementation, row, review]);
        changeBeforeReceipt(fx, "replace");
        const held = alone(fx, command);
        assert.equal(held.exitCode, 3, held.stdout + held.stderr);
        assert.ok(held.stdout.includes("the review ledger changed during verification; rerun "));
        assert.equal(fx.receiptText(), STALE);
        const ledger = readFileSync(fx.ledger, "utf8");

        // Without Python the same rerun cannot be decided, and never publishes.
        const standalone = rerun(fx, command, held.stdout, { AO_ALLOW_PYTHON: "0" });
        assert.notEqual(standalone.exitCode, 0, standalone.stdout);
        assert.equal(fx.receiptText(), STALE);
        assert.equal(readFileSync(fx.ledger, "utf8"), ledger);

        const landed = rerun(fx, command, held.stdout);
        assert.equal(landed.exitCode, 0, landed.stdout + landed.stderr);
        assert.notEqual(fx.receiptText(), STALE);
        assert.deepEqual(landed, fx.python());
      });
  }

for (const [engine, command] of ENGINES)
  for (const adapter of ADAPTERS)
    for (const [name, change, code] of [
      ["assets comment", "echo '# note' >> assets", 0],
      ["assets followups", "printf 'followups:\\n  - text: later\\n' >> assets", 0],
      ["updated below policy", "echo updated: 2027-01-02 >> assets", 0],
      ["integer to float", "sed -i 's/version: 1/version: 1.0/' assets", 3],
      ["round limit", "sed -i 's/max_rounds: 3/max_rounds: 4/' assets", 3],
      ["signed zero", "sed -i 's/weight: 0.0/weight: -0.0/' assets", 3],
      ["AGENTS.md touch", "touch AGENTS.md", 0],
      ["orchestration touch", "touch .agents/orchestration.md", 0],
      ["orchestration policy", "echo '- Land: manual' >> .agents/orchestration.md", 3],
      ["orchestration deletion", "rm .agents/orchestration.md", 3],
      ["assets policy", "echo 'new_policy: true' >> assets", 3],
      ["checkout policy", "echo '- Land: manual' >> AGENTS.md", 3],
    ] as const)
      void test(`${engine}, ${adapter}: ${name} during the final Git read`, (t) => {
        const fx = fixture(t, "plan-x", adapter !== "github");
        fx.reset([]);
        mkdirSync(join(fx.repo, ".agents"), { recursive: true });
        writeFileSync(join(fx.repo, ".agents/orchestration.md"), "- Land: squash merge\n");
        const policy = readFileSync(fx.assets, "utf8").replace(
          "  review:",
          "  review:\n    max_rounds: 3",
        );
        writeFileSync(fx.assets, "version: 1\nweight: 0.0\n" + policy);
        writeFileSync(
          join(fx.bin, "git"),
          `#!/bin/sh
case "$*" in
 *'refs/remotes/origin/main^{commit}')
    if test -e '${fx.ledger}.write.lock.sqlite'; then
      ${change.replace(" assets", ` '${fx.assets}'`)} || exit 2
      echo changed > '${fx.done}'
    fi;;
esac
PATH="\${PATH#*:}" exec git "$@"
`,
          { mode: 0o755 },
        );
        const result = alone(fx, command);
        assert.ok(existsSync(fx.done));
        assert.equal(result.exitCode, code, result.stdout + result.stderr);
        if (code === 3)
          assert.ok(
            result.stdout.includes(
              "landing inputs changed before writing the landing receipt; retry with",
            ),
          );
        assert.equal(fx.receiptText() === STALE, code === 3);
      });
