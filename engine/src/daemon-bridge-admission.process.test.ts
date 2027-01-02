import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import process from "node:process";
import test from "node:test";
import { pathToFileURL } from "node:url";

import { bundleSource } from "../tooling/build-node-bundle.ts";
import { call, log, setup, tree, type Reply } from "../tooling/daemon-durable.fixture.ts";

const repoRoot = resolve(import.meta.dirname, "../..");
const engineRoot = join(repoRoot, "engine");
const isRoot = process.getuid?.() === 0;
const pythonUnavailable =
  "Python unavailable for deferred RPC; action: install python3 and restart the daemon";

function batch(items: Record<string, unknown>[], cwds: string[]): Record<string, unknown>[] {
  return items.map((item, i) => ({ ...item, id: 7 + i, cwd: cwds[i % cwds.length] }));
}

function spyPython(dir: string): string {
  const real = execFileSync("which", ["python3"], { encoding: "utf8" }).trim();
  const bin = join(dir, "py-spy-bin");
  const logFile = join(dir, "py-spy.log");
  mkdirSync(bin, { recursive: true });
  writeFileSync(
    join(bin, "python3"),
    `#!/bin/sh\nprintf '%s\\n' "$@" >> '${logFile}'\nprintf '%s\\n' '---' >> '${logFile}'\nexec '${real}' "$@"\n`,
  );
  chmodSync(join(bin, "python3"), 0o755);
  process.env.PATH = `${bin}:${process.env.PATH ?? ""}`;
  return logFile;
}

await test("R1: symlinked bridge.py validates the effective orch.py path it will open", async (t) => {
  await t.test("symlink outside checkout without orch.py refuses before effects", async (st) => {
    const { dir, ask, boot } = await setup(st, "off");
    const sub = join(dir, "sub");
    const other = join(sub, "other");
    mkdirSync(other, { recursive: true });
    const spyLog = spyPython(dir);
    renameSync(join(dir, "engine/bridge.py"), join(other, "bridge.py"));
    symlinkSync(join(other, "bridge.py"), join(dir, "engine/bridge.py"));
    await boot();
    const before = tree(dir);
    const replies = (await ask(
      batch([log("first"), call("probe", [])], [dir, sub]),
    )) as unknown as Reply[];
    assert.deepEqual(
      replies.map(({ id, error }) => ({ id, error })),
      [
        { id: 7, error: { code: -32000, message: pythonUnavailable } },
        { id: 8, error: { code: -32000, message: pythonUnavailable } },
      ],
    );
    assert.equal(existsSync(spyLog), false, "Python must not be spawned");
    assert.deepEqual(tree(dir), before);
  });

  await t.test("symlink inside same directory still runs [0, 0]", async (st) => {
    const { dir, ask, boot } = await setup(st, "off");
    const sub = join(dir, "sub");
    mkdirSync(sub);
    renameSync(join(dir, "engine/bridge.py"), join(dir, "engine/bridge-real.py"));
    symlinkSync(join(dir, "engine/bridge-real.py"), join(dir, "engine/bridge.py"));
    await boot();
    const replies = (await ask(
      batch([log("same-dir"), call("probe", [])], [dir, sub]),
    )) as unknown as Reply[];
    assert.deepEqual(
      replies.map((r) => [r.id, r.result?.status]),
      [
        [7, 0],
        [8, 0],
      ],
    );
  });
});

await test("R2: non-regular bridge.py or orch.py (directory or FIFO) refuses split batches before effects", async (t) => {
  const targets = [
    { label: "bridge.py", rel: "engine/bridge.py" },
    { label: "orch.py", rel: "skills/agent-orchestration/scripts/orch.py" },
  ];
  for (const kind of ["directory", "FIFO"] as const) {
    for (const target of targets) {
      await t.test(`${kind} ${target.label}`, async (st) => {
        const { dir, ask, boot } = await setup(st, "off");
        const sub = join(dir, "sub");
        mkdirSync(sub);
        const spyLog = spyPython(dir);
        const full = join(dir, target.rel);
        rmSync(full, { force: true });
        if (kind === "directory") mkdirSync(full);
        else execFileSync("mkfifo", [full]);
        process.env.AO_LANE2_TIMEOUT_MS = "1500";
        await boot();
        const before = tree(dir);
        const replies = (await ask(
          batch([log("nonreg"), call("probe", [])], [dir, sub]),
        )) as unknown as Reply[];
        assert.deepEqual(
          replies.map(({ id, error }) => ({ id, error })),
          [
            { id: 7, error: { code: -32000, message: pythonUnavailable } },
            { id: 8, error: { code: -32000, message: pythonUnavailable } },
          ],
          `${kind} ${target.label}`,
        );
        assert.equal(existsSync(spyLog), false, `${kind} ${target.label} spawned Python`);
        assert.deepEqual(tree(dir), before, `${kind} ${target.label}`);
      });
    }
  }
});

