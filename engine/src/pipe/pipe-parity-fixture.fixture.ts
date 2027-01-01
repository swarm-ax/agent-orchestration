import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";

export const cliEntry: string = fileURLToPath(new URL("../cli.ts", import.meta.url));

export type PipeFixture = {
  home: string;
  bin: string;
  env: NodeJS.ProcessEnv;
  pySpawns: () => string;
  workerSpawns: () => number;
  resetTraces: () => void;
};

export function pipeFixture(
  t: TestContext,
  opts?: { workerImport?: string; assetsYaml?: string; replyHook?: string; pythonScript?: string },
): PipeFixture {
  const home = mkdtempSync(join(tmpdir(), "pipe-parity-"));
  const bin = join(home, "bin");
  mkdirSync(bin, { recursive: true });
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const pyTrace = join(home, "python-spawns");
  const pyMarker = join(bin, "python3");
  for (const tool of ["mv", "git"]) {
    const target = existsSync("/usr/bin/" + tool) ? "/usr/bin/" + tool : "/bin/" + tool;
    symlinkSync(target, join(bin, tool));
  }
  writeFileSync(pyTrace, "");
  writeFileSync(
    pyMarker,
    opts?.pythonScript ??
      `#!/bin/sh
echo "$*" >> "${pyTrace}"
echo "unexpected python spawn: $*" >&2
exit 99
`,
  );
  chmodSync(pyMarker, 0o755);

  const workerTrace = join(home, "worker-spawns");
  writeFileSync(workerTrace, "");
  const hook =
    opts?.replyHook ??
    `import { appendFileSync } from "node:fs";
    if (process.argv[2] === "--rpc-worker") {
      appendFileSync(process.env.WORKER_TRACE, "1");
    }`;

  const env: NodeJS.ProcessEnv = {
    HOME: home,
    PATH: bin,
    AO_ALLOW_PYTHON: "0",
    WORKER_TRACE: workerTrace,
    NODE_OPTIONS:
      (opts?.workerImport ?? "") + " --import=data:text/javascript," + encodeURIComponent(hook),
  };
  if (opts?.assetsYaml !== undefined) {
    const assets = join(home, "assets.yaml");
    writeFileSync(assets, opts.assetsYaml);
    env.AGENT_ORCHESTRATION_ASSETS = assets;
  }
  return {
    home,
    bin,
    env,
    pySpawns: (): string => readFileSync(pyTrace, "utf8"),
    workerSpawns: (): number => readFileSync(workerTrace, "utf8").length,
    resetTraces: (): void => {
      writeFileSync(pyTrace, "");
      writeFileSync(workerTrace, "");
    },
  };
}
