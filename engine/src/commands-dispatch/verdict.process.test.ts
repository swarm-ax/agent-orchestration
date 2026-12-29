import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { nodeLocks } from "../commands/landing/forge/node-locks.ts";
import { reviewsLockPath } from "../commands/landing/forge/state-files.ts";
import { cleanRef } from "../projection/clean-ref.ts";
import {
  assets,
  flags,
  identity,
  lines,
  pause,
  receipt,
  ref,
  round,
  rounds,
  runCases,
  sandbox,
  type Case,
  type Fields,
} from "./verdict-harness.process.test.ts";

const emergency = (
  name: string,
  grant: string,
  expected: Pick<Case, "defers" | "oracleExitCode">,
): Case => {
  const fable = "claude:claude-fable-5-2@high";
  const over = {
    rung: fable,
    candidates: [fable],
    score_breakdown: { [fable]: { capability: 2.0 } },
  };
  return {
    name,
    ...expected,
    args: flags({ "--model": "claude-fable-5-2" }),
    ledger: lines(receipt(over)),
    files: {
      "assets.yaml": assets
        .replace("[codex:*]", `[${grant}]`)
        .replace("[claude-opus-5-5]", "[claude-opus-5-5, claude-fable-5-2]"),
    },
  };
};
const held = flags({ "--effort": "low" });
const cases: Case[] = [
  { name: "plain verdict" },
  {
    name: "unverified settings beside an unsafe gate lock",
    args: flags({ "--provider": null, "--model": null, "--effort": null }),
    files: { "ledger.jsonl.gates.json": "{}", "ledger.jsonl.gates.json.lock.sqlite": "" },
    prepare({ work }) {
      chmodSync(join(work, "../home/ledger.jsonl.gates.json.lock.sqlite"), 0o644);
    },
  },
  {
    name: "cross-repository shadow with a missing Git object",
    history: ["r"],
    ledger: lines(
      receipt(),
      round({ repo: "other", ref: "#12", ref_identity: undefined, base: "1".repeat(40) }),
    ),
  },
  {
    name: "unsafe reviews WAL without a lock database",
    files: { "ledger.jsonl.reviews.lock.sqlite-wal": "unsafe WAL" },
    prepare({ work }) {
      chmodSync(join(work, "../home/ledger.jsonl.reviews.lock.sqlite-wal"), 0o644);
    },
    defers: true,
  },
  ...(
    [
      ["an emergency model granted", "claude-fable-5-2", {}],
      [
        "an emergency model granted for the task",
        "{target: claude-fable-5-2, when: {risk: [low]}}",
        {},
      ],
      [
        "an emergency grant for another task",
        "{target: claude-fable-5-2, when: {risk: [high]}}",
        { defers: true },
      ],
      [
        "an emergency grant with an end and a task",
        "{target: claude-fable-5-2, when: {risk: [low]}, until: 2026-01-01}",
        { defers: true },
      ],
      [
        "an emergency grant with an end",
        "{target: claude-fable-5-2, until: 2027-01-01}",
        { defers: true },
      ],
      ["an emergency model without a grant", "codex:*", { oracleExitCode: 3 }],
    ] as const
  ).map(([name, grant, expected]) => emergency(name, grant, expected)),
  {
    name: "repository aliases",
    files: {
      "assets.yaml": assets.replace("never", "never\n  ledger:\n    repo_aliases:\n      old: r"),
    },
  },
  {
    name: "aliased receipt repository",
    files: {
      "assets.yaml": assets.replace("never", "never\n  ledger:\n    repo_aliases:\n      r: s"),
    },
    defers: true,
  },
  { name: "executed model", args: flags({ "--executed-model": "claude-opus-5-5-20260101" }) },
  { name: "explicit harness", args: flags({ "--harness": "codex" }) },
  {
    name: "rows of another number",
    ledger: lines(receipt(), round({ ref: "github.com/o/r#120", ref_identity: null })),
  },
  { name: "a held dispatch", before: held, oracleExitCode: 0 },
  { name: "a hold without its row", before: held, rewrite: lines(receipt()), oracleExitCode: 0 },
  { name: "invalid gate index", files: { "ledger.jsonl.gates.json": "[]" }, defers: true },
  { name: "a ref outside github.com", args: flags({ "--ref": "o/r#12" }), defers: true },
  { name: "another repository", ledger: lines(receipt({ repo: "s" })) },
  {
    name: "fast rung without approval",
    ledger: lines(receipt({ service_tier: "fast" })),
    oracleExitCode: 3,
  },
  { name: "bound receipt", before: flags() },
  { name: "implementer", ledger: lines(receipt({ role: "implementer" })) },
  { name: "range receipt", ledger: lines(receipt({ base: "a", head: "b" })), defers: true },
  { name: "shorthand receipt", ledger: lines(receipt({ exact_shorthand: true })), defers: true },
  { name: "another role", args: flags({ "--role": "implementer" }) },
  { name: "another ref", args: flags({ "--ref": "github.com/o/r#13" }), defers: true },
  { name: "receipt ref differs", ledger: lines(receipt({ ref: "x" })), defers: true },
  {
    name: "receipt identity differs",
    ledger: lines(receipt({ ref_identity: { ...identity, item_id: "13" } })),
    defers: true,
  },
  { name: "other remote", remote: "https://github.com/o/other.git", defers: true },
  { name: "no worker run", args: flags({ "--worker-run": null }), defers: true },
  { name: "no provider", args: flags({ "--provider": null }) },
  { name: "other provider", args: flags({ "--provider": "codex" }), oracleExitCode: 3 },
  { name: "other model", args: flags({ "--model": "claude-sonnet-5-5" }), oracleExitCode: 3 },
  { name: "other executed", args: flags({ "--executed-model": "nothing" }), oracleExitCode: 3 },
  {
    name: "other effort",
    args: flags({ "--effort": "low", "--assets": "../home/assets.yaml" }),
    oracleExitCode: 3,
  },
  { name: "fast tier", args: flags({ "--service-tier": "fast" }), oracleExitCode: 3 },
  { name: "unknown model", args: flags({ "--model": "unknown" }) },
  {
    name: "avoided model",
    args: flags({ "--assets": "../home/assets.yaml" }),
    files: {
      "assets.yaml": assets.replace("never", "never\n  models:\n    avoid: [claude-opus-5-5]"),
    },
    oracleExitCode: 3,
  },
  {
    name: "avoided dated snapshot model",
    args: flags({ "--assets": "../home/assets.yaml" }),
    files: {
      "assets.yaml": assets.replace(
        "never",
        "never\n  models:\n    avoid: [claude-opus-5-5-20260101]",
      ),
    },
    oracleExitCode: 3,
  },
  {
    name: "avoided dated snapshot model without observed values",
    args: flags({
      "--assets": "../home/assets.yaml",
      "--provider": null,
      "--model": null,
      "--effort": null,
      "--service-tier": null,
    }),
    files: {
      "assets.yaml": assets.replace(
        "never",
        "never\n  models:\n    avoid: [claude-opus-5-5-20260101]",
      ),
    },
    oracleExitCode: 3,
  },
  {
    name: "verification off",
    files: { "assets.yaml": assets.replace("never", "never\n  dispatch:\n    verify: off") },
  },
  {
    name: "metered pool",
    files: { "assets.yaml": assets + "    pay_per_use: true\n" },
    oracleExitCode: 3,
  },
  { name: "a round of this pull request", ledger: lines(receipt(), ...rounds(1)) },
  { name: "two rounds under the recorded ref", ledger: lines(receipt(), ...rounds(2)) },
  {
    name: "rounds at the cap",
    ledger: lines(receipt(), ...rounds(3)),
  },
  {
    name: "a lower cap of the repository",
    policy: 'Review-options: {"max_rounds": 1}',
    ledger: lines(receipt(), ...rounds(1)),
  },
  {
    name: "a higher cap of the assets",
    ledger: lines(receipt(), ...rounds(3)),
    files: { "assets.yaml": assets.replace("never", "never\n  review:\n    max_rounds: 5") },
  },
  {
    name: "a cap decision",
    ledger: lines(receipt(), ...rounds(1), round({ ref: cleanRef(ref), event: "review-cap" })),
    defers: true,
  },
  { name: "a round orch.py recorded, with its gate row", recorded: true },
  {
    name: "rounds under two spellings",
    ledger: lines(receipt(), ...rounds(1), round()),
    defers: true,
  },
  {
    name: "a short form of the number",
    ledger: lines(receipt(), round({ ref: "PR-12" })),
    defers: true,
  },
  {
    name: "a round without an identity",
    ledger: lines(receipt(), round({ ref: "PR-12", ref_identity: null })),
    defers: true,
  },
  ...(
    [
      ["an observed file", flags().concat("--observed", "seen.json")],
      ["an observed file, joined", flags().concat("--observed=seen.json")],
    ] as const
  ).map(([name, args]) => ({
    name,
    args,
    files: { "seen.json": "{}" },
    refused: true,
  })),
  { name: "a resumed check", args: flags().concat("--resumed") },
  ...["5", "[a]", "{foo: bar}"].map((value) => ({
    name: `repository transfers ${value}`,
    files: {
      "assets.yaml": assets.replace("never", `never\n  review:\n    repo_transfers: ${value}`),
    },
    defers: true,
    refused: true,
  })),
  {
    name: "a renamed repository's row",
    ledger: lines(receipt(), {
      ...round({
        ref: cleanRef(ref),
        ref_identity: { ...identity, repo_path: "o/old", proof: { fetch: "github.com/o/old" } },
      }),
      event: "implementation",
    }),
    defers: true,
    refused: true,
  },
  {
    name: "another ref carrying the identity",
    ledger: lines(receipt(), { ...round({ ref: "#45" }), event: "implementation" }),
    defers: true,
    refused: true,
  },
  {
    name: "an earlier row of the same pull request",
    ledger: lines({ ...round({ ref: cleanRef(ref) }), event: "implementation" }, receipt()),
  },
  {
    name: "an earlier row under the raw ref",
    ledger: lines({ ...round(), event: "implementation" }, receipt()),
  },
  {
    name: "a bad line before",
    ledger: `{"event": \n${lines(receipt())}`,
    defers: true,
    refused: true,
  },
  {
    name: "a bad line after",
    ledger: `${lines(receipt())}not json\n`,
    defers: true,
    refused: true,
  },
  {
    name: "a truncated line",
    ledger: `${lines(receipt())}{"event":"implementation","ref":"x`,
    defers: true,
    refused: true,
  },
  { name: "an array line", ledger: `${lines(receipt())}["a"]\n`, defers: true, refused: true },
  ...["work", "o/r", "R", "zz"].map((repo) => ({
    name: `the same pull request under repository ${repo}`,
    ledger: lines(receipt(), {
      ...round({ ref: cleanRef(ref), repo }),
      event: "implementation",
    }),
    defers: true,
    refused: true,
  })),
  ...(
    [
      [
        "another identity",
        { ref_identity: { ...identity, repo_path: "o/old", proof: { fetch: "github.com/o/old" } } },
      ],
      ["another ref", { ref: "#45" }],
      ["another repository", { repo: "zz" }],
    ] as const
  ).map(([name, over]) => ({
    name: `an older receipt with ${name}`,
    ledger: lines(receipt({ run_id: "sel-0", ...over }), receipt()),
    defers: true,
    refused: true,
  })),
  {
    name: "an older receipt of the same pull request",
    ledger: lines(receipt({ run_id: "sel-0" }), receipt()),
  },
  { name: "a line that is no row", ledger: `${lines(receipt())}5\n`, defers: true },
  ...["  codex ", "co\ndex", ""].map((name) => ({
    name: `harness flag ${JSON.stringify(name)}`,
    args: flags({ "--harness": name }),
    defers: true,
  })),
  {
    name: "a tab in the harness variable",
    env: { AGENT_ORCHESTRATION_HARNESS: "co\tdex" },
    defers: true,
  },
  { name: "a plain harness variable", env: { AGENT_ORCHESTRATION_HARNESS: "codex" } },
  {
    name: "another time zone without --now",
    args: flags({ "--now": null }),
    env: { TZ: "Pacific/Chatham" },
    ledger: lines(receipt({ ts: `${new Date().toISOString().slice(0, 19)}+00:00` })),
    defers: true,
  },
];