await test("R3: LanePool.blockPython rejects missing or unreadable bridge.py or orch.py with zero spawns", async (t) => {
  const cases: {
    name: string;
    rel: string;
    mode: "rm" | "chmod" | "embed-rm" | "embed-ok";
    allow?: boolean;
  }[] = [
    { name: "missing bridge.py", rel: "engine/bridge.py", mode: "rm" },
    { name: "missing orch.py", rel: "skills/agent-orchestration/scripts/orch.py", mode: "rm" },
    {
      name: "embedded mode missing orch.py",
      rel: "skills/agent-orchestration/scripts/orch.py",
      mode: "embed-rm",
    },
    {
      name: "embedded mode readable orch.py",
      rel: "skills/agent-orchestration/scripts/orch.py",
      mode: "embed-ok",
      allow: true,
    },
    ...(isRoot
      ? []
      : [
          { name: "unreadable bridge.py", rel: "engine/bridge.py", mode: "chmod" as const },
          {
            name: "unreadable orch.py",
            rel: "skills/agent-orchestration/scripts/orch.py",
            mode: "chmod" as const,
          },
        ]),
  ];
  for (const c of cases) {
    await t.test(c.name, (st) => {
      const box = mkdtempSync(join(tmpdir(), "ao-r3-"));
      const target = join(box, c.rel);
      st.after(() => {
        if (c.mode === "chmod" && existsSync(target)) chmodSync(target, 0o644);
        rmSync(box, { recursive: true, force: true });
      });
      cpSync(engineRoot, join(box, "engine"), {
        recursive: true,
        filter: (p) => !p.includes("node_modules") && !p.includes("regex-fixture-"),
      });
      cpSync(
        join(repoRoot, "skills/agent-orchestration"),
        join(box, "skills/agent-orchestration"),
        {
          recursive: true,
          filter: (p) => !p.endsWith("__pycache__"),
        },
      );
      if (c.mode === "embed-rm" || c.mode === "embed-ok") {
        const bs = join(box, "engine/src/bridge-script.ts");
        writeFileSync(
          bs,
          readFileSync(bs, "utf8").replace(
            'const EMBEDDED: string = "";',
            'const EMBEDDED: string = "pass";',
          ),
        );
        rmSync(join(box, "engine/bridge.py"), { force: true });
        if (c.mode === "embed-rm") rmSync(target, { force: true });
      } else if (c.mode === "rm") rmSync(target, { force: true });
      else chmodSync(target, 0o000);
      const poolUrl = pathToFileURL(join(box, "engine/src/daemon-pool.ts")).href;
      const script = `
        import assert from "node:assert/strict";
        import { LanePool } from ${JSON.stringify(poolUrl)};
        let pySpawns = 0;
        const pool = new LanePool({
          maxWorkers: 1,
          timeoutMs: 2000,
          durable: false,
          backend: "ts",
          canUsePython: () => true,
          spawnWorker: (_d, kind) => {
            if (kind === "python") pySpawns++;
            let resolveExit;
            const exited = new Promise((r) => {
              resolveExit = r;
            });
            return {
              send: () => Promise.resolve(kind === "ts" ? '{"status":"defer"}' : '{"jsonrpc":"2.0","id":7,"result":{"status":0}}'),
              kill: () => {
                resolveExit();
              },
              exited,
              dead: false,
              busy: false,
            };
          },
        });
        const req = { jsonrpc: "2.0", id: 7, method: "mutate", params: { command: "probe", argv: [] } };
        const line = JSON.stringify({ env: {} }) + "\\t" + JSON.stringify(req);
        const direct = await pool.dispatch(line, req, undefined, { python: true });
        if (${c.allow === true ? "true" : "false"}) {
          assert.ok(direct.includes('"status":0'), direct);
          assert.equal(pySpawns, 1);
        } else {
          assert.ok(direct.includes("-32000") && direct.includes("Python unavailable"), direct);
          const deferred = await pool.dispatch(line, req);
          assert.ok(deferred.includes("-32000") && deferred.includes("Python unavailable"), deferred);
          assert.equal(pySpawns, 0);
        }
        await pool.close();
      `;
      execFileSync(process.execPath, ["--input-type=module", "-e", script], {
        env: { ...process.env, HOME: box, T3CODE_THREAD_ID: undefined },
        stdio: "pipe",
      });
    });
  }
});

