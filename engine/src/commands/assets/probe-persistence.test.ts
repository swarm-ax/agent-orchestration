import assert from "node:assert/strict";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { runProbeCommand } from "./probe.ts";

const NOW = "2026-12-25T12:00:00Z";
const pools = `version: 1
providers:
  - id: claude
  - id: antigravity
  - id: spare
    status: exhausted
    exhausted_until: ${NOW}
preferences:
  approved_fast: [{target: spare, until: ${NOW}}]
followups:
  - {kind: review, ref: spare, needs: any}
`;

function fixture(t: TestContext, text = pools) {
  const home = fs.mkdtempSync(join(tmpdir(), "probe-stage-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const path = join(home, "assets.yaml");
  fs.writeFileSync(path, text);
  const argv = ["--assets", path, "--now", NOW];
  const env = { HOME: home, PATH: "", AO_HOST_ID: "test" };
  return { path, argv, env, read: () => fs.readFileSync(path, "utf8") };
}

for (const changeGroup of [false, true]) {
  void test("recheck only changed groups from prior reads, changed=" + changeGroup, (t) => {
    const f = fixture(t);
    let sampled = "";
    const result = runProbeCommand([...f.argv, "--available=claude:m,antigravity:m,spare:m"], {
      env: f.env,
      samplers: {
        claude() {
          return {
            ok: true,
            result: {
              groups: [
                {
                  name: "20",
                  models: ["m"],
                  used_percent: 10,
                  window: "5h",
                  resets_at: "2026-12-25T13:00:00Z",
                },
              ],
            },
          };
        },
        antigravity() {
          const snapshot = f.read();
          sampled = snapshot;
          fs.writeFileSync(
            f.path,
            (changeGroup ? snapshot.replace("name: 20", "name: 21") : snapshot) +
              "# concurrent edit\n",
          );
          return { ok: true, result: { used_percent: 20, window: "5h" } };
        },
      },
    });
    assert.ok(sampled.includes("name: 20"), sampled || "second sampler was not called");
    assert.equal(result.status, "handled");
    assert.equal(result.exitCode, changeGroup ? 1 : 0, result.stdout);
    assert.ok(f.read().includes("# concurrent edit"));
    assert.equal(f.read().includes("used_percent: 20"), !changeGroup);
    assert.ok(f.read().includes(changeGroup ? "name: 21" : "name: 20"));
  });
}

for (const report of [false, true]) {
  void test(
    "interrupted probe preserves expiry and verified exhaustion, capabilities=" + report,
    (t) => {
      const f = fixture(t);
      const calls: string[] = [];
      const result = runProbeCommand(
        [
          ...f.argv,
          "--available=claude:m,antigravity:m,spare:m",
          ...(report ? ["--capabilities"] : []),
        ],
        {
          env: f.env,
          samplers: {
            claude() {
              calls.push(f.read());
              return {
                ok: true,
                result: { used_percent: 100, window: "5h", resets_at: "2026-12-25T13:00:00Z" },
              };
            },
            antigravity() {
              calls.push(f.read());
              throw new Error("cut");
            },
          },
        },
      );
      assert.equal(result.status, "handled");
      assert.equal(result.exitCode, 1);
      assert.ok(result.stdout.includes("inspect"));
      assert.equal(calls.length, 2);
      assert.ok((calls[0] ?? "").includes("approved_fast: []"));
      assert.ok((calls[0] ?? "").includes("id: spare\n    status: ok"));
      assert.ok((calls[1] ?? "").includes("status: exhausted"));
      assert.ok((calls[1] ?? "").includes("used_percent: 100"));
      assert.equal(f.read(), calls[1]);
      assert.ok(!f.read().includes("seen_at:"));
      assert.equal(fs.existsSync(join(f.env.HOME, "ledger.jsonl")), false);
    },
  );
}

for (const [deadline, expired] of [
  ["2026-12-25T11:59:59.999999Z", true],
  [NOW, true],
  ["2026-12-25T12:00:00.000001Z", false],
] as const) {
  void test("expiry is visible at the first request for " + deadline, (t) => {
    const f = fixture(t, pools.replaceAll(NOW, deadline));
    let snapshot = "";
    const result = runProbeCommand([...f.argv, "--provider=claude"], {
      env: f.env,
      samplers: {
        claude() {
          snapshot = f.read();
          throw new Error("first request interrupted");
        },
      },
    });
    assert.equal(result.status, "handled");
    assert.equal(result.exitCode, 1);
    assert.equal(snapshot.includes("approved_fast: []"), expired);
    assert.equal(snapshot.includes("status: ok"), expired);
    assert.equal(snapshot, f.read());
    assert.ok(!snapshot.includes("seen_at:"));
  });
}

void test("a new lock on an unsampled visible provider survives publication", (t) => {
  const f = fixture(t);
  const replacement = "status: exhausted\n    exhausted_until: 2026-12-26T00:00:00Z";
  const got = runProbeCommand([...f.argv, "--provider=claude"], {
    env: f.env,
    samplers: {
      claude() {
        fs.writeFileSync(f.path, f.read().replace("status: ok", replacement));
        return { ok: true, result: { used_percent: 22, window: "5h" } };
      },
    },
  });
  assert.equal(got.status, "handled");
  assert.equal(got.exitCode, 0, got.stdout);
  assert.ok(f.read().includes(replacement));
  assert.ok(f.read().includes("used_percent: 22"));
});

void test("a bad second account prevents expiry, locking and sampling", (t) => {
  const input = pools.replace(
    "id: antigravity",
    "id: alias\n    probe: {kind: claude, config_dir: [bad]}",
  );
  const f = fixture(t, input);
  let calls = 0;
  const result = runProbeCommand(f.argv, {
    env: f.env,
    samplers: {
      claude() {
        calls++;
        throw new Error("unexpected");
      },
    },
  });
  assert.equal(result.status, "defer");
  assert.equal(calls, 0);
  assert.equal(f.read(), input);
  assert.deepEqual(fs.readdirSync(f.env.HOME), ["assets.yaml"]);
});
