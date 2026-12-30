// CRA P2-A.3 wired: `review-round` through `nodeRecordPorts` over real git, the real ledger and a
// real v4 store. The next PR's first round closes the merged PR's lineage and says nothing about it.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import * as ss from "../../state-store/entry.ts";
import { gitEnv, repository, temp } from "../landing/forge/merged-lineage-harness.process.test.ts";
import { parseReviewRound } from "../shared/namespace.ts";
import { nodeRoundPorts, runReviewRound } from "./entry.ts";
import { gitIn, v4 } from "./round-e2e-harness.process.test.ts";

function closed(stateDb: string): string[] {
  const store = ss.openStateStore(stateDb, { nowMs: 1 });
  try {
    const sql = "SELECT pr_ref, closed_head_sha FROM pr_lineage ORDER BY pr_ref";
    return store.db
      .prepare(sql)
      .all()
      .map((row) => Object.values(row).map(String).join(" "));
  } finally {
    store.close();
  }
}

void test("a merged PR's lineage closes on round 1 of the next PR, with no output", (t) => {
  const checkout = repository("wired");
  const git = (...args: string[]) => gitIn(checkout.cwd, ...args);
  git("symbolic-ref", "HEAD", "refs/heads/main");
  checkout.write("AGENTS.md", "## Orchestration\n- Repo-name: r\n");
  checkout.write("src/a.ts", "export const a = 1;\n");
  const base = checkout.commit("base");
  // A local origin gives the round its target tip.
  const origin = join(temp, "wired-origin.git");
  git("clone", "-q", "--bare", checkout.cwd, origin);
  git("remote", "set-url", "origin", origin);
  git("fetch", "-q", "origin");
  git("remote", "set-head", "origin", "main");
  const publish = () => {
    git("push", "-q", "origin", "main");
    git("fetch", "-q", "origin");
  };
  const branch = (label: string, value: number) => {
    git("checkout", "-q", "-b", label, "main");
    checkout.write("src/a.ts", `export const a = ${value};\n`);
    const head = checkout.commit(label);
    git("checkout", "-q", "main");
    return head;
  };

  const home = join(temp, "wired-home");
  const config = join(home, ".config/agent-orchestration");
  mkdirSync(config, { recursive: true });
  const assets = join(config, "assets.yaml");
  const ledger = join(config, "ledger.jsonl");
  writeFileSync(assets, "preferences: {}\n");
  writeFileSync(ledger, "");
  const stateDb = v4("wired.sqlite");
  const env = {
    ...gitEnv,
    HOME: home,
    XDG_STATE_HOME: join(home, "state"),
    AGENT_ORCHESTRATION_ASSETS: assets,
    AO_DAEMON_STATE_STORE: stateDb,
    AO_HOST_ID: "host-wired",
    AO_LEDGER_INDEX: "0",
  };
  const warned: string[] = [];
  const round = (ref: string, from: string, head: string) => {
    const flags = { ref, "run-id": "r1", result: "clean", base: from, head, evidence: "e2e" };
    const argv = Object.entries({ ...flags, "repo-dir": checkout.cwd, ledger }).flatMap(
      ([key, value]) => [`--${key}`, value],
    );
    const parsed = parseReviewRound(["review-round", ...argv], { cwd: checkout.cwd, home });
    assert.ok(parsed.status === "ok", JSON.stringify(parsed));
    const printed: string[] = [];
    const ports = nodeRoundPorts(parsed.namespace, {
      env,
      cwd: checkout.cwd,
      print: (line) => printed.push(line),
      warn: (line) => warned.push(line),
    });
    assert.equal(runReviewRound(parsed.namespace, ports), 0, printed.join("\n"));
    return printed;
  };

  const first = branch("pr1", 2);
  round("1", base, first);
  git("merge", "-q", "--no-ff", "-m", "merge", "pr1");
  publish();
  assert.deepEqual(closed(stateDb), []);
  const next = branch("pr2", 3);
  const written: string[] = [];
  const keep = (text: unknown) => (written.push(String(text)), true);
  const mocks = [process.stdout, process.stderr].map((stream) =>
    t.mock.method(stream, "write", keep),
  );
  const target = git("rev-parse", "main");
  let printed: string[];
  try {
    printed = round("2", target, next);
  } finally {
    for (const mock of mocks) mock.mock.restore();
  }
  assert.equal(written.join(""), "");
  assert.deepEqual(printed, [
    "round: 1/3 for 2",
    `evidence: ${target}..${next} (full)`,
    "action: review complete",
  ]);
  assert.deepEqual(warned, []);
  assert.deepEqual(closed(stateDb), [`1 ${first}`]);
});