await test("R4: bundled daemon skips watching unreadable or absent bridge.py and runs embedded -I -c loader", async (t) => {
  const bundledCode = await bundleSource(engineRoot, {
    engineVersion: "0.0.0-test",
    sourceTree: "b".repeat(40),
  });
  const modes: ("chmod" | "absent" | "orch-chmod")[] = isRoot
    ? ["absent"]
    : ["chmod", "absent", "orch-chmod"];
  for (const mode of modes) {
    await t.test(`bridge.py ${mode}`, async (st) => {
      const { dir, remote } = await setup(st, "off");
      const sub = join(dir, "sub");
      mkdirSync(sub);
      const spyLog = spyPython(dir);
      const bundlePath = join(dir, "engine/src/review.mjs");
      writeFileSync(bundlePath, bundledCode);
      const bridgePath = join(dir, "engine/bridge.py");
      const orchPath = join(dir, "skills/agent-orchestration/scripts/orch.py");
      if (mode === "absent") rmSync(bridgePath, { force: true });
      else if (mode === "orch-chmod") {
        rmSync(bridgePath, { force: true });
        chmodSync(orchPath, 0o000);
        st.after(() => {
          if (existsSync(orchPath)) chmodSync(orchPath, 0o644);
        });
      } else {
        chmodSync(bridgePath, 0o000);
        st.after(() => {
          if (existsSync(bridgePath)) chmodSync(bridgePath, 0o644);
        });
      }
      const env = {
        ...process.env,
        AO_ENGINE_DIR: join(dir, "engine"),
        AO_SKILL_DIR: join(dir, "skills/agent-orchestration"),
        T3CODE_THREAD_ID: undefined,
      };
      const daemon = spawn(
        process.execPath,
        [bundlePath, "daemon", "--foreground", "--idle-seconds", "30"],
        { cwd: dir, env, stdio: ["ignore", "pipe", "pipe"] },
      );
      let stdout = "";
      let stderr = "";
      daemon.stdout.on("data", (d: Buffer) => {
        stdout += d.toString("utf8");
      });
      daemon.stderr.on("data", (d: Buffer) => {
        stderr += d.toString("utf8");
      });
      st.after(async () => {
        if (daemon.exitCode === null && daemon.signalCode === null) {
          daemon.kill("SIGTERM");
          await new Promise<void>((done) => {
            const timer = setTimeout(done, 5_000);
            daemon.once("close", () => {
              clearTimeout(timer);
              done();
            });
          });
        }
      });
      await new Promise<void>((resolveReady, rejectReady) => {
        const timer = setTimeout(
          () => rejectReady(new Error(`bundle daemon timeout: ${stdout}${stderr}`)),
          10_000,
        );
        daemon.stdout.on("data", () => {
          if (stdout.includes("listening ")) {
            clearTimeout(timer);
            resolveReady();
          }
        });
        daemon.once("exit", (code) => {
          clearTimeout(timer);
          rejectReady(new Error(`bundle daemon exited ${String(code)}: ${stderr}`));
        });
      });
      const raw = JSON.stringify(batch([log("b-" + mode), call("probe", [])], [dir, sub]));
      const prevEngine = process.env.AO_ENGINE_DIR;
      const prevSkill = process.env.AO_SKILL_DIR;
      process.env.AO_ENGINE_DIR = join(dir, "engine");
      process.env.AO_SKILL_DIR = join(dir, "skills/agent-orchestration");
      st.after(() => {
        if (prevEngine === undefined) delete process.env.AO_ENGINE_DIR;
        else process.env.AO_ENGINE_DIR = prevEngine;
        if (prevSkill === undefined) delete process.env.AO_SKILL_DIR;
        else process.env.AO_SKILL_DIR = prevSkill;
      });
      const before = tree(dir);
      const replyRaw = await remote(raw, undefined, 15_000);
      assert.ok(replyRaw !== undefined, `missing reply (stderr=${stderr})`);
      const replies = JSON.parse(replyRaw) as Reply[];
      if (mode === "orch-chmod") {
        assert.deepEqual(
          replies.map(({ id, error }) => ({ id, error })),
          [
            { id: 7, error: { code: -32000, message: pythonUnavailable } },
            { id: 8, error: { code: -32000, message: pythonUnavailable } },
          ],
          `${mode}: ${replyRaw}`,
        );
        assert.equal(existsSync(spyLog), false, "orch-chmod must not spawn Python");
        assert.deepEqual(tree(dir), before);
        return;
      }
      assert.deepEqual(
        replies.map((r) => [r.id, r.result?.status]),
        [
          [7, 0],
          [8, 0],
        ],
        `${mode}: ${replyRaw} (stderr=${stderr})`,
      );
      const spy = readFileSync(spyLog, "utf8");
      assert.ok(spy.includes("-I\n-c\n"), `expected embedded -I -c loader: ${spy}`);
    });
  }
});

