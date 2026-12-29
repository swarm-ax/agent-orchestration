import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { testCliEntry, UNBUNDLED_CLI_ENTRY } from "../tooling/test-cli-entry.ts";

const cli = pathToFileURL(testCliEntry());

function probePipe(chunks: readonly string[], delayMs: number, initialDelayMs = 0) {
  return new Promise<{ status: number | null; stdout: string; stderr: string }>(
    (resolve, reject) => {
      const child = spawn(process.execPath, [fileURLToPath(cli), "hook", "probe"], {
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      let timer: ReturnType<typeof setTimeout> | undefined;
      child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
      child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
      child.stdin.on("error", () => {});
      child.on("error", reject);
      child.on("close", (status) => {
        if (timer !== undefined) clearTimeout(timer);
        resolve({ status, stdout, stderr });
      });
      let index = 0;
      const sendNext = () => {
        if (child.exitCode !== null || child.stdin.destroyed) return;
        if (index >= chunks.length) {
          child.stdin.end();
          return;
        }
        child.stdin.write(chunks[index++]);
        if (index < chunks.length) timer = setTimeout(sendNext, delayMs);
        else child.stdin.end();
      };
      if (initialDelayMs > 0) timer = setTimeout(sendNext, initialDelayMs);
      else sendNext();
    },
  );
}

await test("Node fallback probes JSON objects within the input limit", () => {
  for (const [input, status] of [
    ['{"event":"probe"}', 0],
    ["[]", 1],
    ["null", 1],
    ['"x"', 1],
    ["1", 1],
    ["{", 1],
    ["{}", 0],
    ["{}".padEnd(16_384), 0],
    ["{}".padEnd(16_385), 1],
    [`{"event":"${"🚀".repeat(16_372)}"}`, 0],
  ] as const) {
    const result = spawnSync(process.execPath, [fileURLToPath(cli), "hook", "probe"], {
      input,
      encoding: "utf8",
    });
    assert.deepEqual([result.status, result.stdout, result.stderr], [status, "", ""]);
  }
  // A directory on fd 0 triggers EISDIR (a non-EAGAIN read error) on both Linux and macOS.
  const dirFd = openSync(".", "r");
  try {
    const result = spawnSync(process.execPath, [fileURLToPath(cli), "hook", "probe"], {
      stdio: [dirFd, "pipe", "pipe"],
      encoding: "utf8",
    });
    assert.deepEqual([result.status, result.stdout, result.stderr], [1, "", ""]);
  } finally {
    closeSync(dirFd);
  }
});

await test("Node fallback probes chunked and delayed stdin pipes without EAGAIN", async () => {
  const cases: readonly [string, readonly string[], number, number, number][] = [
    ["two chunks 300ms apart", ['{"a":"', 'xxx"}'], 300, 0, 0],
    ["three chunks 300ms apart", ['{"a":', '"x', '"}'], 300, 0, 0],
    ["delayed 1s arrival", ["{}"], 0, 1000, 0],
    ["oversize in pieces", ['{"a":"' + "x".repeat(10_000), "x".repeat(6_378) + '"}'], 300, 0, 1],
    ["invalid JSON in pieces", ['{"a":', "bad}"], 300, 0, 1],
    ["non-object in pieces", ["[", "1]"], 300, 0, 1],
    ["empty closed after delay", [], 0, 300, 1],
  ];
  for (const [label, chunks, delayMs, initialDelayMs, expected] of cases) {
    const result = await probePipe(chunks, delayMs, initialDelayMs);
    assert.deepEqual([result.status, result.stdout, result.stderr], [expected, "", ""], label);
  }
});

function procCpuTicks(pid: number): number | undefined {
  if (process.platform !== "linux") return undefined;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(") ") + 2).split(" ");
    const utime = Number(fields[11]);
    const stime = Number(fields[12]);
    return Number.isFinite(utime) && Number.isFinite(stime) ? utime + stime : undefined;
  } catch {
    return undefined;
  }
}

