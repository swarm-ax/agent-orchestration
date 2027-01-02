import assert from "node:assert/strict";
import { once } from "node:events";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import process from "node:process";
import test, { type TestContext } from "node:test";

import { isolate } from "../tooling/daemon-fixture.ts";
import { PROCESS_HANG_TIMEOUT_MS } from "../tooling/process-timeout.fixture.ts";
import { socketPath } from "./daemon-client.ts";
import { interpreter, interpreterId } from "./daemon-path.ts";

type State = "on" | "off" | "ilegible";
type Change = "sin cambio" | "on->off" | "off->on" | "lectura que falla";
type AssetsRoute = "absoluta" | "relativa+cwd";
type Shape = "suelta" | "lote" | "notificacion";
type Verdict = "BARRIER" | "NO_BARRIER" | "FAIL_CLOSED";

type Reply = {
  id?: unknown;
  result?: { status: number };
  error?: { code: number; message: string };
};

const hook = `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const dir = process.env.AO_TEST_DIR, sync = fs.fsyncSync, open = fs.openSync;
fs.openSync = (p, ...rest) => {
  if (String(p) === dir + "/assets.yaml" && fs.existsSync(dir + "/assets-eio")) {
    fs.rmSync(dir + "/assets-eio", { force: true });
    throw Object.assign(new Error("EIO"), { code: "EIO" });
  }
  return open(p, ...rest);
};
fs.fsyncSync = (fd) => {
  const info = fs.fstatSync(fd);
  const idemDir = fs.statSync(dir + "/.idempotency", { throwIfNoEntry: false });
  if (info.ino === idemDir?.ino) fs.appendFileSync(dir + "/synced", "dir\\n");
  else if (info.isFile() && fs.existsSync(dir + "/.idempotency")) {
    for (const name of fs.readdirSync(dir + "/.idempotency")) {
      if (!name.endsWith(".json")) continue;
      const st = fs.statSync(dir + "/.idempotency/" + name, { throwIfNoEntry: false });
      if (st?.ino === info.ino) {
        fs.appendFileSync(dir + "/synced", "receipt:" + name + "\\n");
        break;
      }
    }
  }
  return sync(fd);
};
syncBuiltinESMExports();`;

const friction = "--event friction --ref demo --note note --repo orchard".split(" ");
let seq = 0;

function writeAssets(dir: string, state: State): void {
  if (state === "ilegible") writeFileSync(dir + "/assets.yaml", "- a\n");
  else
    writeFileSync(
      dir + "/assets.yaml",
      `preferences:\n  daemon:\n    mode: on\n    durability: ${state}\n# seq ${++seq}\n`,
    );
}

function expectedVerdict(clientState: State, daemonState: State, change: Change): Verdict {
  if (clientState === "ilegible" || change === "lectura que falla") return "FAIL_CLOSED";
  if (daemonState === "on" || clientState === "on" || change === "off->on") return "BARRIER";
  return "NO_BARRIER";
}

async function sendCell(
  dir: string,
  sub: string,
  identity: Record<string, string>,
  clientState: State,
  change: Change,
  route: AssetsRoute,
  shape: Shape,
  key: string,
): Promise<string> {
  const baseEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) baseEnv[k] = v;
  const env =
    route === "relativa+cwd"
      ? { ...baseEnv, AGENT_ORCHESTRATION_ASSETS: "assets.yaml" }
      : { ...baseEnv, AGENT_ORCHESTRATION_ASSETS: dir + "/assets.yaml" };
  const hello = {
    jsonrpc: "2.0",
    id: 0,
    method: "daemon.hello",
    ...identity,
    cwd: dir,
    python: interpreterId(interpreter()),
    context: { env, umask: 0o22 },
    assets: dir + "/assets.yaml",
    durable: clientState === "ilegible" ? "error" : clientState,
    ...(clientState === "ilegible"
      ? { durable_error: dir + "/assets.yaml: expected mapping" }
      : {}),
  };
  const item = {
    jsonrpc: "2.0",
    ...(shape === "notificacion" ? {} : { id: 7 }),
    method: "mutate",
    params: {
      command: "log",
      argv: [...friction, "--idempotency-key=" + key],
    },
    ...(route === "relativa+cwd" ? { cwd: sub } : {}),
  };
  const payload = shape === "lote" ? [item] : item;
  const socket = createConnection(socketPath());
  try {
    let buf = "";
    const lines: string[] = [];
    const nextLine = async () => {
      while (lines.length === 0) {
        const [chunk] = (await once(socket, "data", {
          signal: AbortSignal.timeout(PROCESS_HANG_TIMEOUT_MS),
        })) as [Buffer];
        buf += chunk.toString("utf8");
        const parts = buf.split("\n");
        buf = parts.pop() ?? "";
        lines.push(...parts);
      }
      return lines.shift() ?? "";
    };
    socket.write(JSON.stringify(hello) + "\n");
    const ack = await nextLine();
    assert.ok(ack.includes('"result"'), `hello failed: ${ack}`);

    if (change === "on->off") writeAssets(dir, "off");
    else if (change === "off->on") writeAssets(dir, "on");
    else if (change === "lectura que falla") {
      writeAssets(dir, clientState === "on" ? "on" : "off");
      writeFileSync(dir + "/assets-eio", "");
    }

    socket.write(JSON.stringify(payload) + "\n");
    return await nextLine();
  } finally {
    socket.destroy();
  }
}

