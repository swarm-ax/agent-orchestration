import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";

export const TIMEOUT = 20_000;

export type Resource = "ledger" | "usage" | "plan" | "assets";

export function paths(root: string): Record<Resource | "planAssets", string> {
  return {
    ledger: join(root, "ledger.jsonl"),
    usage: join(root, "ledger.jsonl"),
    plan: join(root, "plans", "fixture.md"),
    assets: join(root, "assets.yaml"),
    planAssets: join(root, "config", "assets.yaml"),
  };
}

type FixtureContext = {
  cwd: string;
  home: string;
  repoRoot: string;
  assetsPath: string;
  env: Record<string, string>;
};

export function context(root: string): FixtureContext {
  return {
    cwd: root,
    home: root,
    repoRoot: root,
    assetsPath: paths(root).assets,
    env: { HOME: root, PATH: "", LC_ALL: "C.UTF-8", AO_HOST_ID: "fixture" },
  };
}

export function sandbox(t: TestContext): string {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "ao-recovery-boundaries-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

type WriterProcess = {
  next(): Promise<unknown>;
  release(): void;
  finish(): Promise<unknown>;
};

export function startWriter(
  t: TestContext,
  root: string,
  resource: Resource,
  writer: string,
): WriterProcess {
  const child = spawn(
    process.execPath,
    [
      fileURLToPath(new URL("./concurrency-recovery-writer.test.ts", import.meta.url)),
      resource,
      writer,
    ],
    {
      cwd: root,
      env: context(root).env,
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  const closed = once(child, "close");
  const lines = createInterface({ input: child.stdout });
  const messages = lines[Symbol.asyncIterator]();
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk;
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await closed;
    lines.close();
  });
  return {
    release(): void {
      child.stdin.end();
    },
    async next(): Promise<unknown> {
      const message = await messages.next();
      assert.equal(message.done, false, stderr || "writer closed without the expected message");
      return JSON.parse(message.value) as unknown;
    },
    async finish(): Promise<unknown> {
      const result = await this.next();
      assert.deepEqual(await closed, [0, null], stderr);
      return result;
    },
  };
}

export function assertHandled(result: unknown, output?: string): void {
  assert.ok(typeof result === "object" && result !== null, JSON.stringify(result));
  assert.partialDeepStrictEqual(
    result,
    {
      status: "handled",
      exitCode: 0,
      ...(output === undefined ? {} : { stdout: output }),
    },
    JSON.stringify(result),
  );
}