await runCases(cases);

/** The two locks of a write, each by the file that holds it. */
const reviews = reviewsLockPath;
const writers = (ledger: string): string => `${ledger}.write.lock.sqlite`;
const binding = { event: "select", run_id: "sel-1", ref: "x" };
const late: [string, Fields[], (ledger: string) => string, string][] = [
  ["reviews lock and sees the cap reached", rounds(3), reviews, "handled 3"],
  ["reviews lock and sees a binding", [binding], reviews, "defer"],
  ["writers' lock and sees a binding", [binding], writers, "defer"],
];
for (const [name, added, lockOf, outcome] of late) {
  await test(`dispatch-check verdict waits for the ${name}`, async () => {
    const base = realpathSync(mkdtempSync("/tmp/dispatch-verdict-"));
    try {
      const side = sandbox({ name }, base);
      const ledger = join(side.home, "ledger.jsonl");
      const started = join(base, "started");
      const entry = new URL("entry.ts", import.meta.url).href;
      const call = [
        flags(),
        {
          cwd: side.work,
          assetsPath: side.env.AGENT_ORCHESTRATION_ASSETS,
          repoRoot: side.work,
          env: side.env,
        },
      ];
      const script = `import { runDispatchCheck } from ${JSON.stringify(entry)};
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(started)}, "");
const out = runDispatchCheck(...${JSON.stringify(call)});
process.stdout.write(out.status === "defer" ? "defer" : out.status + " " + out.exitCode);`;
      let child: ReturnType<typeof spawn> | undefined;
      let output = "";
      let closed: Promise<unknown> | undefined;
      const free = () => assert.fail("the test holds the lock first");
      nodeLocks({ sleep: free }).lock(lockOf(ledger), () => {
        child = spawn(process.execPath, ["--input-type=module", "-e", script], { env: side.env });
        child.stdout?.on("data", (chunk) => (output += String(chunk)));
        closed = new Promise((done) => child?.on("close", done));
        for (let waited = 0; !existsSync(started) && waited < 600; waited++) pause(50);
        // Long enough for the checks made before the lock.
        pause(2000);
        appendFileSync(ledger, lines(...added));
      });
      await closed;
      assert.equal(output, outcome);
      assert.equal(
        readFileSync(ledger, "utf8"),
        lines(receipt(), ...added),
        "nothing but the holder's",
      );
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
}
