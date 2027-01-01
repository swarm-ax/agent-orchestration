import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";
import { buildHost } from "./host-shape/tree.ts";

const cli = new URL("../cli.ts", import.meta.url).pathname;

await test("land-check handles a GitHub hold only in ts before stage approval", () => {
  const dir = mkdtempSync(join(tmpdir(), "wire-land-check-"));
  try {
    const args = [
      "land-check",
      "--ref",
      "item-7",
      "--risk",
      "low",
      "--target",
      "github.com/maintainers/orchard#7",
      "--adapter",
      "github",
      "--operation",
      "merge",
      "--assets",
      "absent.yaml",
    ];
    const path = process.env.PATH ?? "";
    const box = join(dir, "box");
    const bin = join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "python3"), "#!/bin/sh\necho bridge-ran\n", { mode: 0o755 });
    mkdirSync(join(dir, "forge"));
    writeFileSync(join(dir, "forge", "gh"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const host = { cwd: join(box, "orchard"), home: join(box, "home") };
    const runEngine = (mode: string) => {
      buildHost(box, new Date().toISOString(), path);
      return spawnSync(process.execPath, [cli, ...args], {
        cwd: host.cwd,
        encoding: "utf8",
        input: "",
        timeout: PROCESS_HANG_TIMEOUT_MS,
        env: {
          HOME: host.home,
          LANG: "C.UTF-8",
          PYTHONDONTWRITEBYTECODE: "1",
          AO_ENGINE: mode,
          AO_ENGINE_SHADOW: "0",
          PATH: join(dir, "forge") + ":" + (mode === "python" ? path : bin + ":" + path),
        },
      });
    };
    const ts = runEngine("ts");
    const py = runEngine("python");
    assert.equal(ts.status, 3, ts.stderr);
    assert.deepEqual([ts.status, ts.stdout, ts.stderr], [py.status, py.stdout, py.stderr]);
    const hybrid = runEngine("hybrid");
    assert.equal(hybrid.stdout, "bridge-ran\n", hybrid.stderr);
    const folder = join(host.home, ".local/state/agent-orchestration/engine-calls");
    const calls = readdirSync(folder)
      .map((file) => readFileSync(join(folder, file), "utf8"))
      .join("");
    assert.ok(calls.includes('"defer":"stage not approved"'), calls);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
