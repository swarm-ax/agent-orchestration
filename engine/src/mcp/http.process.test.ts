import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { once } from "node:events";
import { appendFileSync, cpSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import test from "node:test";

import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

import { isolate } from "../../tooling/daemon-fixture.ts";
import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";
import { record } from "../contracts.ts";
import { runtimePath, socketPath } from "../daemon-checkout.ts";

interface Runtime {
  http_url: string;
  token: string;
}

async function runtime(child: ReturnType<ReturnType<typeof isolate>["start"]>): Promise<Runtime> {
  await once(child.stdout, "data", { signal: AbortSignal.timeout(PROCESS_HANG_TIMEOUT_MS) });
  return JSON.parse(readFileSync(runtimePath(socketPath()), "utf8")) as Runtime;
}

function post(
  data: Runtime,
  headers: Record<string, string>,
  body: unknown,
  raw?: Buffer,
): Promise<{ status: number | undefined }> {
  return new Promise((resolve, reject) => {
    const req = request(
      data.http_url,
      { method: "POST", headers: { "Content-Type": "application/json", ...headers }, agent: false },
      (res) => {
        res.resume();
        res.once("end", () => resolve({ status: res.statusCode }));
      },
    );
    req.once("error", reject);
    req.end(raw ?? JSON.stringify(body));
  });
}

const version = "2026-07-28";
const listing = {
  jsonrpc: "2.0",
  id: 1,
  method: "tools/list",
  params: { _meta: { "io.modelcontextprotocol/protocolVersion": version } },
};

await test("the SDK client lists and calls the four tools over stateless HTTP", async (t) => {
  const { start } = isolate(t);
  const data = await runtime(start("60", "0"));
  const client = new Client(
    { name: "conformance", version: "1" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );
  const transport = new StreamableHTTPClientTransport(new URL(data.http_url), {
    requestInit: { headers: { Authorization: "Bearer " + data.token } },
  });
  await client.connect(transport);
  const listed = await client.listTools();
  assert.deepEqual(listed.tools.map((tool) => tool.name).sort(), [
    "orch_batch",
    "orch_mutate",
    "orch_query",
    "orch_step",
  ]);
  assert.ok(JSON.stringify(listed.tools).length / 4 <= 1500);
  const called = await client.callTool({
    name: "orch_query",
    arguments: { op: "history", limit: 1 },
  });
  assert.ok(record(called.structuredContent));
  assert.equal(called.structuredContent.status, 0);
  await client.close();
});

await test("mismatched headers, missing bearer and foreign hosts are refused", async (t) => {
  const { start } = isolate(t);
  const data = await runtime(start("60", "0"));
  const auth = {
    Authorization: "Bearer " + data.token,
    "Mcp-Method": "tools/list",
    "MCP-Protocol-Version": version,
  };
  assert.equal((await post(data, auth, listing)).status, 200);
  assert.equal((await post(data, { ...auth, "Mcp-Method": "tools/call" }, listing)).status, 400);
  assert.equal((await post(data, { "Mcp-Method": "tools/list" }, listing)).status, 401);
  assert.equal((await post(data, { ...auth, Authorization: "Bearer nope" }, listing)).status, 401);
  assert.equal((await post(data, { ...auth, Origin: "http://evil.test" }, listing)).status, 403);
  assert.equal((await post(data, { ...auth, Host: "evil.test" }, listing)).status, 403);
  const bytes = Buffer.concat([
    Buffer.from('{"jsonrpc":"2.0","id":"'),
    Buffer.from([0xff]),
    Buffer.from(
      '","method":"tools/list","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"' +
        version +
        '"}}}',
    ),
  ]);
  assert.equal((await post(data, auth, listing, bytes)).status, 400);
});

await test("MCP HTTP handles oversized bodies, unknown topics, malformed JSON and retires on source edits", async (t) => {
  const { dir, start } = isolate(t);
  cpSync(
    "../skills/agent-orchestration/references",
    dir + "/skills/agent-orchestration/references",
    {
      recursive: true,
    },
  );
  const child = start("60", "0");
  const data = await runtime(child);
  const base = {
    Authorization: "Bearer " + data.token,
    "Mcp-Method": "tools/call",
    "Mcp-Name": "orch_query",
    "MCP-Protocol-Version": version,
  };
  const postBody = (headers: Record<string, string>, raw: string) =>
    new Promise<{ status: number | undefined; body: string }>((resolve, reject) => {
      const req = request(
        data.http_url,
        {
          method: "POST",
          headers: { "Content-Type": "application/json", ...headers },
          agent: false,
        },
        (res) => {
          let body = "";
          res.setEncoding("utf8").on("data", (c: string) => {
            body += c;
          });
          res.once("end", () => resolve({ status: res.statusCode, body }));
        },
      );
      req.once("error", reject);
      req.end(raw);
    });
  const callGuide = (topic: string) =>
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        _meta: { "io.modelcontextprotocol/protocolVersion": version },
        name: "orch_query",
        arguments: { op: "guide", topic },
      },
    });
  const unknown = await postBody(base, callGuide("nope"));
  assert.equal(unknown.status, 200);
  assert.ok(unknown.body.includes("action: pass topic as one of"));
  const bad = await postBody(base, "{nope");
  assert.equal(bad.status, 400);
  assert.ok(bad.body.includes("-32700"));
  const oversized = await postBody(base, " ".repeat(1024 * 1024 + 1));
  assert.equal(oversized.status, 413);
  const noAuth = await postBody(
    { "Mcp-Method": "tools/call", "Mcp-Name": "orch_query", "MCP-Protocol-Version": version },
    callGuide("quota-errors"),
  );
  assert.equal(noAuth.status, 401);

  const closed = once(child, "close", { signal: AbortSignal.timeout(PROCESS_HANG_TIMEOUT_MS) });
  appendFileSync(dir + "/engine/src/daemon.ts", "\n");
  await closed;
  assert.equal(child.exitCode, 0, child.errors);
  assert.ok(child.errors.includes("Source changed at "));
});

