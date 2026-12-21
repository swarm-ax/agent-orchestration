import assert from "node:assert/strict";
import process from "node:process";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { Client as ModernClient } from "@modelcontextprotocol/client";
import { StdioClientTransport as ModernTransport } from "@modelcontextprotocol/client/stdio";
import { Client as LegacyClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport as LegacyTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { record } from "../contracts.ts";

const entry = fileURLToPath(new URL("./entry.ts", import.meta.url));
const repository = fileURLToPath(new URL("../../..", import.meta.url));
const parameters = {
  command: process.execPath,
  args: [...process.execArgv, entry],
  cwd: repository,
  env: { ...(process.env as Record<string, string>), AO_NO_DAEMON: "1" },
};

interface Probe {
  version: string | undefined;
  names: string[];
  guide: string;
  resource: string;
  close: () => Promise<void>;
}

function textOf(content: unknown): string {
  assert.ok(Array.isArray(content));
  const first: unknown = content[0];
  assert.ok(record(first) && typeof first.text === "string");
  return first.text;
}

function stdoutOf(structured: unknown): string {
  assert.ok(record(structured) && typeof structured.stdout === "string");
  return structured.stdout;
}

async function legacy(): Promise<Probe> {
  const client = new LegacyClient({ name: "conformance", version: "1" });
  await client.connect(new LegacyTransport(parameters));
  const listed = await client.listTools();
  const called = await client.callTool({
    name: "orch_query",
    arguments: { op: "guide", topic: "escalation" },
  });
  assert.ok(record(called.structuredContent));
  const read = await client.readResource({ uri: "orch://guides/escalation" });
  return {
    version: client.getServerVersion()?.version,
    names: listed.tools.map((tool) => tool.name),
    guide: stdoutOf(called.structuredContent),
    resource: textOf(read.contents),
    close: () => client.close(),
  };
}

async function modern(
  mode: "auto" | { pin: string },
): Promise<Probe & { negotiated: string | undefined }> {
  const client = new ModernClient(
    { name: "conformance", version: "1" },
    { versionNegotiation: { mode } },
  );
  await client.connect(new ModernTransport(parameters));
  const listed = await client.listTools();
  const called = await client.callTool({
    name: "orch_query",
    arguments: { op: "guide", topic: "escalation" },
  });
  assert.ok(record(called.structuredContent));
  const read = await client.readResource({ uri: "orch://guides/escalation" });
  return {
    version: client.getServerVersion()?.version,
    negotiated: client.getNegotiatedProtocolVersion(),
    names: listed.tools.map((tool) => tool.name),
    guide: stdoutOf(called.structuredContent),
    resource: textOf(read.contents),
    close: () => client.close(),
  };
}

await test("the 2025-11-25 SDK client lists, calls and reads without schema errors", async () => {
  const probe = await legacy();
  try {
    assert.deepEqual(probe.names.toSorted(), [
      "orch_batch",
      "orch_mutate",
      "orch_query",
      "orch_step",
    ]);
    assert.ok(probe.guide.startsWith("# Quality escalation"));
    assert.equal(probe.guide, probe.resource);
  } finally {
    await probe.close();
  }
});

for (const mode of ["auto", { pin: "2026-07-28" }] as const)
  await test(`the 2026-07-28 SDK client negotiates the stateless protocol (${JSON.stringify(mode)})`, async () => {
    const probe = await modern(mode);
    try {
      assert.equal(probe.negotiated, "2026-07-28");
      assert.deepEqual(probe.names.toSorted(), [
        "orch_batch",
        "orch_mutate",
        "orch_query",
        "orch_step",
      ]);
      assert.ok(probe.guide.startsWith("# Quality escalation"));
      assert.equal(probe.guide, probe.resource);
    } finally {
      await probe.close();
    }
  });