await test("Node fallback bounds silent stdin without busy-spinning and resets the deadline on progress", async () => {
  const silent = () =>
    new Promise<{
      status: number | null;
      stdout: string;
      stderr: string;
      elapsedMs: number;
      cpuTicks: number | undefined;
    }>((resolve, reject) => {
      const start = performance.now();
      const child = spawn(process.execPath, [fileURLToPath(cli), "hook", "probe"], {
        stdio: ["pipe", "pipe", "pipe"],
        timeout: 9_000,
        killSignal: "SIGKILL",
      });
      let stdout = "";
      let stderr = "";
      let cpuTicks: number | undefined;
      child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
      child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
      child.stdin.on("error", () => {});
      const sample = setInterval(() => {
        if (child.pid === undefined) return;
        const reading = procCpuTicks(child.pid);
        if (reading !== undefined) cpuTicks = reading;
      }, 500);
      child.on("error", (error) => {
        clearInterval(sample);
        reject(error);
      });
      child.on("close", (status) => {
        clearInterval(sample);
        resolve({ status, stdout, stderr, elapsedMs: performance.now() - start, cpuTicks });
      });
    });

  const [quiet, trickle] = await Promise.all([
    silent(),
    probePipe(["{", '"a":', '"ok"', "}"], 2_500),
  ]);
  assert.deepEqual([quiet.status, quiet.stdout, quiet.stderr], [1, "", ""]);
  assert.ok(
    quiet.elapsedMs >= 4_900 && quiet.elapsedMs <= 8_000,
    `silent stdin exited after ${quiet.elapsedMs.toFixed(0)} ms`,
  );
  if (quiet.cpuTicks !== undefined) {
    // 100 Hz ticks is the standard Linux USER_HZ; < 100 ticks (< 1 s CPU) rejects busy-spinning.
    assert.ok(quiet.cpuTicks < 100, `silent stdin used ${quiet.cpuTicks} CPU ticks before exit`);
  }
  assert.deepEqual([trickle.status, trickle.stdout, trickle.stderr], [0, "", ""]);
});

await test("the CLI exits immediately on Windows with the supported platforms", () => {
  const source = `
    Object.defineProperty(process, "platform", { value: "win32" });
    await import(${JSON.stringify(cli.href)});
  `;
  const result = spawnSync(
    process.execPath,
    ["--input-type=module", "--eval", source, "hook", "probe"],
    {
      encoding: "utf8",
    },
  );
  assert.equal(result.status, 2);
  assert.equal(result.stdout, "");
  assert.equal(
    result.stderr.trim(),
    "Windows is not supported; supported platforms are Linux and macOS",
  );
});