await test("a failing mcp/http.ts import does not stop daemon startup and answers HTTP 502", async (t) => {
  const { dir, start } = isolate(t);
  writeFileSync(dir + "/engine/src/mcp/http.ts", 'throw new Error("boom");\n');
  const child = start("60", "0");
  const data = await runtime(child);
  assert.equal(child.exitCode, null, child.errors);
  const reply = await post(
    data,
    {
      Authorization: "Bearer " + data.token,
      "Mcp-Method": "tools/list",
      "MCP-Protocol-Version": version,
    },
    listing,
  );
  assert.equal(reply.status, 502);
  assert.equal(child.exitCode, null, child.errors);
});

await test("a failing mcp/listen.ts import preserves 404 for stdio and 400 -32700 for invalid UTF-8", async (t) => {
  const sendRaw = (data: Runtime, raw: Buffer | string) =>
    new Promise<{ status: number | undefined; body: string }>((resolve, reject) => {
      const req = request(
        data.http_url,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer " + data.token,
            "Mcp-Method": "tools/list",
            "MCP-Protocol-Version": version,
          },
          agent: false,
        },
        (res) => {
          let body = "";
          res.setEncoding("utf8").on("data", (chunk: string) => {
            body += chunk;
          });
          res.once("end", () => resolve({ status: res.statusCode, body }));
        },
      );
      req.once("error", reject);
      req.end(raw);
    });

  // Case 1: AO_MCP_TRANSPORT=stdio returns 404 with the enable-HTTP instruction twice.
  await t.test("stdio transport returns 404 twice", async (st) => {
    const { dir, start } = isolate(st);
    writeFileSync(dir + "/engine/src/mcp/listen.ts", 'throw new Error("listen boom");\n');
    const prev = process.env.AO_MCP_TRANSPORT;
    process.env.AO_MCP_TRANSPORT = "stdio";
    st.after(() => {
      if (prev === undefined) delete process.env.AO_MCP_TRANSPORT;
      else process.env.AO_MCP_TRANSPORT = prev;
    });
    const data = await runtime(start("60", "0"));
    for (let i = 0; i < 2; i++) {
      const r = await sendRaw(data, JSON.stringify(listing));
      assert.equal(r.status, 404);
      assert.ok(r.body.includes("unset AO_MCP_TRANSPORT=stdio"), r.body);
    }
  });

  // Case 2: truncated UTF-8 body returns 400 -32700 twice.
  await t.test("truncated UTF-8 body returns 400 -32700 twice", async (st) => {
    const { dir, start } = isolate(st);
    writeFileSync(dir + "/engine/src/mcp/listen.ts", 'throw new Error("listen boom");\n');
    const data = await runtime(start("60", "0"));
    for (let i = 0; i < 2; i++) {
      const r = await sendRaw(data, Buffer.from([0xc3]));
      assert.equal(r.status, 400);
      assert.ok(r.body.includes("-32700"), r.body);
    }
  });
});

