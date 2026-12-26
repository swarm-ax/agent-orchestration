import assert from "node:assert/strict";
import { mkdirSync, appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import {
  fixture,
  pythonSelect,
  provenRound,
  jsonLine,
  type Box,
} from "../../tooling/parity/select-journal-fixture.ts";
import { tryLoadAssetsMap } from "../host/discovery-guard.ts";
import { readDiscoveryCache, writeDiscoveryCache, buildDiscoveryCache } from "../host/discovery.ts";
import { resetWrite, writeGuard } from "../slice-router/wrote.ts";
import { runSelect } from "./entry.ts";

const pull = "github.com/acme/orchard#7";
const author = "claude-opus-5-5";
const sibling = "claude:claude-sonnet-5-5";
const cross = "codex:gpt-6-2-sol";
const review = [
  "--role",
  "reviewer",
  "--implementer",
  author,
  "--complexity",
  "standard",
  "--risk",
  "low",
  "--ref",
  pull,
  "--run-id",
  "auto",
  "--available",
];

function silent(b: Box, args: string[], before: string) {
  assert.equal(readFileSync(b.ledger, "utf8"), before);
  assert.equal(writeGuard(["select", ...args]), undefined);
}
function compare(
  b: Box,
  args: string[],
  expected: "dispatch" | "cap" | "defer" | "c6",
  offer = cross,
  omitted = "codex",
  unsupported = false,
) {
  const before = readFileSync(b.ledger, "utf8");
  resetWrite();
  const n = runSelect(args, b.env);
  if (unsupported || expected !== "dispatch") silent(b, args, before);
  else writeFileSync(b.ledger, before);
  const p = pythonSelect(b, args);
  if (unsupported) {
    assert.deepEqual(n, { kind: "defer", reason: "the assets file needs the full check" });
    assert.equal(p.status, expected === "dispatch" ? 0 : 3, p.stdout + p.stderr);
    assert.ok(
      p.stdout.includes(
        expected === "dispatch" ? "action: dispatch " : "action: run orch.py review-round --cap ",
      ),
      p.stdout,
    );
    if (expected !== "dispatch")
      assert.equal(
        p.stdout.includes("report it to the user"),
        readFileSync(b.env.assetsPath, "utf8").includes("on_cap: ask"),
      );
    return;
  }
  if (expected === "cap" || expected === "defer") {
    assert.equal(p.status, 3, p.stdout + p.stderr);
    assert.ok(p.stdout.includes("action: run orch.py review-round --cap "), p.stdout);
    if (expected === "defer") {
      assert.deepEqual(n, { kind: "defer", reason: "plan item review hold or advisory" });
    } else
      assert.deepEqual(n, { kind: "handled", exitCode: 3, stdout: p.stdout, stderr: p.stderr });
    return;
  }
  assert.equal(p.status, 0, p.stdout + p.stderr);
  assert.ok(p.stdout.includes("action: dispatch "), p.stdout);
  assert.ok(p.stdout.includes(offer.replace(":", "/")), p.stdout);
  assert.equal(n.kind, "handled", JSON.stringify(n));
  if (expected === "c6") {
    assert.ok(
      p.stdout.includes("action: dispatch reviewer " + offer.replace(":", "/") + " @ "),
      p.stdout,
    );
    assert.ok(p.stdout.includes("use a fresh review context"), p.stdout);
    assert.equal(p.stdout.includes("bind its run"), args.includes("--run-id"));
    assert.equal(
      p.stdout.includes("same-model, fresh context"),
      offer.endsWith(args[args.indexOf("--implementer") + 1] ?? ""),
    );
    assert.deepEqual(n, {
      kind: "handled",
      exitCode: 1,
      stderr: "",
      stdout:
        `error: partial --available forces same-family review while fresh t3 discovery has runnable cross-family pool(s): ${omitted}\n` +
        `action: rerun select without --available to use full t3 discovery (or include ${omitted} in --available, or pass --exclude-provider <id> to narrow)\n`,
    });
  } else {
    assert.equal(n.exitCode, 0, n.stdout);
    const normalize = (s: string) => s.split("--selection ")[0];
    assert.equal(normalize(n.stdout), normalize(p.stdout));
  }
}
const floor = [...review.slice(0, -3), "--available"];
const forms = {
  receipt: review,
  floor,
  implicitReceipt: review.slice(2),
  implicitFloor: floor.slice(2),
};
for (const offer of [sibling, "claude:" + author])
  for (const file of [false, true])
    for (const [form, args] of Object.entries(forms))
      await test(`C6 ${offer} ${file ? "file" : "inline"} ${form}`, () =>
        fixture((b) => {
          if (file) writeFileSync(join(b.work, "offers"), offer);
          compare(b, [...args, file ? "@offers" : offer], "c6", offer);
        }));

await test("C6 with the other family as author", () =>
  fixture((b) => {
    compare(
      b,
      [...review.map((x) => (x === author ? "gpt-6-2-sol" : x)), cross],
      "c6",
      cross,
      "claude",
    );
  }));
await test("no item, no C6", () =>
  fixture((b) => {
    const args = [...review.slice(0, 8), "--available", sibling];
    assert.deepEqual(runSelect(args, b.env), { kind: "defer", reason: "no offer meets the tier" });
    silent(b, args, "");
    const p = pythonSelect(b, args);
    assert.equal(p.status, 0, p.stdout + p.stderr);
    assert.ok(p.stdout.includes("action: dispatch reviewer claude/claude-sonnet-5-5 @ "), p.stdout);
  }));
for (const edge of [
  "cross offered",
  "stale",
  "manual",
  "disabled",
  "same family",
  "unknown",
  "unrated",
  "emergency",
  "below floor",
  "coordinator",
  "empty",
  "multiple",
  "avoid",
  "exhausted",
  "explicitly unavailable",
]) {
  await test("C6 boundary: " + edge, () =>
    fixture((b, path) => {
      const cached = readDiscoveryCache(path);
      assert.ok(cached);
      const other = cached.providers.find((p) => p.id === "codex");
      assert.ok(other);
      let offer = sibling;
      if (edge === "cross offered") offer += "," + cross;
      if (edge === "same family") other.models = [author];
      if (edge === "unknown") other.models = ["unknown"];
      if (edge === "unrated") other.models = ["gpt-6-2-astra"];
      if (edge === "emergency") other.models = ["gpt-6-3-astra"];
      if (edge === "below floor") other.models = ["gpt-oss-120b"];
      if (edge === "coordinator") other.models = ["gemini-pro-orchestrator-neon"];
      if (edge === "empty") other.models = [];
      if (edge === "disabled") other.canRunChildTask = false;
      if (edge === "multiple") cached.providers.push({ ...other, id: "other" });
      if (edge === "avoid" || edge === "exhausted") {
        const config = edge === "avoid" ? "policy: avoid" : "status: exhausted";
        const assets = b.env.assetsPath;
        writeFileSync(
          assets,
          readFileSync(assets, "utf8").replace("codex\n    status: ok", "codex\n    " + config),
        );
      }
      if (edge === "explicitly unavailable") {
        writeFileSync(
          join(b.work, "offers"),
          JSON.stringify({
            providers: [
              {
                providerInstanceId: "claude",
                canRunChildTask: true,
                models: ["claude-sonnet-5-5"],
              },
              { providerInstanceId: "codex", canRunChildTask: false, models: ["gpt-6-2-sol"] },
            ],
          }),
        );
        offer = "@offers";
      }
      writeDiscoveryCache(
        path,
        buildDiscoveryCache({
          harness: "t3",
          source: edge === "manual" ? "manual" : "file",
          providers: cached.providers,
          assets: tryLoadAssetsMap(b.env.env, b.work, b.env.assetsPath),
          now: edge === "stale" ? new Date(0) : new Date(),
        }),
      );
      compare(
        b,
        [...review, offer],
        edge === "multiple" ? "c6" : "dispatch",
        edge === "cross offered" ? cross : sibling,
        "codex, other",
      );
    }),
  );
}
const plan = `# Garden

## Current state

### Items

| ID | Item | State | PR / issue | Needs owner | Threads | Note | After | Updated |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| seed | Seed | pending | | no | | | | |
`;
const implement = [
  "--complexity",
  "standard",
  "--risk",
  "low",
  "--plan",
  "garden",
  "--role",
  "implementer",
  "--ref",
  "seed",
  "--available",
  cross,
];
for (const role of ["reviewer", "implementer"])
  for (const policy of ["ask", "close-and-redesign", "default"])
    for (const count of [1, 2, 3])
      await test(`cap ${role} ${policy} ${count}/2`, () =>
        fixture((b) => {
          const impl = role === "implementer";
          if (impl) writeFileSync(join(b.root, "home/plans/garden.md"), plan);
          appendFileSync(join(b.work, "AGENTS.md"), `- Review-options: {"max_rounds":2}\n`);
          if (policy !== "default")
            appendFileSync(b.env.assetsPath, `preferences:\n  review:\n    on_cap: ${policy}\n`);
          const identity = impl
            ? {
                ref: "seed",
                ref_identity: { version: 1, kind: "local", namespace: "orchard", local_id: "seed" },
              }
            : {};
          for (let i = 0; i < count; i++)
            appendFileSync(b.ledger, jsonLine(provenRound(i, 7, undefined, identity)));
          compare(
            b,
            impl ? implement : [...review, cross],
            count < 2 ? "dispatch" : impl ? "defer" : "cap",
            cross,
            "codex",
            policy !== "default",
          );
        }));
for (const counting of ["patch", "review"])
  await test("two reviews of one patch: " + counting, () =>
    fixture((b) => {
      appendFileSync(join(b.work, "AGENTS.md"), `- Review-options: {"max_rounds":2}\n`);
      if (counting === "review")
        appendFileSync(b.env.assetsPath, "preferences:\n  review:\n    round_counting: review\n");
      for (const i of [0, 1])
        appendFileSync(
          b.ledger,
          jsonLine(provenRound(i, 7, undefined, { patch_id: "a".repeat(40) })),
        );
      compare(
        b,
        [...review, cross],
        counting === "patch" ? "dispatch" : "cap",
        cross,
        "codex",
        counting === "review",
      );
    }),
  );
for (const saved of [true, false])
  await test("final-review binds only if saved for this PR: " + saved, () =>
    fixture((b) => {
      const { ref, ref_identity } = provenRound(0, saved ? 7 : 8);
      appendFileSync(
        b.ledger,
        jsonLine({
          event: "review-cap",
          repo: "orchard",
          ref,
          ref_identity,
          decision: "final-review",
        }),
      );
      compare(b, [...review, cross], saved ? "cap" : "dispatch");
    }),
  );
await test("cap precedes C6", () => fixture((b) => compare(b, [...review, sibling], "cap"), true));

// Import the real launcher, changing only the instant at which the competing writer runs.
// A marker makes a missing hook a failure even if the command already refused for another reason.
const inject = String.raw`
import json, os, sys
sys.argv.pop(0)
sys.path.insert(0, os.path.dirname(sys.argv[0]))
import orch
module, name, path, data = json.loads(os.environ["SELECT_MUTATION"])
target = orch._sibling_module(module) if module else orch
original = getattr(target, name)
def mutate(*args, **kwargs):
    setattr(target, name, original)
    with open(path, "a", encoding="utf8") as out:
        out.write(data)
    print("mutation applied", file=sys.stderr)
    return original(*args, **kwargs)
setattr(target, name, mutate)
sys.exit(orch.main())
`;
const mutations = [
  ["git config", "work/.git/config", "\n# changed\n"],
  ["git HEAD", "work/.git/HEAD", "\n"],
  ["packed refs", "work/.git/packed-refs", "# pack-refs with: peeled\n"],
  ["worktree config", "work/.git/config.worktree", "# changed\n"],
  ["policy", "work/AGENTS.md", "\n"],
  ["policy override", "work/.agents/orchestration.md", "## Orchestration\n"],
  ["assets", "home/assets.yaml", "preferences:\n  selection:\n    receipt_ttl_hours: 12\n"],
  ["plan", "home/plans/garden.md", '\n<!-- orch:paused {"ref acme/orchard#7":"wait"} -->\n'],
  ["ledger", "home/ledger.jsonl", jsonLine(provenRound(0))],
] as const;
const receipt = [...review, cross];
function prepare(b: Box) {
  mkdirSync(join(b.work, ".agents"));
  writeFileSync(
    join(b.root, "home/plans/garden.md"),
    plan.replace("pending | |", "pending | " + pull + " |"),
  );
}
function race(b: Box, point: string, apply: () => void) {
  const exec = Object.getOwnPropertyDescriptor(DatabaseSync.prototype, "exec")
    ?.value as DatabaseSync["exec"];
  let armed = false;
  let reloads = 0;
  let writes = 0;
  function change() {
    apply();
    writes++;
  }
  DatabaseSync.prototype.exec = function (sql: string) {
    const result = exec.call(this, sql);
    if (armed && sql.trim().toUpperCase() === "BEGIN IMMEDIATE") {
      armed = false;
      change();
    }
    return result;
  };
  try {
    resetWrite();
    const result = runSelect(receipt, {
      ...b.env,
      selectHooks: {
        beforeLock: (attempt) => {
          const second = point.startsWith("retry") || point === "reload";
          if (second && attempt === 0) {
            // Force the bounded reread without changing identity evidence.
            appendFileSync(join(b.root, "home/plans/garden.md"), "\n");
            return;
          }
          if (point === "reload" || attempt !== Number(second)) return;
          if (point === "locked" || point === "retryLocked") armed = true;
          else change();
        },
        onReload: () => {
          reloads++;
          if (point === "reload") change();
        },
      },
    });
    assert.equal(writes, 1, JSON.stringify(result));
    const ledger = readFileSync(b.ledger, "utf8");
    return {
      kind: result.kind,
      dispatch:
        result.kind === "handled" &&
        result.exitCode === 0 &&
        result.stdout.includes("action: dispatch reviewer"),
      wrote: writeGuard(["select", ...receipt]) !== undefined,
      ledger,
      printed: "stdout" in result || "stderr" in result,
      reloads,
    };
  } finally {
    DatabaseSync.prototype.exec = exec;
  }
}
// Python holds its reviews lock throughout. Pair each native window with a
// distinct Python hook after identity capture and before the guarded append.
const windows = [
  ["beforeLock", "orch_selection_receipts", "record"],
  ["locked", "orch_identity_admission", "validate_effect"],
  ["reload", "orch_dispatch_select", "_eval_select"],
  ["retry", "orch_selection_receipts", "receipt_row"],
  ["retryLocked", "orch_selection_receipts", "append"],
] as const;
for (const [label, file, data] of mutations) {
  for (const [point, module, name] of windows) {
    await test(`select evidence: ${label} at ${point}`, () => {
      fixture((b) => {
        prepare(b);
        b.env.env = {
          ...b.env.env,
          SELECT_MUTATION: JSON.stringify([module, name, join(b.root, file), data]),
        };
        const p = pythonSelect(b, receipt, inject);
        assert.ok(p.stderr.includes("mutation applied"), p.stderr);
        if (label === "plan") {
          assert.equal(p.status, 0, p.stdout);
          assert.ok(p.stdout.includes("action: dispatch reviewer"), p.stdout);
        } else {
          assert.equal(p.status, 1, p.stdout + p.stderr);
          assert.ok(
            p.stdout.includes("action: identity evidence changed before admission"),
            p.stdout,
          );
          assert.equal(readFileSync(b.ledger, "utf8"), label === "ledger" ? data : "");
        }
      });
      fixture((b) => {
        prepare(b);
        const n = race(b, point, () => appendFileSync(join(b.root, file), data));
        assert.deepEqual(
          { ...n, ledger: n.ledger === (label === "ledger" ? data : "") },
          {
            kind: "defer",
            dispatch: false,
            wrote: false,
            ledger: true,
            printed: false,
            reloads: 1,
          },
        );
      });
    });
  }
}

// Pause evaluation precedes identity capture. A late plan edit alone does not
// invalidate Python's identity, but the same edit before work_hold must stop it.
await test("pause visible during work_hold", () =>
  fixture((b) => {
    prepare(b);
    const change = mutations.find(([label]) => label === "plan");
    assert.ok(change);
    const [, file, data] = change;
    b.env.env = {
      ...b.env.env,
      SELECT_MUTATION: JSON.stringify(["", "work_hold", join(b.root, file), data]),
    };
    const p = pythonSelect(b, receipt, inject);
    assert.ok(p.stderr.includes("mutation applied"), p.stderr);
    assert.equal(p.status, 0, p.stdout);
    assert.ok(p.stdout.includes("action: hold "), p.stdout);
    assert.equal(readFileSync(b.ledger, "utf8"), "");
    resetWrite();
    const n = runSelect(receipt, b.env);
    assert.equal(n.kind, "defer", JSON.stringify(n));
    silent(b, receipt, "");
  }));
