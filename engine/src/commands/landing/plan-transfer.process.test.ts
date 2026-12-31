import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { test } from "node:test";

import { landCheckCmd } from "./entry-p9b.ts";
import { git, appendRow, makeAdapter } from "./node-compositor-fixture.test.ts";
import { fixture, plan, target } from "./plan-ref-fixture.process.test.ts";

// Plan author runs, selection scope and enriched implementation receipts must
// reach Python before any receipt or lock. Plain exact transfers stay native.
for (const event of [
  "complete",
  "select",
  "self-review",
  "select-floor",
  "select-receipt",
  "implementation",
]) {
  for (const field of ["run_id", "worker_run"]) {
    void test(`transfer evidence: ${event} ${field}`, (t) => {
      const fx = fixture(t);
      const argv = fx.args(plan, fx.live);
      const reset = () => {
        fx.reset();
        if (event === "implementation") {
          writeFileSync(
            fx.ledger,
            readFileSync(fx.ledger, "utf8").replace(
              '"event":"implementation"',
              `"event":"implementation","${field}":"review-${plan}"`,
            ),
          );
        } else
          appendRow(fx.ledger, {
            event,
            repo: "demo",
            ref: plan,
            role: "implementer",
            [field]: "review-" + plan,
            ts: "2026-12-25T08:00:00Z",
            ref_identity: { version: 1, kind: "local", namespace: "demo", local_id: plan },
          });
      };
      reset();
      const before = fx.files();
      const direct = landCheckCmd(argv, { cwd: fx.repo, env: fx.env });
      assert.deepEqual(fx.files(), before);
      assert.equal(direct.status, "defer");
      reset();
      const ts = fx.run("ts", argv);
      const files = fx.files();
      reset();
      const py = fx.run("python", argv);
      assert.deepEqual(ts, py);
      assert.deepEqual(comparable(files), comparable(fx.files()));
      if (["complete", "select", "self-review"].includes(event)) {
        assert.equal(py.exitCode, 3);
        assert.ok(py.stdout.includes("independent review"), py.stdout);
        assert.equal(fx.receiptText(), null);
      }
    });
  }
}

void test("a different implementer run still allows a receipt through Python", (t) => {
  const fx = fixture(t);
  const argv = fx.args(plan, fx.live);
  const reset = () => {
    fx.reset();
    appendRow(fx.ledger, {
      event: "complete",
      ref: plan,
      repo: "demo",
      role: "implementer",
      run_id: "other-run",
      ts: "2026-12-25T08:00:00Z",
    });
  };
  reset();
  const ts = fx.run("ts", argv);
  const files = fx.files();
  reset();
  const py = fx.run("python", argv);
  assert.deepEqual(ts, py);
  assert.equal(py.exitCode, 0, py.stdout);
  assert.deepEqual(comparable(files), comparable(fx.files()));
  assert.notEqual(fx.receiptText(), null);
});

// Compare lock names and SQLite headers across different SQLite builds.
// Gate telemetry allocates a fresh timestamp and idempotency key on each run.
function comparable(files: ReturnType<ReturnType<typeof fixture>["files"]>) {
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

// Only an exact same-project mismatch overrides one-call discovery.
for (const rows of ["plan", "missing", "cap"] as const) {
  void test("one-call recovery " + rows, (t) => {
    const fx = fixture(t);
    const argv = fx.args(rows === "cap" ? plan : "plan-y", fx.live);
    argv.splice(argv.indexOf("--write-receipt"), 2, "--operation", "merge");
    fx.reset(rows);
    const direct = landCheckCmd(argv, { cwd: fx.repo, env: fx.env });
    const files = fx.files();
    fx.reset(rows);
    const py = fx.run("python", argv);
    assert.deepEqual(direct, { status: "handled", ...py });
    assert.deepEqual(comparable(files), comparable(fx.files()));
    assert.equal(py.exitCode, 3);
    if (rows === "plan")
      assert.ok(py.stdout.includes("action: orch.py land-check --plan-ref plan-x"), py.stdout);
  });
}

// Both cap renderers preserve the caller's spelling while Git uses the real checkout.
for (const foreign of [true, false]) {
  void test("relative cap paths " + String(foreign), (t) => {
    const fx = fixture(t);
    const argv = fx.args(plan, fx.live);
    if (foreign) argv.push("--repo-name", "other");
    else {
      git(fx.repo, ["commit", "--allow-empty", "-m", "advance"]);
      const head = git(fx.repo, ["rev-parse", "HEAD"]);
      argv[argv.indexOf("--head") + 1] = head;
      const live = { repo: "github.com/org/demo", target, base: fx.base, head, base_ref: "main" };
      makeAdapter(
        argv[argv.indexOf("--adapter") + 1] ?? "",
        `print(${JSON.stringify(JSON.stringify(live))})`,
      );
    }
    argv[argv.indexOf("--repo") + 1] = ".";
    argv[argv.indexOf("--ledger") + 1] = "../work/ledger.jsonl";
    fx.reset();
    const direct = landCheckCmd(argv, { cwd: fx.repo, env: fx.env });
    const files = fx.files();
    fx.reset();
    const py = fx.run("python", argv);
    assert.deepEqual(direct, { status: "handled", ...py });
    assert.deepEqual(comparable(files), comparable(fx.files()));
    assert.ok(
      py.stdout.includes("--repo-dir . ") && py.stdout.includes("--ledger ../work/ledger.jsonl"),
      py.stdout,
    );
  });
}