await test("a guide symlinked to a FIFO serves fresh content on each resources/read", async (t) => {
  const { execFileSync, spawn } = await import("node:child_process");
  const { dir, start } = isolate(t);
  const refs = dir + "/skills/agent-orchestration/references";
  cpSync("../skills/agent-orchestration/references", refs, { recursive: true });
  const fifo = dir + "/guide.fifo";
  execFileSync("mkfifo", [fifo]);
  symlinkSync(fifo, refs + "/fifo-live.md");
  const feed = (text: string) => {
    const writer = spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { openSync, writeSync, closeSync } from "node:fs"; const fd = openSync(${JSON.stringify(fifo)}, "w"); writeSync(fd, ${JSON.stringify(text)}); closeSync(fd);`,
      ],
      { stdio: "ignore" },
    );
    t.after(() => writer.kill());
  };
  const data = await runtime(start("60", "0"));
  const readOnce = () =>
    new Promise<{ status: number | undefined; body: string }>((resolve, reject) => {
      const req = request(
        data.http_url,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer " + data.token,
            "Mcp-Method": "resources/read",
            "Mcp-Name": "orch://guides/fifo-live",
            "MCP-Protocol-Version": version,
          },
          agent: false,
        },
        (res) => {
          let body = "";
          res.setEncoding("utf8").on("data", (chunk: string) => {
            body += chunk;
          });
          res.once("end", () => resolve({ status: res.statusCode, body }));
        },
      );
      req.once("error", reject);
      req.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "resources/read",
          params: {
            _meta: { "io.modelcontextprotocol/protocolVersion": version },
            uri: "orch://guides/fifo-live",
          },
        }),
      );
    });
  feed("first");
  const first = await readOnce();
  assert.equal(first.status, 200);
  assert.ok(first.body.includes('"text":"first"'), first.body);
  feed("second");
  const second = await readOnce();
  assert.equal(second.status, 200);
  assert.ok(second.body.includes('"text":"second"'), second.body);
});

await test("a regular guide edited via shared writable mmap serves the new text on the next resources/read", async (t) => {
  const { spawn } = await import("node:child_process");
  const { createInterface } = await import("node:readline");
  const { dir, start } = isolate(t);
  const refs = dir + "/skills/agent-orchestration/references";
  cpSync("../skills/agent-orchestration/references", refs, { recursive: true });
  const guide = refs + "/mmap-live.md";
  writeFileSync(guide, "00000");
  const writer = spawn(
    "python3",
    [
      "-u",
      "-c",
      'import mmap, sys\nwith open(sys.argv[1], "r+b") as f, mmap.mmap(f.fileno(), 0) as view:\n    view[:] = b"first"\n    print("ready")\n    for line in sys.stdin:\n        view[:] = line.strip().encode()\n        print("updated")\n',
      guide,
    ],
    { stdio: ["pipe", "pipe", "inherit"] },
  );
  t.after(() => {
    writer.stdin.end();
    writer.kill();
  });
  const lines = createInterface({ input: writer.stdout });
  assert.equal(
    (await once(lines, "line", { signal: AbortSignal.timeout(PROCESS_HANG_TIMEOUT_MS) }))[0],
    "ready",
  );
  const data = await runtime(start("60", "0"));
  const readOnce = () =>
    new Promise<{ status: number | undefined; body: string }>((resolve, reject) => {
      const req = request(
        data.http_url,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer " + data.token,
            "Mcp-Method": "resources/read",
            "Mcp-Name": "orch://guides/mmap-live",
            "MCP-Protocol-Version": version,
          },
          agent: false,
        },
        (res) => {
          let body = "";
          res.setEncoding("utf8").on("data", (chunk: string) => {
            body += chunk;
          });
          res.once("end", () => resolve({ status: res.statusCode, body }));
        },
      );
      req.once("error", reject);
      req.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "resources/read",
          params: {
            _meta: { "io.modelcontextprotocol/protocolVersion": version },
            uri: "orch://guides/mmap-live",
          },
        }),
      );
    });
  const first = await readOnce();
  assert.equal(first.status, 200);
  assert.ok(first.body.includes('"text":"first"'), first.body);
  const changed = once(lines, "line", { signal: AbortSignal.timeout(PROCESS_HANG_TIMEOUT_MS) });
  writer.stdin.write("later\n");
  assert.equal((await changed)[0], "updated");
  const second = await readOnce();
  assert.equal(second.status, 200);
  assert.ok(second.body.includes('"text":"later"'), second.body);
});