await test("R6: bridgeArgs with EMBEDDED set chooses -I -c over unreadable bridge.py and executes loader", (t) => {
  if (isRoot) return;
  const box = mkdtempSync(join(tmpdir(), "ao-r6-"));
  const bridgePath = join(box, "engine/bridge.py");
  t.after(() => {
    if (existsSync(bridgePath)) chmodSync(bridgePath, 0o644);
    rmSync(box, { recursive: true, force: true });
  });
  mkdirSync(join(box, "engine/src"), { recursive: true });
  for (const f of ["bridge-script.ts", "engine-paths.ts", "skill-dir.ts", "self-entry.ts"]) {
    const src = join(engineRoot, "src", f);
    if (existsSync(src)) cpSync(src, join(box, "engine/src", f));
  }
  cpSync(join(engineRoot, "bridge.py"), bridgePath);
  cpSync(join(repoRoot, "skills/agent-orchestration"), join(box, "skills/agent-orchestration"), {
    recursive: true,
    filter: (p) => !p.endsWith("__pycache__"),
  });
  const embedded = readFileSync(bridgePath, "utf8");
  const modPath = join(box, "engine/src/bridge-script.ts");
  writeFileSync(
    modPath,
    readFileSync(modPath, "utf8").replace(
      'const EMBEDDED: string = "";',
      () => `const EMBEDDED: string = ${JSON.stringify(embedded)};`,
    ),
  );
  chmodSync(bridgePath, 0o000);
  const modUrl = pathToFileURL(modPath).href;
  const out = execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { bridgeArgs } from ${JSON.stringify(modUrl)};` +
        `const args = bridgeArgs(${JSON.stringify(join(box, "engine"))}, { ...process.env, AO_SKILL_DIR: ${JSON.stringify(join(box, "skills/agent-orchestration"))} });` +
        `process.stdout.write(JSON.stringify(args));`,
    ],
    { encoding: "utf8" },
  );
  const args = JSON.parse(out) as string[];
  assert.equal(args[0], "-I", out);
  assert.equal(args[1], "-c", out);
  assert.equal(args[4], join(box, "skills/agent-orchestration/scripts/orch.py"), out);
  const settingsOut = execFileSync("python3", [...args, "--settings"], {
    input: "preferences:\n  daemon:\n    mode: on\n",
    encoding: "utf8",
  });
  assert.equal((JSON.parse(settingsOut) as unknown[])[0], "on", settingsOut);
});
