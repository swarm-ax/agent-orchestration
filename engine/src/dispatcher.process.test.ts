// `dispatchAndWait` (L3 of #617): `dispatch`'s spawn and signal forwarding, with a promise of the
// exit status `dispatch` leaves in `process.exitCode`, so a caller can run after Python. A `python3`
// shim on PATH stands in for the bridge, so each case controls Python's output, rc and lifetime.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const dispatcher = new URL("./dispatcher.ts", import.meta.url).href;
const shims = mkdtempSync(join(tmpdir(), "dispatch-wait-"));
after(() => rmSync(shims, { recursive: true, force: true }));

/** A directory whose `python3` runs `body`, for PATH. */
function shim(name: string, body: string): string {
  const dir = join(shims, name);
  spawnSync("mkdir", [dir]);
  writeFileSync(join(dir, "python3"), `#!/bin/sh\n${body}\n`);
  chmodSync(join(dir, "python3"), 0o755);
  return `${dir}:${process.env.PATH ?? ""}`;
}

/** A module body that awaits `dispatchAndWait(argv)` and prints what it resolved with. */
const waiting = (argv: readonly string[], before = "") => `
  ${before}
  const { dispatchAndWait } = await import(${JSON.stringify(dispatcher)});
  const status = await dispatchAndWait(${JSON.stringify(argv)});
  process.stderr.write("after " + status + " " + process.exitCode + "\\n");
`;

void test("it resolves with Python's exit status once Python closes, and leaves dispatch's exit code", () => {
  const PATH = shim("exits", "printf 'py %s\\n' \"$*\"; exit 3");
  const result = spawnSync(
    process.execPath,
    ["--input-type=module", "--eval", waiting(["severity", "x"])],
    { encoding: "utf8", env: { ...process.env, PATH } },
  );
  const bridge = new URL("../bridge.py", import.meta.url).pathname;
  assert.deepEqual(
    [result.status, result.stdout, result.stderr],
    [3, `py -I ${bridge} --cli severity x\n`, "after 3 3\n"],
  );
});

void test("a signal while Python runs is forwarded, and it resolves with the signal's status", async () => {
  const PATH = shim("sleeps", "echo started; exec sleep 30");
  const child = spawn(process.execPath, ["--input-type=module", "--eval", waiting(["severity"])], {
    env: { ...process.env, PATH },
  });
  let [stdout, stderr] = ["", ""];
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
  const closed = new Promise<number | null>((resolve) => child.once("close", resolve));
  // Python has started, or the child ended without it (then the assertion below says why).
  const started = new Promise<boolean>((resolve) => {
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
      if (stdout.includes("started")) resolve(true);
    });
    void closed.then(() => resolve(false));
  });
  assert.ok(await started, stderr);
  child.kill("SIGINT");
  assert.deepEqual([await closed, stdout, stderr], [130, "started\n", "after 130 130\n"]);
});

void test("a pending signal, a spawn failure and a lossy argument each resolve without Python", () => {
  const broken = `
    import childProcess from "node:child_process";
    import { syncBuiltinESMExports } from "node:module";
    childProcess.spawn = () => { throw new Error("cannot spawn"); };
    syncBuiltinESMExports();
  `;
  const pending = `${broken}
    const { dispatchAndWait } = await import(${JSON.stringify(dispatcher)});
    dispatchAndWait(["severity"]).then((status) => process.stderr.write("after " + status + "\\n"));
    process.kill(process.pid, "SIGINT");
  `;
  const cases = [
    [pending, [130, "", "after 130\n"]],
    [
      waiting(["severity"], broken),
      [1, "", "Cannot run Python dispatcher: cannot spawn\nafter 1 1\n"],
    ],
    [
      waiting(["\uFFFD"], broken),
      [
        0,
        "",
        "action: use UTF-8 arguments and environment without U+FFFD or run python3 skills/agent-orchestration/scripts/orch.py directly\nafter 2 undefined\n",
      ],
    ],
  ] as const;
  for (const [source, expected] of cases) {
    const result = spawnSync(process.execPath, ["--input-type=module", "--eval", source], {
      encoding: "utf8",
    });
    assert.deepEqual([result.status, result.stdout, result.stderr], expected);
  }
  // Without python3 on PATH, the spawn fails after it returns: an error, then a close at -2.
  const missing = spawnSync(process.execPath, ["--input-type=module", "--eval", waiting(["x"])], {
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: join(shims, "nowhere"),
      AO_PYTHON_CLI: "/x/skill/scripts/orch.py",
    },
  });
  assert.deepEqual(
    [missing.status, missing.stdout, missing.stderr],
    [
      1,
      "",
      "Cannot run Python dispatcher: spawn python3 ENOENT\naction: Python is unavailable for this command. Install python3, or follow /x/skill/references/no-python.md\nafter 1 1\n",
    ],
  );
  // A non-executable python3 yields EACCES (not ENOENT) and must not print the no-Python action.
  const deniedDir = join(shims, "eacces");
  spawnSync("mkdir", [deniedDir]);
  writeFileSync(join(deniedDir, "python3"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(deniedDir, "python3"), 0o644);
  const denied = spawnSync(process.execPath, ["--input-type=module", "--eval", waiting(["x"])], {
    encoding: "utf8",
    env: { ...process.env, PATH: deniedDir, AO_PYTHON_CLI: "/x/skill/scripts/orch.py" },
  });
  assert.deepEqual(
    [denied.status, denied.stdout, denied.stderr],
    [1, "", "Cannot run Python dispatcher: spawn python3 EACCES\nafter 1 1\n"],
  );
  // The --rpc path keeps its JSON error and omits the CLI action line.
  const missingRpc = spawnSync(
    process.execPath,
    ["--input-type=module", "--eval", waiting(["--rpc"])],
    { encoding: "utf8", env: { ...process.env, PATH: join(shims, "nowhere") } },
  );
  assert.deepEqual(
    [missingRpc.status, missingRpc.stdout, missingRpc.stderr],
    [
      1,
      JSON.stringify({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32603, message: "Cannot start Python dispatcher" },
      }) + "\n",
      "Cannot run Python dispatcher: spawn python3 ENOENT\nafter 1 1\n",
    ],
  );
});
