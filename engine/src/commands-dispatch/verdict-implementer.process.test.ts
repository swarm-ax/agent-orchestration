import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";
import { nodeLocks } from "../commands/landing/forge/node-locks.ts";
import { cleanRef } from "../projection/clean-ref.ts";
import { runDispatchCheck } from "./entry.ts";
import {
  assets,
  flags,
  identity,
  lines,
  NOW,
  pause,
  paused,
  receipt,
  ref,
  root,
  round,
  rounds,
  runCases,
  sandbox,
  type Case,
  type Fields,
} from "./verdict-harness.process.test.ts";

const orch = join(root, "skills/agent-orchestration/scripts/orch.py");
const handedOff = { _AO_HANDED_OFF: "1" };
const imp = (over: Fields = {}): Fields => receipt({ role: "implementer", ...over });
const localIdentity = (localRef: string, repo = "r"): Fields => ({
  version: 1,
  kind: "local",
  namespace: repo,
  local_id: localRef,
});
const retroRow = (event: string, over: Fields = {}): Fields => ({
  event,
  ts: "2026-03-02T10:30:00+00:00",
  repo: "r",
  ref: cleanRef(ref),
  ref_identity: identity,
  ...over,
});

const cases: Case[] = [
  { name: "implementer plain verdict", ledger: lines(imp()), env: handedOff },
  {
    name: "implementer with explicit role flag",
    ledger: lines(imp()),
    args: flags({ "--role": "implementer" }),
    env: handedOff,
  },
  {
    name: "implementer with executed model and harness",
    ledger: lines(imp()),
    args: flags({ "--executed-model": "claude-opus-5-5-20260101", "--harness": "codex" }),
    env: handedOff,
  },
  {
    name: "implementer with local safe ref",
    ledger: lines(imp({ ref: "item-7", ref_identity: localIdentity("item-7") })),
    args: flags({ "--ref": "item-7" }),
    env: handedOff,
  },
  {
    name: "implementer replay with unspent receipts in ledger",
    ledger: lines(
      imp({ run_id: "sel-unspent-same" }),
      imp({
        run_id: "sel-unspent-other",
        ref: "github.com-o-r#99",
        ref_identity: { ...identity, item_id: "99" },
      }),
      receipt({ run_id: "sel-unspent-reviewer" }),
      imp({
        run_id: "sel-unspent-foreign",
        repo: "other",
        ref: "#12",
        ref_identity: undefined,
      }),
      imp(),
    ),
    env: handedOff,
  },
  {
    name: "implementer beside usage and quota-sample rows for the same number",
    ledger: lines(
      imp(),
      {
        event: "usage",
        ts: "2026-03-02T11:30:00+00:00",
        ref: "#12",
        role: "implementer",
        provider: "claude",
        model: "claude-opus-5-5",
      },
      {
        event: "quota-sample",
        ts: "2026-03-02T11:31:00+00:00",
        ref: "#12",
        provider: "claude",
      },
    ),
    env: handedOff,
  },
  {
    name: "reviewer beside usage and quota-sample rows for the same number",
    ledger: lines(
      receipt(),
      {
        event: "usage",
        ts: "2026-03-02T11:30:00+00:00",
        ref: "#12",
        role: "reviewer",
        provider: "claude",
        model: "claude-opus-5-5",
      },
      {
        event: "quota-sample",
        ts: "2026-03-02T11:31:00+00:00",
        ref: "#12",
        provider: "claude",
      },
    ),
    env: handedOff,
  },
  {
    name: "implementer under the review cap",
    ledger: lines(imp(), ...rounds(2)),
    env: handedOff,
  },
  {
    name: "implementer at the review cap",
    ledger: lines(imp(), ...rounds(3)),
    env: handedOff,
  },
  {
    name: "implementer beside another repository's review round",
    ledger: lines(imp(), round({ repo: "other", ref: "#12", ref_identity: undefined })),
    env: handedOff,
  },
  {
    name: "implementer beside legacy retro dispatch without reservation state",
    ledger: lines(imp(), retroRow("dispatch")),
    env: handedOff,
  },
  {
    name: "implementer beside retro reservation for another ref",
    ledger: lines(
      imp(),
      retroRow("dispatch", {
        ref: "github.com-o-r#99",
        ref_identity: { ...identity, item_id: "99" },
        reservation_state: "reserved",
        expires_at: "2026-03-02T14:00:00+00:00",
      }),
    ),
    env: handedOff,
  },
  {
    name: "implementer beside retro reservation for another repo",
    ledger: lines(
      imp(),
      retroRow("dispatch", {
        repo: "other",
        ref: "#12",
        ref_identity: undefined,
        reservation_state: "reserved",
        expires_at: "2026-03-02T14:00:00+00:00",
      }),
    ),
    env: handedOff,
  },
  {
    name: "implementer with reserved retro dispatch defers",
    ledger: lines(
      imp(),
      retroRow("dispatch", {
        reservation_state: "reserved",
        expires_at: "2026-03-02T14:00:00+00:00",
      }),
    ),
    defers: true,
    env: handedOff,
  },
  {
    name: "implementer with confirmed retro dispatch defers",
    ledger: lines(
      imp(),
      retroRow("dispatch", {
        reservation_state: "confirmed",
        expires_at: "2026-03-02T14:00:00+00:00",
      }),
    ),
    defers: true,
    env: handedOff,
  },
  {
    name: "implementer with retro dispatch-hold defers",
    ledger: lines(imp(), retroRow("dispatch-hold")),
    defers: true,
    refused: true,
    env: handedOff,
  },
  {
    name: "implementer with retro dispatch-exempt reservation defers",
    ledger: lines(
      imp(),
      retroRow("dispatch-exempt", {
        reservation_state: "reserved",
        expires_at: "2026-03-02T14:00:00+00:00",
      }),
    ),
    defers: true,
    env: handedOff,
  },
  {
    name: "implementer with final-review flag and a rangeless receipt refuses",
    ledger: lines(imp()),
    args: [...flags({ "--base": "a".repeat(40), "--head": "b".repeat(40) }), "--final-review"],
    refused: true,
    env: handedOff,
  },
  {
    name: "implementer with mismatched role flag refuses natively",
    ledger: lines(imp()),
    args: flags({ "--role": "reviewer" }),
    refused: true,
    env: handedOff,
  },
  {
    name: "orchestrator receipt without shorthand",
    ledger: lines(receipt({ role: "orchestrator", complexity: null, risk: null })),
    env: handedOff,
  },
  {
    name: "implementer with paused plan on local ref holds",
    ledger: lines(imp({ ref: "item-7", ref_identity: localIdentity("item-7") })),
    args: flags({ "--ref": "item-7" }),
    files: paused("plan", "item-7"),
    env: handedOff,
  },
  {
    name: "implementer with bound receipt",
    ledger: lines(imp()),
    before: flags(),
    env: handedOff,
  },
  {
    name: "implementer with repository aliases",
    ledger: lines(imp()),
    files: {
      "assets.yaml": assets.replace("never", "never\n  ledger:\n    repo_aliases:\n      old: r"),
    },
    env: handedOff,
  },
];