async function runDaemonMatrix(t: TestContext, daemonState: State): Promise<void> {
  const { dir, start } = isolate(t);
  cpSync("contracts", dir + "/engine/contracts", { recursive: true });
  const sub = dir + "/sub";
  mkdirSync(sub);
  writeAssets(dir, daemonState);
  process.env.AO_ALLOW_PYTHON = "0";
  process.env.AO_TEST_DIR = dir;
  process.env.NODE_OPTIONS = "--import=data:text/javascript," + encodeURIComponent(hook);
  const child = start();
  await once(child.stdout, "data", { signal: AbortSignal.timeout(PROCESS_HANG_TIMEOUT_MS) });
  const checkout = (await import(
    dir + "/engine/src/daemon-checkout.ts"
  )) as typeof import("./daemon-checkout.ts");
  const identity = {
    engine_version: checkout.engineVersion,
    engine_id: checkout.engineId,
    scripts_id: checkout.scriptsId,
    engine_root: checkout.engineRoot,
  };
  const rowCount = () =>
    existsSync(dir + "/ledger.jsonl")
      ? readFileSync(dir + "/ledger.jsonl", "utf8")
          .trim()
          .split("\n")
          .filter(Boolean).length
      : 0;

  let index = 0;
  for (const clientState of ["on", "off", "ilegible"] as const) {
    for (const change of ["sin cambio", "on->off", "off->on", "lectura que falla"] as const) {
      for (const route of ["absoluta", "relativa+cwd"] as const) {
        for (const shape of ["suelta", "lote", "notificacion"] as const) {
          const label = `daemon=${daemonState} client=${clientState} change=${change} route=${route} shape=${shape}`;
          const verdict = expectedVerdict(clientState, daemonState, change);
          writeAssets(dir, clientState);
          rmSync(dir + "/synced", { force: true });
          rmSync(dir + "/assets-eio", { force: true });
          const beforeRows = rowCount();
          const raw = await sendCell(
            dir,
            sub,
            identity,
            clientState,
            change,
            route,
            shape,
            `cell-${daemonState}-${++index}`,
          );
          const syncs = existsSync(dir + "/synced") ? readFileSync(dir + "/synced", "utf8") : "";
          if (verdict === "FAIL_CLOSED") {
            assert.equal(rowCount(), beforeRows, `${label}: wrote row on fail-closed`);
            assert.equal(syncs, "", `${label}: unexpected sync on fail-closed`);
            if (shape === "notificacion") {
              assert.equal(raw, "", `${label}: notification must be silent`);
            } else {
              const parsed = JSON.parse(raw) as Reply | Reply[];
              const reply = Array.isArray(parsed) ? parsed[0] : parsed;
              assert.equal(reply?.error?.code, -32000, `${label}: ${raw}`);
              assert.ok(reply.error.message.includes("action:"), `${label}: ${raw}`);
            }
          } else {
            assert.equal(rowCount(), beforeRows + 1, `${label}: expected 1 new row, raw=${raw}`);
            if (shape === "notificacion") {
              assert.equal(raw, "", `${label}: notification must be silent`);
            } else {
              const parsed = JSON.parse(raw) as Reply | Reply[];
              const reply = Array.isArray(parsed) ? parsed[0] : parsed;
              assert.equal(reply?.result?.status, 0, `${label}: ${raw}`);
            }
            if (verdict === "BARRIER") {
              assert.ok(syncs.includes("receipt:"), `${label}: missing receipt fsync (${syncs})`);
              assert.ok(syncs.includes("dir\n"), `${label}: missing dir fsync (${syncs})`);
            } else {
              assert.equal(syncs, "", `${label}: unexpected durable sync (${syncs})`);
            }
          }
        }
      }
    }
  }
}

for (const daemonState of ["on", "off", "ilegible"] as const) {
  await test(`closed durability matrix (72 cells): daemon=${daemonState}`, async (t) => {
    await runDaemonMatrix(t, daemonState);
  });
}
