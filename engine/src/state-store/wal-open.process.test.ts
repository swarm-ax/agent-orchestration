import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";
import { openCatalog } from "../plan-catalog/database.ts";
import { openStateStore } from "./store.ts";

const worker = `
import { readSync, writeSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { openCatalog } from ${JSON.stringify(new URL("../plan-catalog/database.ts", import.meta.url).href)};
import { openStateStore } from ${JSON.stringify(new URL("./store.ts", import.meta.url).href)};

const [kind, path, root] = process.argv.slice(1);
const exec = DatabaseSync.prototype.exec;
let ready = false;
DatabaseSync.prototype.exec = function (sql) {
  if (!ready && sql.startsWith("PRAGMA journal_mode=WAL")) {
    ready = true;
    writeSync(1, "ready");
    if (readSync(0, Buffer.alloc(1)) !== 1) throw new Error("Barrier closed");
  }
  return exec.call(this, sql);
};
try {
  const store = kind === "state store" ? openStateStore(path) : openCatalog(path, root, 5000);
  store.close();
} catch (error) {
  console.error("ERR(" + error.errcode + "): " + error);
  process.exitCode = 1;
}
`;

function tempDir(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), "wal-open-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

async function openConcurrently(kind: string, path: string, root: string): Promise<string[]> {
  const workers = Array.from({ length: 4 }, () => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", worker, kind, path, root], {
      stdio: ["pipe", "pipe", "pipe"],
      timeout: PROCESS_HANG_TIMEOUT_MS,
      killSignal: "SIGKILL",
    });
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (data: string) => (stderr += data));
    const ready = new Promise<void>((resolve) => {
      child.stdout.once("data", () => resolve());
      child.once("close", () => resolve());
      child.once("error", (error) => (stderr += String(error)));
    });
    const result = new Promise<string>((resolve) => {
      child.once("close", (code, signal) => {
        resolve(code === 0 ? "OK" : `exit ${code ?? signal}: ${stderr.trim()}`);
      });
    });
    child.stdin.on("error", (error) => (stderr += String(error)));
    return { child, ready, result };
  });
  await Promise.all(workers.map(({ ready }) => ready));
  for (const { child } of workers) child.stdin.end("1");
  return Promise.all(workers.map(({ result }) => result));
}

for (const kind of ["state store", "plan catalog"] as const) {
  void test(`four ${kind} processes open the same 0-byte database in WAL mode`, async (t) => {
    const root = tempDir(t);
    const failures: string[] = [];
    const rounds = 10;
    for (let round = 0; round < rounds; round++) {
      const path = join(root, `${round}.sqlite`);
      writeFileSync(path, "", { mode: 0o600 });
      const results = await openConcurrently(kind, path, root);
      if (results.some((result) => result !== "OK")) failures.push(results.join(" | "));
    }
    assert.equal(
      failures.length,
      0,
      `${failures.length}/${rounds} rounds failed\n${failures.join("\n")}`,
    );
  });

  for (const code of [5, 6, 10]) {
    void test(`${kind} handles SQLite error ${code} during the WAL transition`, (t) => {
      const root = tempDir(t);
      const path = join(root, "state.sqlite");
      const error = Object.assign(new Error("injected journal transition failure"), {
        errcode: code,
      });
      const exec = Object.getOwnPropertyDescriptor(DatabaseSync.prototype, "exec")
        ?.value as DatabaseSync["exec"];
      const attempts: DatabaseSync[] = [];
      t.mock.method(DatabaseSync.prototype, "exec", function (this: DatabaseSync, sql: string) {
        if (sql.startsWith("PRAGMA journal_mode=WAL")) {
          attempts.push(this);
          if (attempts.length === 1) throw error;
          assert.equal(attempts[0]?.isOpen, false);
        }
        return exec.call(this, sql);
      });

      const open = () =>
        kind === "state store" ? openStateStore(path) : openCatalog(path, root, 5000);
      if (code === 10) {
        assert.throws(
          () => open().close(),
          (thrown) => thrown === error,
        );
        assert.equal(attempts.length, 1);
      } else {
        open().close();
        assert.equal(attempts.length, 2);
        assert.notEqual(attempts[0], attempts[1]);
      }
      for (const attempt of attempts) assert.equal(attempt.isOpen, false);
    });
  }
}
