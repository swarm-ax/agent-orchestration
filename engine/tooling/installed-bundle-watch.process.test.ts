// Bundled daemon freshness gate (Layer 1 currentEngine + Layer 2 immediate-parent watch) tests.
// Covers closed 12-case table: Cases 3, 4 (R2), 5 (R3), 6 (R4), 7 (R6), 8 (ELOOP/R7), 10, 11.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  appendFileSync,
  existsSync,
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
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import test from "node:test";

import { install, run } from "./installed-bundle.fixture.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const healthReq = (id = 1, handshake?: Record<string, unknown>) =>
  JSON.stringify({ jsonrpc: "2.0", id, method: "daemon.health", ...handshake }) + "\n";
const rotate = (link: string, target: string) => {
  symlinkSync(target, link + ".next");
  renameSync(link + ".next", link);
};

async function bootDaemon(
  cmd: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  expectListening = true,
) {
  const child = spawn(cmd, args, { env, cwd: env.HOME });
  let output = "";
  let errors = "";
  child.stdout.on("data", (text) => (output += String(text)));
  child.stderr.on("data", (text) => (errors += String(text)));
  const closed = once(child, "close", { signal: AbortSignal.timeout(15_000) });
  if (expectListening) {
    for (let tries = 0; !output.includes("listening "); tries += 1) {
      assert.ok(tries < 300 && child.exitCode === null, "not started: " + output + errors);
      await sleep(50);
    }
  }
  return { child, closed, output: () => output, errors: () => errors };
}

async function stopQuietly(child: ReturnType<typeof spawn>) {
  if (child.exitCode === null) {
    child.kill("SIGTERM");
    await once(child, "close");
  }
}

function sendRaw(socketFile: string, payload: string): Promise<string> {
  return new Promise((resolve) => {
    const conn = createConnection(socketFile);
    let data = "";
    conn.on("data", (chunk) => {
      data += String(chunk);
      if (data.includes("\n")) {
        conn.end();
        resolve(data);
      }
    });
    conn.on("error", () => resolve(data));
    conn.on("close", () => resolve(data));
    conn.write(payload);
  });
}

function makeBundleCopies(base: string, bundleBytes: Buffer) {
  const a = join(base, "a");
  const z = join(base, "z");
  for (const dir of [a, z]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(a, "entry.mjs"), bundleBytes);
  writeFileSync(join(z, "entry.mjs"), Buffer.concat([bundleBytes, Buffer.from("\n// z\n")]));
  const past = new Date(Date.now() - 60_000);
  for (const dir of [a, z]) utimesSync(join(dir, "entry.mjs"), past, past);
  return { a, z };
}

