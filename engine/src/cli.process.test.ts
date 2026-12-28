import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { closeSync, openSync, readFileSync } from "node:fs";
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
