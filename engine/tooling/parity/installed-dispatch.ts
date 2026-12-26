import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { scratchRoot } from "../scratch-root.ts";

const source = fileURLToPath(new URL("../../../", import.meta.url));
const picked = "2026-12-25T12:00:00+00:00";
const now = "2026-12-25T12:01:00+00:00";
const ref = "sample-cpu";
const selection = "fixture-receipt";
const worker = [
  "--ref",
  ref,
  "--selection",
  selection,
  "--worker-run",
  "worker-turn",
  "--now",
  now,
];
const forms = [
  [
    ...worker,
    "--provider",
    "codex",
    "--model",
    "gpt-6.2-sol",
    "--effort",
    "low",
    "--service-tier",
    "default",
    "--executed-model",
    "gpt-6.2-sol",
  ],
  ["--harness", "t3", ...worker],
  [
    "--harness",
    "t3",
    "--ref",
    ref,
    "--selection",
    selection,
    "--now",
    now,
    "--observed",
    "observed.json",
  ],
  ["--harness", "t3", ...worker, "--observed", "observed.json"],
];

function check(binary: string): void {
  const root = mkdtempSync(join(scratchRoot(), "installed-dispatch-"));
  try {
    const home = join(root, "home");
    const repo = join(root, "repo");
    const linked = join(root, "linked");
    const skill = join(root, "skill");
    const installed = join(root, "orch");
    const oracle = join(source, "skills/agent-orchestration/scripts/orch.py");
    const stub = join(skill, "scripts/orch.py");
    const assets = join(home, "assets.yaml");
    const ledger = join(home, "ledger.jsonl");
    mkdirSync(home);
    mkdirSync(repo);
    cpSync(join(source, "skills/agent-orchestration"), skill, { recursive: true });
    copyFileSync(binary, installed);
    writeFileSync(stub, "raise SystemExit(97)\n");
    writeFileSync(
      assets,
      "version: 1\nupdated: 2026-12-25T00:00:00+00:00\nproviders:\n" +
        "  - id: codex\n    policy: normal\n    status: ok\n    resets: weekly\n",
    );
    const env = {
      HOME: home,
      XDG_STATE_HOME: join(home, "state"),
      AGENT_ORCHESTRATION_ASSETS: assets,
      PATH: process.env.PATH ?? "",
      LANG: "C.UTF-8",
      TZ: "UTC",
      AO_OFFLINE: "1",
      AO_NO_DAEMON: "1",
      AO_ENGINE_RECORD: "0",
    };
    const call = (cwd: string, command: string[], native = false) => {
      const sandbox = [
        "--unshare-net",
        "--die-with-parent",
        "--ro-bind",
        "/",
        "/",
        "--bind",
        root,
        root,
        "--dev",
        "/dev",
        "--proc",
        "/proc",
        "--chdir",
        cwd,
      ];
      if (native) sandbox.push("--tmpfs", resolve(source));
      const result = spawnSync("bwrap", [...sandbox, "--", ...command], {
        env: native
          ? { ...env, AO_PYTHON_CLI: stub, _AO_RELEASED: "1" }
          : { ...env, AO_ENGINE: "python" },
        encoding: "utf8",
        timeout: 30_000,
      });
      assert.ifError(result.error);
      return { code: result.status, out: result.stdout, err: result.stderr };
    };
    const git = (...args: string[]) => {
      const result = call(repo, [
        "git",
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        ...args,
      ]);
      assert.equal(result.code, 0, result.err);
    };
    const python = (cwd: string, args: string[]) => call(cwd, ["python3", "-B", oracle, ...args]);
    git("init", "-q", "-b", "main", "--template=");
    git("commit", "--allow-empty", "-qm", "fixture");
    git("remote", "add", "origin", "https://github.com/example/demo.git");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    git("worktree", "add", "-q", "--detach", linked, "HEAD");
    const makeReceipt = python(repo, [
      "select",
      "--role",
      "implementer",
      "--complexity",
      "standard",
      "--risk",
      "low",
      "--available",
      "codex:gpt-6.2-sol",
      "--ref",
      ref,
      "--run-id",
      selection,
      "--now",
      picked,
    ]);
    assert.equal(makeReceipt.code, 0, makeReceipt.out + makeReceipt.err);
    const seed = readFileSync(ledger);
    const observation = JSON.stringify({
      structuredContent: {
        childRunId: "worker-turn",
        childThreadId: "fixture-worker",
        modelSelection: {
          providerInstanceId: "codex",
          model: "gpt-6.2-sol",
          options: [
            { id: "reasoningEffort", value: "low" },
            { id: "serviceTier", value: "default" },
          ],
        },
      },
    });
    for (const cwd of [repo, linked]) {
      writeFileSync(join(cwd, "observed.json"), observation);
      for (const form of forms) {
        const args = ["dispatch-check", ...form];
        writeFileSync(ledger, seed);
        const expected = python(cwd, args);
        assert.equal(expected.code, 0, expected.out + expected.err);
        writeFileSync(ledger, seed);
        const actual = call(cwd, [installed, ...args], true);
        assert.notEqual(actual.code, 97, "installed dispatch-check fell to Python");
        assert.deepEqual(actual, expected);
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const binary = process.argv[2];
assert.ok(binary !== undefined && binary !== "", "usage: installed-dispatch.ts <native binary>");
check(resolve(binary));
