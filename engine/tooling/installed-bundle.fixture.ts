// Installs the Node bundle with the real launcher, away from the checkout (#3379).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmodSync, cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { bundleSource } from "./build-node-bundle.ts";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const engineRoot = join(repoRoot, "engine");
const sourceHash = "a".repeat(64);
const hosts: Record<string, string> = {
  "linux-x64": "linux-x64-musl",
  "linux-arm64": "linux-arm64-musl",
  "darwin-arm64": "darwin-arm64",
};
const host = hosts[`${process.platform}-${process.arch}`] ?? "unsupported";
export const sha256 = (data: string | Uint8Array): string =>
  createHash("sha256").update(data).digest("hex");

type Run = { status: number | null; stdout: string; stderr: string };

export async function run(
  script: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  input = "",
): Promise<Run> {
  const child = spawn("sh", [script, ...args], { env, cwd: env.HOME, timeout: 60_000 });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (text: string) => (stdout += text));
  child.stderr.setEncoding("utf8").on("data", (text: string) => (stderr += text));
  child.stdin.on("error", () => undefined);
  child.stdin.end(input);
  const [status] = (await once(child, "close")) as [number | null];
  return { status, stdout, stderr };
}

// The other stamp `resolveBuildStamp` gives: a tree, and the version that SKILL.md carries. The
// launcher accepts only a source hash, so this bundle is started directly.
export function versionedBundle(sourceTree: string): Promise<string> {
  const skill = join(repoRoot, "skills", "agent-orchestration", "SKILL.md");
  const engineVersion = /version: "([^"]+)"/u.exec(readFileSync(skill, "utf8"))?.[1];
  assert.ok(engineVersion !== undefined);
  return bundleSource(engineRoot, { engineVersion, sourceTree });
}

// A signed install with the signature check and the release host replaced by local ones.
export async function install(root: string): Promise<{ orch: string; env: NodeJS.ProcessEnv }> {
  const skill = join(root, "skill");
  cpSync(join(repoRoot, "skills", "agent-orchestration"), skill, { recursive: true });
  const bundle = await bundleSource(engineRoot, { sourceHash });
  const native = `#!/bin/sh\nprintf '{"source_hash":"${sourceHash}"}\\n'\n`;
  const assets = new Map([
    [`/engine-src-${sourceHash}/agent-orchestration-${host}`, native],
    [`/engine-src-${sourceHash}/agent-orchestration-node.mjs`, bundle],
  ]);
  const rows = (
    [
      [host, native],
      ["node-bundle", bundle],
    ] as const
  )
    .map(([target, text]) =>
      ["0.0.1", target, sha256(text), sourceHash, Buffer.byteLength(text)].join(" "),
    )
    .join("\n");
  writeFileSync(
    join(skill, "scripts", "engine-resolver.mjs"),
    `process.stdout.write(${JSON.stringify(rows + "\n")});\n`,
  );

  const dirs = ["home", "cache", "state", "run"].map((name) => join(root, name));
  for (const dir of dirs) mkdirSync(dir, { mode: 0o700 });
  const [HOME, XDG_CACHE_HOME, XDG_STATE_HOME, XDG_RUNTIME_DIR] = dirs;
  const server = createServer((request, response) => {
    const body = assets.get(request.url ?? "");
    response.writeHead(body === undefined ? 404 : 200).end(body);
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME,
    XDG_CACHE_HOME,
    XDG_STATE_HOME,
    XDG_RUNTIME_DIR,
    AO_ENGINE: "hybrid",
    AO_NODE: process.execPath,
    AO_RELEASE_BASE_URL: `http://127.0.0.1:${address.port}`,
  };
  const orch = join(skill, "scripts", "orch");
  chmodSync(orch, 0o755);
  try {
    const installed = await run(orch, ["install"], env);
    assert.equal(installed.status, 0, installed.stderr);
  } finally {
    server.close();
  }
  return { orch, env };
}
