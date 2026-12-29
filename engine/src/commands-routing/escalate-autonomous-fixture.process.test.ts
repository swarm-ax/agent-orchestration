import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";

import { dispatchSliceA } from "../slice-router/entry.ts";
import { buildHost, guardDefer } from "../slice-router/host-shape/tree.ts";

export function fixture(t: TestContext): {
  box: string;
  ledger: string;
  run: (extra?: string[], omit?: string[]) => ReturnType<typeof dispatchSliceA>;
} {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "escalate-autonomous-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const box = join(dir, "box");
  const home = join(box, "home");
  const cwd = join(box, "orchard");
  writeFileSync(join(dir, "gh"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const path = `${dir}:${process.env.PATH ?? ""}`;
  buildHost(box, new Date().toISOString(), path);
  const ledger = join(home, ".config/agent-orchestration/ledger.jsonl");
  const env = {
    HOME: home,
    TZ: process.env.TZ,
    PATH: path,
    T3CODE_THREAD_ID: "t-1",
    AO_LEDGER_CACHE: "0",
    AO_LEDGER_INDEX: "0",
    _AO_HANDED_OFF: "1",
  };
  const run = (extra: string[] = [], omit: string[] = []) => {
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
    return guardDefer(["escalate", ...argv], () =>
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
  };
  return { box, ledger, run };
}

export const follow =
  '; verify with orch.py dispatch-check --selection escalation-test --ref item-7 --resumed --observed "$DISPATCH_OBSERVATION"; continue and re-review after the change';