await test("Node entry preserves Python command, batch and signal behavior", () => {
  const checks = fileURLToPath(new URL("../tooling/bridge_checks.py", import.meta.url));
  const result = spawnSync("python3", ["-I", checks, process.execPath, UNBUNDLED_CLI_ENTRY], {
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
});

await test("a pending signal cancels dispatch before Python starts", () => {
  const dispatcher = new URL("./dispatcher.ts", import.meta.url);
  for (const [name, number] of [
    ["SIGINT", 2],
    ["SIGTERM", 15],
    ["SIGHUP", 1],
  ] as const) {
    const source = `
      import childProcess from "node:child_process";
      import { syncBuiltinESMExports } from "node:module";
      childProcess.spawn = () => { throw new Error("unexpected spawn"); };
      syncBuiltinESMExports();
      const { dispatch } = await import(${JSON.stringify(dispatcher.href)});
      dispatch(["severity"]);
      process.kill(process.pid, "${name}");
    `;
    const result = spawnSync(process.execPath, ["--input-type=module", "--eval", source], {
      encoding: "utf8",
    });
    assert.deepEqual([result.status, result.stdout, result.stderr], [128 + number, "", ""]);
  }
});

await test("synchronous spawn failure returns one RPC error", () => {
  const source = `
    import childProcess from "node:child_process";
    import { syncBuiltinESMExports } from "node:module";
    childProcess.spawn = () => { throw new Error("cannot spawn"); };
    syncBuiltinESMExports();
    const { dispatch } = await import(${JSON.stringify(new URL("./dispatcher.ts", import.meta.url).href)});
    dispatch(["--rpc"]);
  `;
  const result = spawnSync(process.execPath, ["--input-type=module", "--eval", source], {
    encoding: "utf8",
  });
  assert.equal(result.status, 1);
  assert.deepEqual(JSON.parse(result.stdout), {
    jsonrpc: "2.0",
    id: null,
    error: { code: -32603, message: "Cannot start Python dispatcher" },
  });
});

function withPythonStub(fn: (env: NodeJS.ProcessEnv, logPath: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "ao-allow-python-"));
  const binDir = join(dir, "bin");
  const homeDir = join(dir, "home");
  const logPath = join(dir, "python-invoked.log");
  try {
    mkdirSync(binDir);
    mkdirSync(homeDir);
    const script = `#!/bin/sh\nprintf '%s %s\\n' "$0" "$*" >> ${JSON.stringify(logPath)}\nexit 99\n`;
    for (const name of ["python3", "python"]) {
      const target = join(binDir, name);
      writeFileSync(target, script, "utf8");
      chmodSync(target, 0o755);
    }
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: homeDir,
      PATH: `${binDir}:${process.env.PATH ?? ""}`,
    };
    delete env.AO_ENGINE;
    delete env.AO_ALLOW_PYTHON;
    delete env.AO_ASSETS_PATH;
    fn(env, logPath);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

await test("AO_ALLOW_PYTHON=0 refuses deferred and unported commands without invoking python", () => {
  withPythonStub((baseEnv, logPath) => {
    const env = { ...baseEnv, AO_ALLOW_PYTHON: "0" };

    const deferred = spawnSync(
      process.execPath,
      [fileURLToPath(cli), "review-round", "--definitely-not-a-flag"],
      { env, encoding: "utf8" },
    );
    assert.equal(deferred.status, 2, deferred.stderr);
    assert.ok(
      deferred.stderr.startsWith("error: invalid arguments for orch review-round\naction: "),
    );
    assert.equal(existsSync(logPath), false, "python stub must not run on defer");

    const unported = spawnSync(process.execPath, [fileURLToPath(cli), "not-a-ported-command"], {
      env,
      encoding: "utf8",
    });
    assert.equal(unported.status, 1, unported.stderr);
    assert.equal(unported.stderr, "error: command not ported\n");
    assert.equal(existsSync(logPath), false, "python stub must not run on unported command");

    const forcedPython = spawnSync(
      process.execPath,
      [fileURLToPath(cli), "classify", "--size", "1"],
      { env: { ...env, AO_ENGINE: "python" }, encoding: "utf8" },
    );
    assert.equal(forcedPython.status, 1, forcedPython.stderr);
    assert.equal(forcedPython.stderr, "error: Python is unavailable in this release\n");
    assert.equal(existsSync(logPath), false, "python stub must not run when AO_ENGINE=python");
  });
});

await test("unset AO_ALLOW_PYTHON and AO_ALLOW_PYTHON=1 preserve Python fallback", () => {
  for (const label of ["unset", "1"] as const) {
    withPythonStub((baseEnv, logPath) => {
      const env = label === "unset" ? baseEnv : { ...baseEnv, AO_ALLOW_PYTHON: "1" };
      const result = spawnSync(process.execPath, [fileURLToPath(cli), "not-a-ported-command"], {
        env,
        encoding: "utf8",
      });
      assert.equal(result.status, 99, `${label}: ${result.stderr}`);
      assert.equal(existsSync(logPath), true, `${label}: python stub should have been invoked`);
    });
  }
});

await test("plan queues, legacy item edits and refusals run without Python", () => {
  withPythonStub((baseEnv, logPath) => {
    const cwd = baseEnv.HOME ?? "";
    const path = join(cwd, "legacy.md");
    const plan = [
      "## Current state",
      "### Owner thread",
      "- owner-1",
      "",
      "| Item | State | Needs owner |",
      "| --- | --- | --- |",
      "| First | pending | no |",
      "| Second | pending | no |",
      "",
    ].join("\n");
    writeFileSync(path, plan);
    const ready = "i-a151ceb1";
    const request = `launch-${"0".repeat(32)}`;
    writeFileSync(
      path + ".dispatch.json",
      JSON.stringify({ [request]: { item: ready, step: "review", state: "pending" } }),
    );
    const run = (...args: string[]) =>
      spawnSync(process.execPath, [fileURLToPath(cli), ...args], {
        cwd,
        env: {
          ...baseEnv,
          AO_ENGINE: "ts",
          AO_ALLOW_PYTHON: "0",
          AGENT_ORCHESTRATION_ASSETS: join(cwd, "assets.yaml"),
        },
        encoding: "utf8",
      });
    const queue = run("item", "ready", "./legacy.md", "--json");
    assert.equal(queue.status, 0, queue.stderr);
    const page = JSON.parse(queue.stdout) as {
      data: { ready: { title: string }[]; pending: unknown[] };
    };
    assert.deepEqual(page.data.pending, [{ request, item: ready, step: "review" }]);
    assert.deepEqual(
      page.data.ready.map((entry: { title: string }) => entry.title),
      ["Second"],
    );
    const edit = run(
      "item",
      "legacy.md",
      "First",
      "--state",
      "done",
      "--now",
      "2026-01-02T00:00:00Z",
    );
    assert.equal(edit.status, 0, edit.stderr);
    assert.ok(edit.stdout.includes("retired 1 pending dispatch"));
    assert.ok(readFileSync(path, "utf8").includes("| First | done |"));
    assert.ok(readFileSync(path + ".dispatch.json", "utf8").includes('"retired": "item closed"'));
    const invalidPlan = join(cwd, "invalid.md");
    writeFileSync(
      invalidPlan,
      plan.replace("### Owner thread", '<!-- orch:paused {"broken": 1} -->\n### Owner thread'),
    );
    const bad = run("item", "ready", "invalid.md");
    assert.equal(bad.status, 1, bad.stderr);
    assert.ok(bad.stdout.startsWith("error: cannot check owner pause scope "));
    assert.ok(bad.stdout.includes("\naction: ${EDITOR:-vi}"));
    assert.equal(existsSync(invalidPlan + ".items.lock.sqlite"), false);
    const missing = run("item", "lifecycle", "legacy.md", "--snapshot", "missing.json");
    assert.equal(missing.status, 1, missing.stderr);
    assert.equal(
      missing.stdout,
      "action: use a readable plan file and grant write access for item updates\n",
    );
    assert.equal(existsSync(logPath), false);
  });
});
