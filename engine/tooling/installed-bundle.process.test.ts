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
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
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
  const root = mkdtempSync(join(tmpdir(), "ao-ib-"));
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
          | { pid?: number; lane2_workers?: number; fallbacks?: number }
          | undefined;
        assert.equal(afterRes?.pid, child.pid, after.stdout + output);
        assert.ok((afterRes?.lane2_workers ?? 0) >= 1, after.stdout + output);
        assert.equal(afterRes?.fallbacks, beforeFallbacks, after.stdout + output);

        if (process.platform === "linux" && child.pid !== undefined) {
          const workers: string[][] = [];
          for (const entry of readdirSync("/proc")) {
            const pid = Number(entry);
            if (!Number.isInteger(pid) || pid <= 0) continue;
            try {
              const status = readFileSync(`/proc/${entry}/status`, "utf8");
              if (!status.includes(`\nPPid:\t${child.pid}\n`)) continue;
              const cmdline = readFileSync(`/proc/${entry}/cmdline`, "utf8")
                .split("\0")
                .filter((part) => part !== "");
              workers.push(cmdline);
            } catch {
              // Process exited while scanning /proc.
            }
          }
          assert.ok(
            workers.some((args) => args[1] === bundlePath && args.includes("--rpc-worker")),
            `expected Node worker running ${bundlePath} --rpc-worker, saw ${JSON.stringify(workers)}`,
          );
        }
      } finally {
        child.kill("SIGTERM");
        await closed;
      }
    },
  );

  await t.test(
    "bundled daemon watches symlinked SKILL.md targets and symlinked skill folders",
    async () => {
      const skillDir = join(root, "skill");
      const skillMd = join(skillDir, "SKILL.md");
      const originalSkill = readFileSync(skillMd);
      const socket = join(env.XDG_RUNTIME_DIR ?? "", "ao", "d.sock");
      const boot = async (scriptPath: string) => {
        const child = spawn("sh", [scriptPath, "daemon", "--foreground"], { env, cwd: env.HOME });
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
      };

      const verifySymlinkSkill = async (
        label: string,
        activeSkillDir: string,
        scriptPath: string,
      ) => {
        const linkPath = join(activeSkillDir, "SKILL.md");
        const targetPath = join(activeSkillDir, "SKILL.real.md");
        const altPath = join(activeSkillDir, "SKILL.alt.md");
        writeFileSync(targetPath, originalSkill);
        writeFileSync(altPath, Buffer.concat([originalSkill, Buffer.from("\n")]));
        rmSync(linkPath, { force: true });
        symlinkSync("SKILL.real.md", linkPath);

        // Edit via target (and metadata-only chmod keeps alive).
        const edited = await boot(scriptPath);
        try {
          chmodSync(targetPath, lstatSync(targetPath).mode);
          await delay(300);
          assert.equal(edited.child.exitCode, null, `${label} chmod: ${edited.errors()}`);
          appendFileSync(targetPath, "\n");
          await edited.closed;
          assert.equal(edited.child.exitCode, 0, `${label} target edit: ${edited.errors()}`);
          assert.ok(
            edited.errors().includes("Source changed at "),
            `${label} target edit stderr: ${edited.errors()}`,
          );
          assert.equal(existsSync(socket), false);
        } finally {
          if (edited.child.exitCode === null) edited.child.kill("SIGTERM");
        }

        // Atomic rename replacement of the target file.
        writeFileSync(targetPath, originalSkill);
        const renamed = await boot(scriptPath);
        try {
          const staged = targetPath + ".next";
          writeFileSync(staged, Buffer.concat([originalSkill, Buffer.from("\n")]));
          renameSync(staged, targetPath);
          await renamed.closed;
          assert.equal(renamed.child.exitCode, 0, `${label} target rename: ${renamed.errors()}`);
          assert.ok(
            renamed.errors().includes("Source changed at "),
            `${label} target rename stderr: ${renamed.errors()}`,
          );
          assert.equal(existsSync(socket), false);
        } finally {
          if (renamed.child.exitCode === null) renamed.child.kill("SIGTERM");
        }

        // Replacing the symlink itself to point at another file.
        writeFileSync(targetPath, originalSkill);
        const retargeted = await boot(scriptPath);
        try {
          const nextLink = linkPath + ".next";
          symlinkSync("SKILL.alt.md", nextLink);
          renameSync(nextLink, linkPath);
          await retargeted.closed;
          assert.equal(
            retargeted.child.exitCode,
            0,
            `${label} symlink retarget: ${retargeted.errors()}`,
          );
          assert.ok(
            retargeted.errors().includes("Source changed at "),
            `${label} symlink retarget stderr: ${retargeted.errors()}`,
          );
          assert.equal(existsSync(socket), false);
        } finally {
          if (retargeted.child.exitCode === null) retargeted.child.kill("SIGTERM");
        }

        rmSync(linkPath, { force: true });
        rmSync(targetPath, { force: true });
        rmSync(altPath, { force: true });
        writeFileSync(linkPath, originalSkill);
      };

      try {
        await verifySymlinkSkill("real-skill-dir", skillDir, orch);
        const realSkillDir = join(root, "real-skill");
        renameSync(skillDir, realSkillDir);
        symlinkSync(realSkillDir, skillDir);
        try {
          await verifySymlinkSkill("symlink-skill-dir", skillDir, orch);
        } finally {
          unlinkSync(skillDir);
          renameSync(realSkillDir, skillDir);
        }
      } finally {
        rmSync(skillMd, { force: true });
        writeFileSync(skillMd, originalSkill);
      }
    },
  );

  await t.test("bundled daemon watches its bundle file and SKILL.md", async () => {
    const cacheDir = join(env.XDG_CACHE_HOME ?? "", "agent-orchestration");
    const bundleEntry = readdirSync(cacheDir, { recursive: true, withFileTypes: true }).find(
      (entry) => entry.isFile() && entry.name.endsWith(".mjs"),
    );
    assert.ok(bundleEntry !== undefined, `no .mjs bundle under ${cacheDir}`);
    const bundlePath = join(bundleEntry.parentPath, bundleEntry.name);
    const skillMd = join(root, "skill", "SKILL.md");
    const originalBundle = readFileSync(bundlePath);
    const originalSkill = readFileSync(skillMd);
    const socket = join(env.XDG_RUNTIME_DIR ?? "", "ao", "d.sock");
    const boot = async (direct = false) => {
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
    };
    // Metadata-only chmod on SKILL.md keeps the bundled daemon alive; editing SKILL.md stops it.
    const first = await boot();
    try {
      chmodSync(skillMd, lstatSync(skillMd).mode);
      await delay(400);
      assert.equal(first.child.exitCode, null, first.errors());
      appendFileSync(skillMd, "\n");
      await first.closed;
      assert.equal(first.child.exitCode, 0, first.errors());
      assert.ok(
        first.errors().includes("Source changed at " + JSON.stringify(skillMd)),
        first.errors(),
      );
      assert.equal(existsSync(socket), false);
    } finally {
      if (first.child.exitCode === null) first.child.kill("SIGTERM");
    }
    writeFileSync(skillMd, originalSkill);

    // Metadata-only chmod on the .mjs bundle keeps it alive; in-place edit stops it.
    const second = await boot();
    try {
      chmodSync(bundlePath, lstatSync(bundlePath).mode);
      await delay(400);
      assert.equal(second.child.exitCode, null, second.errors());
      appendFileSync(bundlePath, "\n// edited\n");
      await second.closed;
      assert.equal(second.child.exitCode, 0, second.errors());
      assert.ok(
        second.errors().includes("Source changed at " + JSON.stringify(bundlePath)),
        second.errors(),
      );
      assert.equal(existsSync(socket), false);
    } finally {
      if (second.child.exitCode === null) second.child.kill("SIGTERM");
    }

    // Atomic rename replacement of the .mjs bundle stops the bundled daemon.
    const third = await boot(true);
    try {
      const staged = bundlePath + ".next";
      writeFileSync(staged, Buffer.concat([originalBundle, Buffer.from("\n// replaced\n")]));
      renameSync(staged, bundlePath);
      await third.closed;
      assert.equal(third.child.exitCode, 0, third.errors());
      assert.ok(
        third.errors().includes("Source changed at " + JSON.stringify(bundlePath)),
        third.errors(),
      );
      assert.equal(existsSync(socket), false);
    } finally {
      if (third.child.exitCode === null) third.child.kill("SIGTERM");
    }
  });
});
