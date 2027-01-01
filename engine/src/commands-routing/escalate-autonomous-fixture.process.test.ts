import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";
import { dispatchSliceA } from "../slice-router/entry.ts";
import { buildHost, guardDefer, observe, type Run } from "../slice-router/host-shape/tree.ts";

type Oracle = (extra: string[], omit: string[], prepare?: () => void) => Run;

export function fixture(t: TestContext): {
  box: string;
  ledger: string;
  run: (extra?: string[], omit?: string[]) => ReturnType<typeof dispatchSliceA>;
  observed: (extra: string[], omit: string[]) => Run;
  oracle: Oracle;
} {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "escalate-autonomous-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const box = join(dir, "box");
  const home = join(box, "home");
  const cwd = join(box, "orchard");
  writeFileSync(join(dir, "gh"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const path = `${dir}:${process.env.PATH ?? ""}`;
  const now = new Date().toISOString();
  const reset = () => buildHost(box, now, path);
  reset();
  const ledger = join(home, ".config/agent-orchestration/ledger.jsonl");
  const env = {
    HOME: home,
    TZ: process.env.TZ,
    PATH: path,
    T3CODE_THREAD_ID: "t-1",
    AO_LEDGER_CACHE: "0",
    AO_LEDGER_INDEX: "0",
    _AO_HANDED_OFF: "1",
    PYTHONDONTWRITEBYTECODE: "1",
  };
  const argsOf = (extra: string[] = [], omit: string[] = []) => {
    const argv = [
      "--role",
      "implementer",
      "--ref",
      "item-7",
      "--current",
      "codex:gpt-6-2-sol@medium",
      "--cause",
      "rework",
      "--complexity",
      "standard",
      "--risk",
      "low",
      "--available",
      "claude:claude-opus-5-5,codex:gpt-6-2-sol",
      "--run-id",
      "escalation-test",
      ...extra,
    ];
    for (const flag of omit) {
      const at = argv.indexOf(flag);
      if (at >= 0) argv.splice(at, 2);
    }
    return argv;
  };
  const invoke = (argv: string[]) =>
    guardDefer(["escalate", ...argv], () =>
      dispatchSliceA("escalate", argv, {
        cwd,
        route: {
          assets: { preferences: { runtime: { engine: "ts" } } },
          env,
          nativeAvailable: true,
          nodeAvailable: true,
        },
      }),
    );
  const run = (extra?: string[], omit?: string[]) => invoke(argsOf(extra, omit));
  const observed = (extra: string[], omit: string[]) => {
    const argv = argsOf(extra, omit);
    return observe(box, cwd, path, argv, () => {
      const result = invoke(argv);
      if (result.status !== "handled") throw new Error(JSON.stringify(result));
      return { code: result.exitCode, stdout: result.stdout, stderr: result.stderr };
    });
  };
  const oracle: Oracle = (extra, omit, prepare) => {
    reset();
    prepare?.();
    const argv = argsOf(extra, omit);
    const script = new URL("../../../skills/agent-orchestration/scripts/orch.py", import.meta.url);
    return observe(box, cwd, path, argv, () => {
      const result = spawnSync("python3", [script.pathname, "escalate", ...argv], {
        cwd,
        env,
        encoding: "utf8",
        timeout: PROCESS_HANG_TIMEOUT_MS,
      });
      if (result.error) throw result.error;
      return { code: result.status, stdout: result.stdout, stderr: result.stderr };
    });
  };
  return { box, ledger, run, observed, oracle };
}

export const follow =
  '; verify with orch.py dispatch-check --selection escalation-test --ref item-7 --resumed --observed "$DISPATCH_OBSERVATION"; continue and re-review after the change';
