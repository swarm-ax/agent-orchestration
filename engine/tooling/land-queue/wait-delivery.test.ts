import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";

import { addWatch, endWatch } from "../../src/queue-watch/store.ts";
import { runCli } from "./cli.ts";
import { HEAD, OLD, pull, setup } from "./wait-fixture.ts";
import { watchHome } from "./watch-fixture.ts";

function target(home: string): void {
  const t3 = join(home, ".t3");
  const version = join(t3, "runtime", "versions", "1");
  mkdirSync(version, { recursive: true });
  mkdirSync(join(t3, "userdata"));
  writeFileSync(join(version, "t3"), "#!/bin/sh\nexit 99\n", { mode: 0o700 });
  writeFileSync(join(t3, "runtime", "service-state.json"), '{"activeVersion":"1"}');
  const db = new DatabaseSync(join(t3, "userdata", "statev2.sqlite"));
  try {
    db.exec(`
      CREATE TABLE orchestration_v2_projection_metadata(projection_name TEXT, schema_version INTEGER);
      INSERT INTO orchestration_v2_projection_metadata VALUES ('thread-projections',2);
      CREATE TABLE orchestration_v2_projection_threads(thread_id TEXT, archived_at TEXT, deleted_at TEXT);
      INSERT INTO orchestration_v2_projection_threads VALUES ('thread-a',NULL,NULL);
      CREATE TABLE orchestration_v2_projection_runtime_requests(thread_id TEXT, kind TEXT, status TEXT);
    `);
  } finally {
    db.close();
  }
}

function fixture(t: TestContext, condition = "ready") {
  const { env, dir } = watchHome(t, "running");
  if (condition !== "disabled") writeFileSync(join(dir, "enabled"), "");
  writeFileSync(join(dir, "watches", "health"), condition === "unhealthy" ? "failed" : "t3");
  const assets = join(env.HOME, "assets.yaml");
  if (condition !== "no delivery")
    writeFileSync(assets, "preferences:\n  queue_watch:\n    delivery: t3\n");
  if (condition !== "missing target") target(env.HOME);
  if (condition === "no thread") env.T3CODE_THREAD_ID = "";
  if (condition !== "unregistered") {
    const watch = addWatch(
      dir,
      {
        repo: "o/r",
        pr: 5,
        head: condition === "different head" ? OLD : HEAD,
        thread: condition === "different thread" ? "thread-b" : "thread-a",
        labels: condition === "no queue labels" ? [] : ["land", "land-urgent"],
        inspect: "",
      },
      Date.now(),
    );
    if (condition === "pending only")
      endWatch(dir, watch, { outcome: "closed", url: "" }, Date.now());
  }

  let polls = 0;
  let sleeps = 0;
  const lines: string[] = [];
  const { github } = setup((path) => {
    const number = Number(path.split("/").at(-1));
    if (!path.startsWith("/pulls/")) return assert.fail("unexpected GitHub request");
    polls++;
    return pull(number, sleeps === 0 && condition !== "already closed" ? {} : { state: "closed" });
  });
  const wait = async (...args: string[]) => {
    const code = await runCli(["wait", ...args], {
      repo: "o/r",
      github,
      env: { ...env, AGENT_ORCHESTRATION_ASSETS: assets },
      out: (line) => lines.push(line),
      sleep: () => {
        sleeps++;
        return Promise.resolve();
      },
    });
    return { code, lines, polls, sleeps };
  };
  return { dir, wait };
}

void test("wait delegates to healthy delivery after one confirmed poll without writing a receipt", async (t) => {
  const f = fixture(t);
  assert.deepEqual(await f.wait("5", "--head", HEAD), {
    code: 0,
    lines: ["watching: #5 queue-watch will notify this thread"],
    polls: 1,
    sleeps: 0,
  });
  assert.equal(existsSync(join(f.dir, "wait-exited")), false);
  assert.deepEqual((await fixture(t).wait("5", "--json")).lines, [
    '{"outcome":"watching","prs":[5]}',
  ]);
});

void test("wait preserves terminal results when explicitly blocking or delivery is uncertain", async (t) => {
  for (const condition of [
    "ready",
    "disabled",
    "unhealthy",
    "unregistered",
    "different head",
    "different thread",
    "no delivery",
    "no thread",
    "missing target",
    "pending only",
    "no queue labels",
    "already closed",
  ]) {
    const flags = condition === "ready" ? ["--block"] : [];
    const result = await fixture(t, condition).wait("5", "--json", ...flags);
    assert.equal(result.code, 5, condition);
    assert.deepEqual(
      result.lines,
      [JSON.stringify({ outcome: "closed", pr: 5, head: HEAD })],
      condition,
    );
    assert.equal(result.sleeps, condition === "already closed" ? 0 : 1, condition);
  }
  assert.equal((await fixture(t).wait("5", "--head", OLD)).code, 3);
  assert.equal((await fixture(t).wait("5", "6")).sleeps, 1);
});
