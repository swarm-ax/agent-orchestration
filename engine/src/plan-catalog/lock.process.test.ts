import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";

const orch = fileURLToPath(
  new URL("../../../skills/agent-orchestration/scripts/orch.py", import.meta.url),
);
const cli = fileURLToPath(new URL("../cli.ts", import.meta.url));
const entry = new URL("./entry.ts", import.meta.url).href;
const lock = new URL("./lock.ts", import.meta.url).href;
const ids = ["p1", "p2", "p3", "p4", "t1", "t2", "t3"];
const plan = [
  "# Plan",
  "",
  "Repo: demo/app",
  "",
  "## Current state",
  "",
  "Prose to keep.",
  "",
  "| ID | Item | State | PR / issue | Needs owner |",
  "| --- | --- | --- | --- | --- |",
  "| seed | Seed | pending |  | no |",
  "| s | Synced | queued | #1 | no |",
  ...ids.map((id) => `| ${id} | Item ${id} | pending |  | no |`),
  "",
].join("\n");
const gh = String.raw`#!/usr/bin/env python3
import json, re, sys
query = dict(sys.argv[i + 1].split("=", 1) for i, a in enumerate(sys.argv) if a == "-f").get("query", "")
if "search(type: ISSUE_ADVANCED" in query:
    page = {"issueCount": 0, "nodes": [], "pageInfo": {"hasNextPage": False}}
    print(json.dumps({"data": {"repository": {"openIssues": {"totalCount": 0}}, "search": page}}))
    sys.exit(0)
numbers = re.findall(r"issueOrPullRequest\(number:([0-9]+)\)", query)
print(json.dumps({"data": {"repository": {f"r{n}": {"issueState": "CLOSED"} for n in numbers}}}))
`;

type Result = { status: number | null; stdout: string; stderr: string };

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "orch-plan-lock-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ["plans", "bin", "home"]) mkdirSync(join(root, dir));
  const assets = join(root, "assets.yaml");
  writeFileSync(
    assets,
    "preferences:\n  plans:\n    state: structured\n  board:\n    forge_cache_ttl_seconds: 60\n",
  );
  writeFileSync(join(root, "bin", "gh"), gh);
  chmodSync(join(root, "bin", "gh"), 0o755);
  const file = join(root, "plans", "p.md");
  writeFileSync(file, plan);
  const env = {
    PATH: `${join(root, "bin")}:${process.env.PATH ?? ""}`,
    HOME: join(root, "home"),
    XDG_CONFIG_HOME: join(root, "home", ".config"),
    AGENT_ORCHESTRATION_ASSETS: assets,
    TMPDIR: tmpdir(),
  };
  const python = (args: string[], input?: string) =>
    run("python3", ["-I", orch, ...args, "--assets", assets], env, input);
  return { file, env, python };
}

function run(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  input?: string,
): Promise<Result> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, stdio: "pipe" });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
    child.stdin.end(input ?? "");
  });
}