await runCases(cases);

for (const [label, row] of [
  [
    "reserved dispatch",
    retroRow("dispatch", {
      reservation_state: "reserved",
      expires_at: "2026-03-02T14:00:00+00:00",
    }),
  ],
  ["dispatch-hold", retroRow("dispatch-hold")],
] as const) {
  await test(`implementer retro guard defer reason (${label})`, () => {
    const base = realpathSync(mkdtempSync("/tmp/dispatch-imp-retro-reason-"));
    try {
      mkdirSync(join(base, "a"));
      const side = sandbox(
        { name: label, ledger: lines(imp(), row), env: handedOff },
        join(base, "a"),
      );
      const actual = runDispatchCheck(flags(), {
        cwd: side.cwd,
        assetsPath: side.env.AGENT_ORCHESTRATION_ASSETS,
        repoRoot: side.work,
        env: side.env,
      });
      assert.equal(actual.status, "defer");
      assert.equal(actual.reason, "retro dispatch reservation needs Python");
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
}

for (const [label, targetRef] of [
  ["github PR ref", ref],
  ["local safe ref", "item-7"],
  ["local plan ref", "plan:need-match-parity"],
] as const) {
  await test(`Python select followed by engine implementer verdict (${label})`, () => {
    const base = realpathSync(mkdtempSync("/tmp/dispatch-imp-select-"));
    try {
      const [engine, oracle] = ["a", "b"].map((name) => {
        mkdirSync(join(base, name));
        return sandbox({ name, ledger: "", env: handedOff }, join(base, name));
      });
      assert.ok(engine !== undefined && oracle !== undefined);
      const selectArgs = [
        orch,
        "select",
        "--role",
        "implementer",
        "--ref",
        targetRef,
        "--complexity",
        "standard",
        "--risk",
        "low",
        "--available",
        "claude:claude-opus-5-5",
        "--run-id",
        "sel-py-1",
        "--now",
        "2026-03-02T11:30:00+00:00",
      ];
      for (const side of [engine, oracle]) {
        const picked = spawnSync("python3", selectArgs, {
          cwd: side.cwd,
          env: side.env,
          encoding: "utf8",
          timeout: PROCESS_HANG_TIMEOUT_MS,
        });
        assert.equal(picked.status, 0, picked.stderr + picked.stdout);
      }
      const receiptRow = JSON.parse(
        readFileSync(join(engine.home, "ledger.jsonl"), "utf8").trim().split("\n").at(-1) ?? "{}",
      ) as { rung?: string; service_tier?: string };
      const rung = receiptRow.rung ?? "";
      const [providerModel = "", effort = ""] = rung.split("@");
      const [provider = "", model = ""] = providerModel.split(":");
      const checkArgs = flags({
        "--ref": targetRef,
        "--selection": "sel-py-1",
        "--now": NOW,
        "--provider": provider,
        "--model": model,
        "--effort": effort,
        "--service-tier": receiptRow.service_tier ?? "default",
        "--worker-run": "run-py-1",
      });
      const actual = runDispatchCheck(checkArgs, {
        cwd: engine.cwd,
        assetsPath: engine.env.AGENT_ORCHESTRATION_ASSETS,
        repoRoot: engine.work,
        env: engine.env,
      });
      assert.equal(actual.status, "handled", JSON.stringify(actual));
      const expected = oracle.python(checkArgs);
      assert.equal(actual.stdout, expected.stdout, expected.stderr);
      assert.equal(actual.exitCode, expected.status);
      assert.equal(expected.stderr, "");
      assert.deepEqual(engine.state(), oracle.state());
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
}

await test("implementer verdict waits for the retro lock and sees a late reservation", async () => {
  const base = realpathSync(mkdtempSync("/tmp/dispatch-imp-retro-lock-"));
  try {
    const side = sandbox({ name: "retro lock", ledger: lines(imp()), env: handedOff }, base);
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
process.stdout.write(runDispatchCheck(...${JSON.stringify(call)}).status);`;
    const added = retroRow("dispatch", {
      reservation_state: "reserved",
      expires_at: "2026-03-02T14:00:00+00:00",
    });
    let child: ReturnType<typeof spawn> | undefined;
    let output = "";
    let closed: Promise<unknown> | undefined;
    const free = () => assert.fail("the test holds the lock first");
    nodeLocks({ sleep: free }).lock(`${realpathSync.native(ledger)}.retro.lock.sqlite`, () => {
      child = spawn(process.execPath, ["--input-type=module", "-e", script], { env: side.env });
      child.stdout?.on("data", (chunk) => (output += String(chunk)));
      closed = new Promise((done) => child?.on("close", done));
      for (let waited = 0; !existsSync(started) && waited < 600; waited++) pause(50);
      pause(2000);
      appendFileSync(ledger, lines(added));
    });
    await closed;
    assert.equal(output, "defer");
    assert.equal(
      readFileSync(ledger, "utf8"),
      lines(imp(), added),
      "nothing but the holder's reservation",
    );
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
