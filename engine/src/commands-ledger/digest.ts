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

const DIGEST: Spec = {
  command: "digest",
  valued: {
    "--from": ["codex", "t3"],
    "--input": null,
    "--state-db": null,
    "--run-id": null,
  },
  switches: [],
  required: ["--from"],
};

/**
 * `orch.py digest`: the source-flag refusal and a source file that does not exist. Reading a
 * rollout or state database defers; the oracle hands it to the receipt engine.
 */
export function runDigest(argv: readonly string[], env: LedgerEnv): LedgerCommandResult {
  return guarded(() => {
    const flags = parseFlags(DIGEST, argv);
    const input = text(flags, "--input");
    const run = text(flags, "--run-id");
    const db = text(flags, "--state-db");
    const codex = text(flags, "--from") === "codex";
    if (codex ? input === "" || run !== "" || db !== "" : run === "" || input !== "")
      refuse(
        "run digest --from codex --input FILE or digest --from t3 --run-id ID [--state-db FILE]",
      );
    const source = codex ? input : db;
    if (source === "" || !isMissingPath(env, source))
      deferNow("source present, unreadable or defaulted");
    return handled(1, [
      "action: use a prepared checkout and a readable terminal report source, or ask the child for its orch-receipt block",
    ]);
  });
}
