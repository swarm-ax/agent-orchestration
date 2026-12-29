// The published Node bundle runs from the engine cache, far from the skill and the checkout (#3379).
// Each case starts a transport for real from such an install.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { install, run, sha256 } from "./installed-bundle.fixture.ts";

const past = { name: "orch_query", arguments: { op: "history" } };
/** The command status of the tool call `id`. */
const toolStatus = (stdout: string, id: number): unknown =>
  (
    lines(stdout).find((reply) => reply.id === id)?.result?.structuredContent as
      | { status?: number }
      | undefined
  )?.status;

type Reply = { id?: unknown; result?: Record<string, unknown>; error?: unknown };
const lines = (text: string): Reply[] =>
  text
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Reply);
const request = (id: number, method: string, params: object = {}) =>
  JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n";

await test("the installed Node bundle starts every transport", { timeout: 180_000 }, async (t) => {
  // Short: the daemon socket lives below it.
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ao-ib-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const previous = process.umask(0o077);
  t.after(() => process.umask(previous));
  const { orch, env } = await install(root);
  const usage = { command: "plan-check", argv: [] };

  await t.test("mcp answers initialize, tools/list and a call", async () => {
    const reply = await run(
      orch,
      ["mcp"],
      env,
      request(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {} }) +
        request(2, "tools/list") +
        request(3, "tools/call", {
          name: "orch_query",
          arguments: { op: "check", extra: ["--help"] },
        }) +
        request(4, "tools/call", past),
    );
    assert.equal(reply.status, 0, reply.stderr);
    const [initialized, listed, called] = lines(reply.stdout).sort(
      (a, b) => Number(a.id) - Number(b.id),
    );
    const version = readFileSync(join(root, "skill", "SKILL.md"), "utf8").split('version: "')[1];
    assert.equal(
      (initialized?.result?.serverInfo as { version?: string } | undefined)?.version,
      version?.split('"')[0],
      reply.stdout,
    );
    assert.ok(((listed?.result?.tools ?? []) as unknown[]).length > 0, reply.stdout);
    // The usage comes from a TypeScript worker that the bundle spawned from itself.
    assert.match(JSON.stringify(called?.result), /usage: orch.py check/u, reply.stdout);
    // `history` defers to Python, over the bridge that the bundle carries.
    assert.equal(toolStatus(reply.stdout, 4), 0, reply.stdout);
  });

  const deferred = { command: "history", argv: ["--ledger", join(root, "empty.jsonl")] };

  await t.test("--rpc answers a query", async () => {
    const reply = await run(orch, ["--rpc"], env, request(1, "query", usage));
    assert.equal(reply.status, 0, reply.stderr);
    assert.match(reply.stdout, /usage: orch.py plan-check/u, reply.stderr);
    const python = await run(orch, ["--rpc"], env, request(2, "query", deferred));
    assert.match(python.stdout, /"status":0/u, python.stdout + python.stderr);
  });

  await t.test("pipe runs its steps", async () => {
    const spec = join(root, "spec.json");
    writeFileSync(
      spec,
      JSON.stringify({
        steps: [
          { id: "history", operation: "history", args: { ledger: join(root, "empty.jsonl") } },
        ],
      }),
    );
    const reply = await run(orch, ["pipe", spec, "--json"], env);
    assert.equal(reply.status, 0, reply.stdout + reply.stderr);
  });

  await t.test("daemon serves --rpc and HTTP", async () => {
    const config = join(env.HOME ?? "", ".config", "agent-orchestration");
    mkdirSync(config, { recursive: true });
    writeFileSync(join(config, "assets.yaml"), "preferences:\n  daemon:\n    mode: on\n");
    const child = spawn("sh", [orch, "daemon", "--foreground", "--http-port", "0"], {
      env,
      cwd: env.HOME,
    });
    let output = "";
    child.stdout.on("data", (text) => (output += String(text)));
    child.stderr.on("data", (text) => (output += String(text)));
    const closed = once(child, "close");
    try {
      const runtime = join(env.XDG_RUNTIME_DIR ?? "", "ao", "orchd.runtime.json");
      for (let tries = 0; !existsSync(runtime); tries += 1) {
        assert.ok(tries < 300 && child.exitCode === null, "the daemon did not start: " + output);
        await delay(100);
      }
      const reply = await run(orch, ["--rpc"], env, request(1, "daemon.health"));
      assert.equal(reply.status, 0, reply.stdout + reply.stderr + output);
      assert.ok(reply.stdout.includes(`"pid":${String(child.pid)}`), reply.stdout + output);
      const query = await run(orch, ["--rpc"], env, request(2, "query", usage));
      assert.match(query.stdout, /usage: orch.py plan-check/u, query.stderr + output);
      const http = JSON.parse(readFileSync(runtime, "utf8")) as {
        http_url: string;
        token: string;
        engine_version: string;
        schema_hash: string;
      };
      // The documented value: SHA-256 of the contract file as committed (engine/README.md).
      const wire = readFileSync(new URL("../contracts/wire-v1.json", import.meta.url));
      assert.equal(http.schema_hash, sha256(wire));
      const answered = await fetch(http.http_url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${http.token}`,
          "content-type": "application/json",
          "x-orch-client-version": http.engine_version,
          accept: "application/json, text/event-stream",
        },
        body: request(3, "query", usage),
      });
      assert.match(await answered.text(), /usage: orch.py plan-check/u);
      const slow = await run(
        orch,
        ["--rpc"],
        env,
        request(5, "query", { command: "land-check", argv: ["--help"] }),
      );
      assert.equal(slow.status, 0, slow.stdout + slow.stderr + output);
      assert.match(slow.stdout, /usage: orch\.py land-check/u, slow.stdout + output);
      const afterSlow = await run(orch, ["--rpc"], env, request(6, "daemon.health"));
      assert.equal(afterSlow.status, 0, afterSlow.stdout + afterSlow.stderr + output);
      const healthResult = (JSON.parse(afterSlow.stdout) as Reply).result as
        | { lane2_workers?: number; fallbacks?: number }
        | undefined;
      assert.ok((healthResult?.lane2_workers ?? 0) >= 1, afterSlow.stdout + output);
      assert.equal(healthResult?.fallbacks, 0, afterSlow.stdout + output);
      const tools = await run(
        orch,
        ["mcp"],
        env,
        request(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {} }) +
          request(4, "tools/call", past),
      );
      assert.equal(toolStatus(tools.stdout, 4), 0, tools.stdout + tools.stderr + output);
      assert.equal(child.exitCode, null, output);
    } finally {
      child.kill("SIGTERM");
      await closed;
    }
  });

  await t.test("a missing runtime is named, not handed to orch.py", async () => {
    const old = join(root, "node");
    writeFileSync(old, "#!/bin/sh\necho v22.14.0\n", { mode: 0o700 });
    const empty = { ...env, XDG_CACHE_HOME: join(root, "no-cache"), AO_OFFLINE: "1" };
    for (const [missing, expected] of [
      [{ ...env, AO_NODE: old }, /requires Node 26\+ \(found: v22\.14\.0\)\n.*AO_NODE/u],
      [empty, /Node bundle \(not found\)\n.*AO_NODE.*orch" install/u],
    ] as const) {
      const reply = await run(orch, ["mcp"], missing);
      assert.equal(reply.status, 1, reply.stdout);
      assert.match(reply.stderr, expected);
    }
  });

  await t.test("a daemon on the Python backend serves over the bridge", async () => {
    const python = { ...env, AO_DAEMON_BACKEND: "python" };
    const child = spawn("sh", [orch, "daemon", "--foreground"], { env: python, cwd: env.HOME });
    let output = "";
    child.stdout.on("data", (text) => (output += String(text)));
    child.stderr.on("data", (text) => (output += String(text)));
    const closed = once(child, "close");
    try {
      for (let tries = 0; !output.includes("listening "); tries += 1) {
        assert.ok(tries < 300 && child.exitCode === null, "the daemon did not start: " + output);
        await delay(100);
      }
      const reply = await run(orch, ["--rpc"], python, request(1, "query", deferred));
      assert.match(reply.stdout, /"status":0/u, reply.stdout + reply.stderr + output);
      assert.equal(child.exitCode, null, output);
    } finally {
      child.kill("SIGTERM");
      await closed;
    }
  });

  await t.test(
    "bundled daemon serves slow-io via selfEntry() TS worker without Python",
    async () => {
      const cacheDir = join(env.XDG_CACHE_HOME ?? "", "agent-orchestration");
      const bundleEntry = readdirSync(cacheDir, { recursive: true, withFileTypes: true }).find(
        (entry) => entry.isFile() && entry.name.endsWith(".mjs"),
      );
      assert.ok(bundleEntry !== undefined, `no .mjs bundle under ${cacheDir}`);
      const bundlePath = join(bundleEntry.parentPath, bundleEntry.name);
      const trapDir = join(root, "no-python-bin");
      const trapMark = join(root, "python-spawned");
      mkdirSync(trapDir, { recursive: true });
      for (const name of ["python", "python3"]) {
        const bin = join(trapDir, name);
        writeFileSync(bin, `#!/bin/sh\ntouch ${JSON.stringify(trapMark)}\nexit 97\n`, {
          mode: 0o700,
        });
      }
      const isolatedEnv = { ...env, PATH: `${trapDir}:${env.PATH ?? ""}` };
      const child = spawn("sh", [orch, "daemon", "--foreground"], {
        env: isolatedEnv,
        cwd: env.HOME,
      });
      let output = "";
      child.stdout.on("data", (text) => (output += String(text)));
      child.stderr.on("data", (text) => (output += String(text)));
      const closed = once(child, "close", { signal: AbortSignal.timeout(15_000) });
      try {
        for (let tries = 0; !output.includes("listening "); tries += 1) {
          assert.ok(tries < 300 && child.exitCode === null, "the daemon did not start: " + output);
          await delay(100);
        }
        const before = await run(orch, ["--rpc"], isolatedEnv, request(1, "daemon.health"));
        const beforeRes = (JSON.parse(before.stdout) as Reply).result as
          | { pid?: number; lane2_workers?: number; fallbacks?: number; ts_backend?: boolean }
          | undefined;
        assert.equal(beforeRes?.pid, child.pid, before.stdout + output);
        assert.equal(beforeRes?.ts_backend, true, before.stdout + output);
        assert.equal(beforeRes.lane2_workers, 0, before.stdout + output);
        const beforeFallbacks = beforeRes.fallbacks ?? 0;

        const slow = await run(
          orch,
          ["--rpc"],
          isolatedEnv,
          request(2, "query", { command: "land-check", argv: ["--help"] }),
        );
        assert.equal(slow.status, 0, slow.stdout + slow.stderr + output);
        assert.match(slow.stdout, /usage: orch\.py land-check/u, slow.stdout + output);
        assert.equal(existsSync(trapMark), false, "slow-io spawned Python instead of TS worker");

        const after = await run(orch, ["--rpc"], isolatedEnv, request(3, "daemon.health"));
        const afterRes = (JSON.parse(after.stdout) as Reply).result as
          | { lane2_workers?: number; fallbacks?: number }
          | undefined;
        assert.ok((afterRes?.lane2_workers ?? 0) >= 1, after.stdout + output);
        assert.equal(afterRes?.fallbacks, beforeFallbacks, after.stdout + output);
        if (process.platform === "linux" && child.pid !== undefined) {
          const workerCmds = readdirSync("/proc")
            .filter((entry) => /^\d+$/u.test(entry))
            .map((pid) => {
              try {
                const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
                const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
                if (ppid !== child.pid) return "";
                return readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " ");
              } catch {
                return "";
              }
            })
            .filter((cmd) => cmd.includes("--rpc-worker"));
          assert.ok(
            workerCmds.some((cmd) => cmd.includes(bundlePath) && cmd.includes("--rpc-worker")),
            `expected TS bundle --rpc-worker child for ${bundlePath}, got: ${JSON.stringify(workerCmds)}`,
          );
        }
      } finally {
        if (child.exitCode === null) {
          child.kill("SIGTERM");
          await closed;
        }
      }
    },
  );

  await t.test(
    "bundled daemon stops on in-place edit and equal-length same-mtime atomic replace, ignores chmod",
    async () => {
      const cacheDir = join(env.XDG_CACHE_HOME ?? "", "agent-orchestration");
      const bundleEntry = readdirSync(cacheDir, { recursive: true, withFileTypes: true }).find(
        (entry) => entry.isFile() && entry.name.endsWith(".mjs"),
      );
      assert.ok(bundleEntry !== undefined, `no .mjs bundle under ${cacheDir}`);
      const bundlePath = join(bundleEntry.parentPath, bundleEntry.name);
      const skillMd = join(root, "skill", "SKILL.md");
      const originalSkill = readFileSync(skillMd);
      const originalBundle = readFileSync(bundlePath);
      const socket = join(env.XDG_RUNTIME_DIR ?? "", "ao", "d.sock");

      async function boot(direct = false) {
        const child = direct
          ? spawn(process.execPath, [bundlePath, "daemon", "--foreground"], {
              env: { ...env, AO_SKILL_DIR: join(root, "skill") },
              cwd: env.HOME,
            })
          : spawn("sh", [orch, "daemon", "--foreground"], { env, cwd: env.HOME });
        let output = "";
        let errors = "";
        child.stdout.on("data", (text) => (output += String(text)));
        child.stderr.on("data", (text) => (errors += String(text)));
        const closed = once(child, "close", { signal: AbortSignal.timeout(15_000) });
        for (let tries = 0; !output.includes("listening "); tries += 1) {
          assert.ok(
            tries < 300 && child.exitCode === null,
            "the daemon did not start: " + output + errors,
          );
          await delay(100);
        }
        return { child, closed, errors: () => errors };
      }

      // Case 1 + Case 7 (idle chmod): chmod keeps daemon alive, in-place SKILL.md edit stops it.
      const run1 = await boot();
      try {
        chmodSync(skillMd, 0o640);
        await delay(300);
        assert.equal(run1.child.exitCode, null, "chmod should not stop daemon: " + run1.errors());
        appendFileSync(skillMd, "\n# edit\n");
        await run1.closed;
        assert.equal(run1.child.exitCode, 0, run1.errors());
        assert.ok(run1.errors().includes("Source changed at "), run1.errors());
        assert.equal(existsSync(socket), false);
      } finally {
        if (run1.child.exitCode === null) {
          run1.child.kill("SIGTERM");
          await run1.closed;
        }
        writeFileSync(skillMd, originalSkill);
      }

      // Case 1 (.mjs in-place edit) + chmod on .mjs keeps daemon alive.
      const run2 = await boot();
      try {
        chmodSync(bundlePath, lstatSync(bundlePath).mode);
        await delay(300);
        assert.equal(
          run2.child.exitCode,
          null,
          "chmod on .mjs should not stop daemon: " + run2.errors(),
        );
        appendFileSync(bundlePath, "\n// edit\n");
        await run2.closed;
        assert.equal(run2.child.exitCode, 0, run2.errors());
        assert.ok(run2.errors().includes("Source changed at "), run2.errors());
        assert.equal(existsSync(socket), false);
      } finally {
        if (run2.child.exitCode === null) {
          run2.child.kill("SIGTERM");
          await run2.closed;
        }
        writeFileSync(bundlePath, originalBundle);
      }

      // Case 2 (R5-3): atomic replace of symlinked SKILL.md target with EQUAL length and bit-identical mtimeNs.
      const targetMd = join(root, "skill", "SKILL.target.md");
      const fixedTime = new Date(1_700_000_000_000);
      writeFileSync(targetMd, originalSkill);
      utimesSync(targetMd, fixedTime, fixedTime);
      rmSync(skillMd, { force: true });
      symlinkSync("SKILL.target.md", skillMd);
      const run3 = await boot(true);
      try {
        const swapped = Buffer.from(originalSkill);
        swapped[swapped.length - 1] = swapped[swapped.length - 1] === 0x0a ? 0x20 : 0x0a;
        assert.equal(swapped.length, originalSkill.length);
        const tmp = targetMd + ".next";
        writeFileSync(tmp, swapped);
        utimesSync(tmp, fixedTime, fixedTime);
        renameSync(tmp, targetMd);
        await run3.closed;
        assert.equal(run3.child.exitCode, 0, run3.errors());
        assert.ok(run3.errors().includes("Source changed at "), run3.errors());
        assert.equal(existsSync(socket), false);
      } finally {
        if (run3.child.exitCode === null) {
          run3.child.kill("SIGTERM");
          await run3.closed;
        }
        rmSync(skillMd, { force: true });
        rmSync(targetMd, { force: true });
        writeFileSync(skillMd, originalSkill);
      }
    },
  );
});
