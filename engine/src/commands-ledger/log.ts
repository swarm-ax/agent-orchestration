import { helpText } from "../commands/shared/help.ts";
import { usageBeforeConfig } from "../commands/shared/usage-order.ts";
import { parseFlags, text, type Spec } from "./argv.ts";
import { isMissingPath } from "./sandbox.ts";
import {
  deferNow,
  guarded,
  handled,
  refuse,
  type LedgerCommandResult,
  type LedgerEnv,
} from "./types.ts";

const LOG: Spec = {
  command: "log",
  valued: {
    "--event": ["select", "complete", "friction", "retro", "revert"],
    "--ref": null,
    "--note": null,
    "--repo": null,
    "--repo-dir": null,
    "--role": ["implementer", "reviewer", "orchestrator"],
  },
  switches: ["--handback"],
  required: [],
};

/** The flags each non-attempt event needs before it writes anything. */
const NEEDS: Readonly<Record<string, readonly string[]>> = {
  friction: ["ref", "note"],
  retro: ["repo"],
  revert: ["ref"],
};

/**
 * `orch.py log`: only the refusals that precede every ledger, assets and git access. Anything
 * that would append a row, derive a repository name or read the ledger defers (the native write
 * path is a later slice).
 */
export function runLog(argv: readonly string[], env: LedgerEnv): LedgerCommandResult {
  const help = helpText("log", argv, env.env);
  if (help !== undefined) return { status: "handled", exitCode: 0, stdout: help, stderr: "" };
  if (argv.includes("--full") && (argv.includes("--help") || argv.includes("-h"))) {
    const pre = usageBeforeConfig(
      "log",
      argv,
      env.env ?? {},
      env.cwd,
      env.assetsPath,
      undefined,
      true,
    );
    if (pre !== undefined) return pre;
  }
  return guarded(() => {
    const flags = parseFlags(LOG, argv);
    const event = text(flags, "--event") || "select";
    if (flags.has("--repo-dir") && event !== "friction") {
      if (!isMissingPath(env, text(flags, "--repo-dir")))
        deferNow("checkout present or unreadable");
      refuse("pass an existing checkout with --repo-dir");
    }
    const missing = (NEEDS[event] ?? []).filter((name) => text(flags, "--" + name).trim() === "");
    if (missing.length > 0) {
      const list = missing.map((name) => "--" + name).join(", ");
      return handled(1, [
        `error: ${event} requires ${list}`,
        `action: rerun log --event ${event} with ${list}`,
      ]);
    }
    if (flags.has("--handback") && (event === "select" || event === "complete"))
      refuse("use --handback with --role orchestrator, --ref and --outcome");
    return deferNow("logging reads or writes the ledger");
  });
}
