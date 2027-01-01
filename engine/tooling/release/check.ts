import { execFile, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { releaseFiles, TARGETS } from "../release-manifest.ts";

const SKILL = "skills/agent-orchestration";
const run = promisify(execFile);

/** Builds every target with native-build.ts as engine-release.yml does, then manifest.json and engine.txt. */
export function buildEngine(
  repo: string,
  url: string,
  version: string,
  tree: string,
  out: string,
): void {
  mkdirSync(out, { recursive: true });
  const binaries = new Map(
    TARGETS.map((target) => [target, join(out, `agent-orchestration-${target}`)]),
  );
  const env = { ...process.env, AO_BUILD_ENGINE_VERSION: version, AO_BUILD_SOURCE_TREE: tree };
  for (const [target, path] of binaries) {
    const coverage = target === TARGETS[0] ? "--coverage-out" : "--skip-coverage";
    const args = ["tooling/native-build.ts", target, path, coverage, `${out}.coverage`];
    const built = spawnSync(process.execPath, args, {
      cwd: join(repo, "engine"),
      env,
      stdio: "inherit",
    });
    if (built.status !== 0)
      throw new Error(`native-build.ts ${target} exited with ${built.status}`);
  }
  const { manifest, pins } = releaseFiles({ version, sourceTree: tree, baseUrl: url, binaries });
  writeFileSync(join(out, "manifest.json"), manifest);
  writeFileSync(join(out, "engine.txt"), pins);
}

async function step(file: string, args: string[], env: NodeJS.ProcessEnv): Promise<string> {
  try {
    return (await run(file, args, { env, encoding: "utf8" })).stdout;
  } catch (error) {
    const { stderr = "", message } = error as { stderr?: string; message: string };
    throw new Error(
      `${[file, ...args].join(" ")}: ${stderr.trim() === "" ? message : stderr.trim()}`,
    );
  }
}

function reportNativeCoverage(repo: string, commit: string, say: (line: string) => void): void {
  const script = fileURLToPath(new URL("native-coverage.ts", import.meta.url));
  const result = spawnSync(process.execPath, [script, "--ref", commit], {
    cwd: repo,
    encoding: "utf8",
    timeout: 15_000,
  });
  const output = result.status === 0 ? result.stdout.trim() : "";
  const cause =
    result.error && "code" in result.error && result.error.code === "ETIMEDOUT"
      ? "reporter timed out"
      : result.error !== undefined
        ? "could not start reporter"
        : result.status !== 0
          ? "reporter failed"
          : "reporter returned no output";
  for (const line of (output || `insufficient sample: native coverage unavailable: ${cause}`).split(
    "\n",
  ))
    say(line);
}

/**
 * Checks the release commit itself: validates its skill, installs the skill in a temporary HOME with the
 * binaries served from `mirror` (as engine-v<version>/<asset>) on 127.0.0.1, and runs --self-check. Each
 * step gets only PATH and the temporary HOME, so no token reaches the validator, the launcher or the engine.
 */
export async function checkRelease(
  repo: string,
  commit: string,
  mirror: string,
  expect: { version: string; tree?: string },
  validate = ["agentskills", "validate"],
  say = console.log,
): Promise<void> {
  reportNativeCoverage(repo, commit, say);
  const home = mkdtempSync(join(resolve(tmpdir()), "ao-release-home-"));
  const server = createServer((request, response) => {
    const path = resolve(mirror, `.${new URL(request.url ?? "", "http://mirror").pathname}`);
    let body: Buffer | undefined;
    try {
      body = path.startsWith(resolve(mirror) + sep) ? readFileSync(path) : undefined;
    } catch {
      body = undefined;
    }
    response.writeHead(body === undefined ? 404 : 200).end(body);
  });
  try {
    const archive = spawnSync("git", ["-C", repo, "archive", commit, "--", SKILL], {
      maxBuffer: 1 << 30,
    });
    mkdirSync(join(home, ".agents"));
    const unpack = spawnSync("tar", ["-x", "-C", join(home, ".agents")], { input: archive.stdout });
    if (archive.status !== 0 || unpack.status !== 0)
      throw new Error(`cannot unpack ${SKILL} of ${commit}`);
    const skill = join(home, ".agents", SKILL);
    const bare = { PATH: process.env.PATH, HOME: home };
    await step(validate[0] ?? "", [...validate.slice(1), skill], bare);
    await new Promise<void>((listening) => server.listen(0, "127.0.0.1", listening));
    const { port } = server.address() as AddressInfo;
    const env = { ...bare, AO_RELEASE_BASE_URL: `http://127.0.0.1:${port}` };
    const orch = join(skill, "scripts", "orch");
    await step("sh", [orch, "install"], env);
    const native = { ...env, AO_ENGINE: "native", AO_NATIVE: "require" };
    const report = await step("sh", [orch, "--self-check"], native);
    const spoof = { ...native, AO_BUILD_ENGINE_VERSION: "spoof", AO_BUILD_SOURCE_TREE: "spoof" };
    const { schema, engine_version, source_tree } = JSON.parse(report) as Record<string, unknown>;
    const tree = expect.tree ?? source_tree;
    const valid = schema === 1 && engine_version === expect.version && source_tree === tree;
    if (!valid || (await step("sh", [orch, "--self-check"], spoof)) !== report)
      throw new Error(`--self-check of the installed engine reported ${report.trim()}`);
  } finally {
    server.close();
    rmSync(home, { recursive: true, force: true });
  }
}