await test(
  "bundled daemon closes on symlink rotations, R2/R3/R4/R6/R7, watch errors, and persistent UDS/HTTP",
  { timeout: 180_000 },
  async (t) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "ao-ibw-")));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const previous = process.umask(0o077);
    t.after(() => process.umask(previous));
    const { orch, env } = await install(root);
    const config = join(env.HOME ?? "", ".config", "agent-orchestration");
    mkdirSync(config, { recursive: true });
    writeFileSync(join(config, "assets.yaml"), "preferences:\n  daemon:\n    mode: on\n");

    const skillDir = join(root, "skill");
    const skillMd = join(skillDir, "SKILL.md");
    const originalSkill = readFileSync(skillMd);
    const socket = join(env.XDG_RUNTIME_DIR ?? "", "ao", "d.sock");
    const runtime = join(env.XDG_RUNTIME_DIR ?? "", "ao", "orchd.runtime.json");
    const cacheDir = join(env.XDG_CACHE_HOME ?? "", "agent-orchestration");
    const bundleEntry = readdirSync(cacheDir, { recursive: true, withFileTypes: true }).find(
      (entry) => entry.isFile() && entry.name.endsWith(".mjs"),
    );
    assert.ok(bundleEntry !== undefined, `no .mjs bundle under ${cacheDir}`);
    const bundlePath = join(bundleEntry.parentPath, bundleEntry.name);
    const bundleBytes = readFileSync(bundlePath);
    const bundleEnv = { ...env, AO_SKILL_DIR: skillDir };

    // Case 3: intermediate symlink rotation (cur->a to cur->z) & 4+ hop chain.
    await t.test("Case 3: 4-hop symlink chain and intermediate rotation", async () => {
      const rel = join(root, "c3");
      const [v1, v2] = [join(rel, "v1"), join(rel, "v2")];
      for (const dir of [v1, v2]) mkdirSync(dir, { recursive: true });
      writeFileSync(join(v1, "SKILL.md"), originalSkill);
      writeFileSync(join(v2, "SKILL.md"), Buffer.concat([originalSkill, Buffer.from("\n# v2\n")]));
      symlinkSync("v1", join(rel, "h4"));
      symlinkSync("h4", join(rel, "h3"));
      symlinkSync("h3", join(rel, "h2"));
      symlinkSync("h2", join(rel, "h1"));
      rmSync(skillMd, { force: true });
      symlinkSync(join(rel, "h1", "SKILL.md"), skillMd);
      const runD = await bootDaemon(
        process.execPath,
        [bundlePath, "daemon", "--foreground"],
        bundleEnv,
      );
      try {
        writeFileSync(join(skillDir, "sibling.tmp"), "ignore\n");
        await sleep(200);
        assert.equal(runD.child.exitCode, null, runD.errors());
        const ok = await run(orch, ["--rpc"], bundleEnv, healthReq(1));
        assert.ok(ok.stdout.includes(`"pid":${String(runD.child.pid)}`), ok.stdout + ok.stderr);
        rotate(join(rel, "h4"), "v2");
        const stale = await sendRaw(socket, healthReq(2));
        assert.equal(stale.includes(`"pid":${String(runD.child.pid)}`), false, stale);
        await runD.closed;
        assert.equal(runD.child.exitCode, 0, runD.errors());
        assert.equal(existsSync(socket), false);
      } finally {
        await stopQuietly(runD.child);
        rmSync(skillMd, { force: true });
        writeFileSync(skillMd, originalSkill);
      }
    });

    // Case 4 (R2): rotation of .mjs during startup (before realpathSync AND between capture and watch).
    await t.test(
      "Case 4 (R2): rotating .mjs during startup invalidates before serving",
      async () => {
        for (const phase of ["before-realpath", "before-watch"] as const) {
          const work = join(root, `c4-${phase}`);
          makeBundleCopies(work, bundleBytes);
          const cur = join(work, "cur");
          symlinkSync("a", cur);
          const invoked = join(cur, "entry.mjs");
          const hook = join(work, "hook.cjs");
          const swap = `fs.symlinkSync("z", ${JSON.stringify(cur + ".next")}); fs.renameSync(${JSON.stringify(cur + ".next")}, ${JSON.stringify(cur)});`;
          writeFileSync(
            hook,
            phase === "before-realpath"
              ? `const fs = require("node:fs"); const orig = fs.realpathSync; let seen = 0;
fs.realpathSync = function (file, ...rest) { if (String(file) === ${JSON.stringify(invoked)} && ++seen === 2) { ${swap} } return orig.call(this, file, ...rest); };`
              : `const fs = require("node:fs"); const orig = fs.watch; let done = false;
fs.watch = function (file, ...rest) { if (!done) { done = true; ${swap} } return orig.call(this, file, ...rest); };`,
          );
          const runD = await bootDaemon(
            process.execPath,
            [invoked, "daemon", "--foreground"],
            { ...bundleEnv, NODE_OPTIONS: `--require=${hook}` },
            false,
          );
          try {
            const [code] = (await runD.closed) as [number | null];
            assert.equal(code, 0, `${phase}: ${runD.output()}${runD.errors()}`);
            assert.equal(runD.output().includes("listening "), false, `${phase}: ${runD.output()}`);
            assert.ok(runD.errors().includes("Source changed at "), `${phase}: ${runD.errors()}`);
            assert.equal(existsSync(socket), false, phase);
          } finally {
            await stopQuietly(runD.child);
          }
        }
      },
    );

    // Case 5 (R3): cur -> a (ordinary dir); move a -> a.old and replace with a -> z or new dir a.
    await t.test(
      "Case 5 (R3): replacing ordinary directory ancestor closes before RPC",
      async () => {
        for (const mode of ["symlink", "new-dir"] as const) {
          const work = join(root, `c5-${mode}`);
          const { a } = makeBundleCopies(work, bundleBytes);
          const cur = join(work, "cur");
          symlinkSync("a", cur);
          const invoked = join(cur, "entry.mjs");
          const runD = await bootDaemon(
            process.execPath,
            [invoked, "daemon", "--foreground"],
            bundleEnv,
          );
          try {
            renameSync(a, join(work, "a.old"));
            if (mode === "symlink") symlinkSync("z", a);
            else {
              mkdirSync(a, { recursive: true });
              writeFileSync(
                join(a, "entry.mjs"),
                Buffer.concat([bundleBytes, Buffer.from("\n// new\n")]),
              );
            }
            const reply = await sendRaw(socket, healthReq(1));
            assert.equal(
              reply.includes(`"pid":${String(runD.child.pid)}`),
              false,
              `${mode}: ${reply}`,
            );
            await runD.closed;
            assert.equal(runD.child.exitCode, 0, `${mode}: ${runD.errors()}`);
            assert.equal(existsSync(socket), false, mode);
          } finally {
            await stopQuietly(runD.child);
          }
        }
      },
    );

    // Case 6 (R4): dangling AO_SKILL_DIR/SKILL.md + valid AO_PYTHON_CLI.
    await t.test(
      "Case 6 (R4): dangling AO_SKILL_DIR uses effective SKILL.md and detects repair",
      async () => {
        const brokenDir = join(root, "c6-broken");
        mkdirSync(brokenDir, { recursive: true });
        symlinkSync("missing", join(brokenDir, "SKILL.md"));
        const r4Env = {
          ...env,
          AO_SKILL_DIR: brokenDir,
          AO_PYTHON_CLI: join(skillDir, "scripts", "orch.py"),
        };
        const runA = await bootDaemon(
          process.execPath,
          [bundlePath, "daemon", "--foreground"],
          r4Env,
        );
        try {
          appendFileSync(skillMd, "\n# r4-edit\n");
          await runA.closed;
          assert.equal(runA.child.exitCode, 0, runA.errors());
          assert.ok(runA.errors().includes("Source changed at "), runA.errors());
        } finally {
          await stopQuietly(runA.child);
          writeFileSync(skillMd, originalSkill);
        }
        const runB = await bootDaemon(
          process.execPath,
          [bundlePath, "daemon", "--foreground"],
          r4Env,
        );
        try {
          writeFileSync(join(brokenDir, "missing"), originalSkill);
          const reply = await sendRaw(socket, healthReq(1));
          assert.equal(reply.includes(`"pid":${String(runB.child.pid)}`), false, reply);
          await runB.closed;
          assert.equal(runB.child.exitCode, 0, runB.errors());
        } finally {
          await stopQuietly(runB.child);
          rmSync(join(brokenDir, "missing"), { force: true });
        }
      },
    );

    // Case 7 (R6): chmod during startup keeps daemon alive; content edit during startup closes it.
    await t.test(
      "Case 7 (R6): startup chmod keeps daemon alive while startup edit stops it",
      async () => {
        const targetMd = join(skillDir, "SKILL.r6.md");
        writeFileSync(targetMd, originalSkill, { mode: 0o600 });
        const past = new Date(Date.now() - 60_000);
        utimesSync(targetMd, past, past);
        rmSync(skillMd, { force: true });
        symlinkSync("SKILL.r6.md", skillMd);
        const chmodHook = join(root, "c7-chmod.cjs");
        writeFileSync(
          chmodHook,
          `const fs = require("node:fs"); const orig = fs.watch; let done = false;
fs.watch = function (file, ...rest) { if (!done && String(file) === ${JSON.stringify(skillDir)}) { done = true; fs.chmodSync(${JSON.stringify(targetMd)}, 0o640); } return orig.call(this, file, ...rest); };`,
        );
        const runKeep = await bootDaemon(process.execPath, [bundlePath, "daemon", "--foreground"], {
          ...bundleEnv,
          NODE_OPTIONS: `--require=${chmodHook}`,
        });
        try {
          const reply = await run(orch, ["--rpc"], bundleEnv, healthReq(1));
          assert.ok(
            reply.stdout.includes(`"pid":${String(runKeep.child.pid)}`),
            reply.stdout + reply.stderr + runKeep.errors(),
          );
          assert.equal(runKeep.child.exitCode, null, runKeep.errors());
        } finally {
          await stopQuietly(runKeep.child);
        }

        utimesSync(targetMd, past, past);
        const editHook = join(root, "c7-edit.cjs");
        writeFileSync(
          editHook,
          `const fs = require("node:fs"); const orig = fs.realpathSync; let done = false;
fs.realpathSync = function (file, ...rest) { if (!done && String(file) === ${JSON.stringify(skillMd)}) { done = true; fs.appendFileSync(${JSON.stringify(targetMd)}, "\\n# r6-edit\\n"); } return orig.call(this, file, ...rest); };`,
        );
        const runEdit = await bootDaemon(
          process.execPath,
          [bundlePath, "daemon", "--foreground"],
          { ...bundleEnv, NODE_OPTIONS: `--require=${editHook}` },
          false,
        );
        try {
          const [code] = (await runEdit.closed) as [number | null];
          assert.equal(code, 0, runEdit.errors());
          assert.ok(runEdit.errors().includes("Source changed at "), runEdit.errors());
        } finally {
          await stopQuietly(runEdit.child);
          rmSync(skillMd, { force: true });
          rmSync(targetMd, { force: true });
          writeFileSync(skillMd, originalSkill);
        }
      },
    );

    // Case 8 (ELOOP terminal + ancestor startup & runtime R7).
    await t.test(
      "Case 8 (R7): terminal and ancestor ELOOP fail with diagnostic and rc=1",
      async () => {
        for (const mode of ["terminal", "ancestor"] as const) {
          const c8Dir = join(root, `c8-${mode}`);
          mkdirSync(c8Dir, { recursive: true });
          const skillOpt = mode === "terminal" ? c8Dir : join(c8Dir, "cur");
          if (mode === "terminal") symlinkSync("SKILL.md", join(c8Dir, "SKILL.md"));
          else symlinkSync("cur", skillOpt);
          const runCycle = await bootDaemon(
            process.execPath,
            [bundlePath, "daemon", "--foreground"],
            { ...env, AO_SKILL_DIR: skillOpt },
            false,
          );
          try {
            const [cycleCode] = (await runCycle.closed) as [number | null];
            assert.equal(cycleCode, 1, `${mode}: ${runCycle.errors()}`);
            assert.ok(
              runCycle.errors().includes("Symlink cycle at ") &&
                runCycle.errors().includes("action:"),
              `${mode}: ${runCycle.errors()}`,
            );
          } finally {
            await stopQuietly(runCycle.child);
          }
        }

        const work = join(root, "c8-anc");
        const a = join(work, "a");
        mkdirSync(a, { recursive: true });
        writeFileSync(join(a, "SKILL.md"), originalSkill);
        const cur = join(work, "cur");
        symlinkSync("a", cur);
        const runAnc = await bootDaemon(process.execPath, [bundlePath, "daemon", "--foreground"], {
          ...env,
          AO_SKILL_DIR: cur,
        });
        try {
          rotate(cur, "cur");
          const reply = await sendRaw(socket, healthReq(1));
          assert.equal(reply.includes(`"pid":${String(runAnc.child.pid)}`), false, reply);
          const [ancCode] = (await runAnc.closed) as [number | null];
          assert.equal(ancCode, 1, runAnc.errors());
          assert.ok(
            runAnc.errors().includes("Symlink cycle at ") && runAnc.errors().includes("action:"),
            runAnc.errors(),
          );
        } finally {
          await stopQuietly(runAnc.child);
        }
      },
    );

    // Case 10: EACCES/ENOSPC on watch fails clearly without listening + null parent watch event (R5-2).
    await t.test("Case 10: EACCES/ENOSPC watch errors and null parent event", async () => {
      for (const codeName of ["EACCES", "ENOSPC"] as const) {
        const hook = join(root, `c10-${codeName}.cjs`);
        writeFileSync(
          hook,
          `const fs = require("node:fs"); const orig = fs.watch;
fs.watch = function (file, ...rest) { if (String(file) === ${JSON.stringify(skillDir)}) { const err = new Error("injected " + ${JSON.stringify(codeName)}); err.code = ${JSON.stringify(codeName)}; err.path = String(file); throw err; } return orig.call(this, file, ...rest); };`,
        );
        const runErr = await bootDaemon(
          process.execPath,
          [bundlePath, "daemon", "--foreground"],
          { ...bundleEnv, NODE_OPTIONS: `--require=${hook}` },
          false,
        );
        try {
          const [exitCode] = (await runErr.closed) as [number | null];
          assert.equal(exitCode, 1, `${codeName}: ${runErr.errors()}`);
          assert.equal(runErr.output().includes("listening "), false, runErr.output());
          assert.ok(
            runErr.errors().includes(JSON.stringify(skillDir)) &&
              runErr.errors().includes("action:"),
            `${codeName}: ${runErr.errors()}`,
          );
        } finally {
          await stopQuietly(runErr.child);
        }
      }

      const nullHook = join(root, "c10-null.cjs");
      writeFileSync(
        nullHook,
        `const fs = require("node:fs"); const orig = fs.watch;
fs.watch = function (file, opts, listener) { return String(file) === ${JSON.stringify(skillDir)} && typeof listener === "function" ? orig.call(this, file, opts, (ev) => listener(ev, null)) : orig.call(this, file, opts, listener); };`,
      );
      const runNull = await bootDaemon(process.execPath, [bundlePath, "daemon", "--foreground"], {
        ...bundleEnv,
        NODE_OPTIONS: `--require=${nullHook}`,
      });
      try {
        appendFileSync(skillMd, "\n# null-ev\n");
        await runNull.closed;
        assert.equal(runNull.child.exitCode, 0, runNull.errors());
        assert.ok(runNull.errors().includes("Source changed at "), runNull.errors());
      } finally {
        await stopQuietly(runNull.child);
        writeFileSync(skillMd, originalSkill);
      }
    });

    // Case 11: persistent UDS connection (2 RPCs on 1 socket) + HTTP (no 250ms TTL cache).
    await t.test("Case 11: persistent UDS socket and HTTP refuse RPC 2 after change", async () => {
      const work = join(root, "c11");
      makeBundleCopies(work, bundleBytes);
      const cur = join(work, "cur");
      symlinkSync("a", cur);
      const invoked = join(cur, "entry.mjs");
      const runUds = await bootDaemon(
        process.execPath,
        [invoked, "daemon", "--foreground", "--http-port=0"],
        bundleEnv,
      );
      try {
        const probe = await run(orch, ["--rpc"], bundleEnv, healthReq(0));
        const res0 =
          (JSON.parse(probe.stdout) as { result?: Record<string, unknown> }).result ?? {};
        const handshake = {
          engine_version: res0.engine_version,
          engine_id: res0.engine_id,
          scripts_id: res0.scripts_id,
          engine_root: res0.engine_root,
        };
        const conn = createConnection(socket);
        let buf = "";
        const nextLine = () =>
          new Promise<string>((resolve) => {
            const read = () => {
              const idx = buf.indexOf("\n");
              if (idx < 0) return false;
              const line = buf.slice(0, idx);
              buf = buf.slice(idx + 1);
              resolve(line);
              return true;
            };
            if (read()) return;
            const onData = (chunk: Buffer) => {
              buf += String(chunk);
              if (read()) {
                conn.off("data", onData);
                conn.off("close", onClose);
              }
            };
            const onClose = () => {
              conn.off("data", onData);
              resolve("");
            };
            conn.on("data", onData);
            conn.once("close", onClose);
          });
        conn.write(healthReq(1, handshake));
        const r1 = await nextLine();
        assert.ok(r1.includes(`"pid":${String(runUds.child.pid)}`), r1);
        rotate(cur, "z");
        conn.write(healthReq(2));
        const r2 = await nextLine();
        conn.destroy();
        assert.equal(r2, "", `expected persistent socket RPC 2 not to be served, got: ${r2}`);
        await runUds.closed;
        assert.equal(runUds.child.exitCode, 0, runUds.errors());
      } finally {
        await stopQuietly(runUds.child);
      }

      rmSync(cur, { force: true });
      symlinkSync("a", cur);
      const runHttp = await bootDaemon(
        process.execPath,
        [invoked, "daemon", "--foreground", "--http-port=0"],
        bundleEnv,
      );
      try {
        for (let i = 0; !existsSync(runtime) && i < 100; i += 1) await sleep(20);
        const info = JSON.parse(readFileSync(runtime, "utf8")) as {
          http_url: string;
          token: string;
          engine_version: string;
        };
        const headers = {
          authorization: `Bearer ${info.token}`,
          "content-type": "application/json",
          "x-orch-client-version": info.engine_version,
          "mcp-method": "server/discover",
          accept: "application/json, text/event-stream",
        };
        const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "server/discover" });
        const first = await fetch(info.http_url, { method: "POST", headers, body });
        assert.equal(first.status, 200, await first.text());
        rotate(cur, "z");
        let secondServed = false;
        try {
          const second = await fetch(info.http_url, { method: "POST", headers, body });
          secondServed = second.status === 200;
        } catch {
          secondServed = false;
        }
        assert.equal(secondServed, false, "HTTP request 2 must not be served after source change");
        await runHttp.closed;
        assert.equal(runHttp.child.exitCode, 0, runHttp.errors());
      } finally {
        await stopQuietly(runHttp.child);
      }
    });
  },
);