async function typescript(t: TestContext, code: string, args: string[], env: NodeJS.ProcessEnv) {
  const child = spawn(process.execPath, ["--input-type=module", "--eval", code, ...args], {
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => child.kill("SIGKILL"));
  await new Promise<void>((resolve, reject) => {
    child.stdout.once("data", () => resolve());
    child.once("close", () => reject(new Error("the TypeScript writer exited early")));
  });
  return child;
}

function lockedByAnother(file: string): boolean {
  const probe =
    "import fcntl, sys\nf = open(sys.argv[1], 'a+b')\ntry:\n    fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)\nexcept BlockingIOError:\n    sys.exit(3)";
  return spawnSync("python3", ["-I", "-c", probe, `${file}.items.lock`]).status === 3;
}

function sync(file: string, env: NodeJS.ProcessEnv): Result {
  const result = spawnSync(process.execPath, [cli, "plan", "sync", "--file", file], {
    env,
    encoding: "utf8",
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

void test("a writer killed while it holds the plan lock leaves the plan and catalog usable", async (t) => {
  const { file, env, python } = fixture(t);
  assert.equal((await python(["item", file, "Recorded", "--new"])).status, 0);
  const before = readFileSync(file);
  const code = `
    import { readFileSync } from "node:fs";
    import { createHash } from "node:crypto";
    import { basename, dirname } from "node:path";
    import { PlanCatalog } from ${JSON.stringify(entry)};
    const [file] = process.argv.slice(1);
    let reads = 0;
    const catalog = new PlanCatalog(dirname(file), file.slice(0, -3) + ".catalog.sqlite", {
      readBytes(path) {
        if (++reads === 2) { console.log("entered"); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0); }
        return readFileSync(path);
      },
    });
    const text = readFileSync(file, "utf8");
    catalog.commit(basename(file), createHash("sha256").update(text).digest("hex"), text.replace("| Seed |", "| In flight |"));`;
  const writer = await typescript(t, code, [file], env);
  assert.ok(lockedByAnother(file), "the TypeScript writer holds the lock Python writers take");
  writer.kill("SIGKILL");
  await new Promise((resolve) => writer.once("close", resolve));
  assert.equal(writer.signalCode, "SIGKILL");
  assert.ok(!lockedByAnother(file), "the kernel released the lock with the killed writer");
  assert.deepEqual(readFileSync(file), before);
  const recovered = await python(["item", file, "Recovered", "--new"]);
  assert.equal(recovered.status, 0, recovered.stdout + recovered.stderr);
  assert.equal(sync(file, env).status, 0);
  const text = readFileSync(file, "utf8");
  for (const item of ["| Seed |", "Recorded", "Recovered", "Prose to keep."])
    assert.ok(text.includes(item), item);
  assert.ok(!text.includes("In flight"), "the killed commit left no state behind");
});

void test("concurrent Python and TypeScript writers lose no updates", async (t) => {
  const { file, env, python } = fixture(t);
  const dispatch = [file, "seed", "--dispatch", "implement"];
  assert.equal((await python(["item", ...dispatch])).status, 0);
  const bind = ["--thread", "worker", "--thread-harness", "fixture", "--worker-run", "run-1"];
  assert.equal((await python(["item", ...dispatch, ...bind])).status, 0);
  const update = `
    import { basename, dirname } from "node:path";
    import { emptyItem, nextClock, PlanCatalog } from ${JSON.stringify(entry)};
    const [file, id] = process.argv.slice(1);
    const catalog = new PlanCatalog(dirname(file), file.slice(0, -3) + ".catalog.sqlite");
    const fields = { note: { value: "ts " + id, clock: nextClock("ts-" + id, Date.now()) } };
    const status = catalog.update(basename(file), { [id]: { ...emptyItem(), fields } });
    catalog.close();
    process.exitCode = status.status === "synced" ? 0 : 1;`;
  const event = { item: "seed", worker: "worker", harness: "fixture", run_id: "run-1" };
  const writers = [
    ...ids
      .filter((id) => id.startsWith("p"))
      .map((id) => python(["item", file, id, "--note", `py ${id}`])),
    ...ids
      .filter((id) => id.startsWith("t"))
      .map((id) => run(process.execPath, ["--input-type=module", "--eval", update, file, id], env)),
    python(
      ["item", "lifecycle", file, "--event-file", "-"],
      JSON.stringify({ ...event, kind: "terminal", state: "done" }),
    ),
    python(["item", "sync", file, "--apply"]),
  ];
  for (const result of await Promise.all(writers))
    assert.equal(result.status, 0, result.stdout + result.stderr);
  const text = readFileSync(file, "utf8");
  for (const id of ids) assert.ok(text.includes(`${id.startsWith("p") ? "py" : "ts"} ${id}`), id);
  assert.ok(text.includes("| seed | Seed | done |"), text);
  assert.ok(text.includes("| s | Synced | done |"), text);
  assert.equal(sync(file, env).status, 0, "the catalog matches the Markdown");
});

void test("a TypeScript lock holder blocks Python writers until it exits", async (t) => {
  const { file, env, python } = fixture(t);
  const code = `
    import { withPlanLock } from ${JSON.stringify(lock)};
    withPlanLock(process.argv[1], () => { console.log("locked"); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0); });`;
  const holder = await typescript(t, code, [file], env);
  const pending = python(["item", file, "Waiting", "--new"]);
  let finished = false;
  void pending.then(() => (finished = true));
  assert.ok(lockedByAnother(file));
  assert.equal(finished, false);
  holder.kill("SIGKILL");
  const result = await pending;
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.ok(readFileSync(file, "utf8").includes("Waiting"));
});
