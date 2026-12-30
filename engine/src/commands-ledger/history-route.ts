import { flagStamp } from "../commands/ledger/clock.ts";
import { boundedCount, parseFlags, plainRef, text, type Spec } from "./argv.ts";
import { historyBy } from "./history-by.ts";
import { calibrationView } from "./history-calibration.ts";
import { compareView } from "./history-compare.ts";
import { pacingHistory } from "./history-pacing.ts";
import { runHistory } from "./history.ts";
import { deferNow, guarded, type LedgerCommandResult, type LedgerEnv } from "./types.ts";

const BY: Spec = {
  command: "history",
  valued: {
    "--role": ["implementer", "reviewer", "orchestrator", "unknown"],
    "--by": null,
    "--ref": null,
    "--last": null,
    "--now": null,
  },
  switches: ["--full"],
  required: [],
};

export function routeHistory(argv: readonly string[], env: LedgerEnv): LedgerCommandResult {
  const has = (flag: string): boolean => argv.some((arg) => arg.split("=", 1)[0] === flag);
  if (has("--compare")) return guarded(() => compareView(argv, env));
  if (has("--calibration"))
    return guarded(() => calibrationView(argv, env), "calibration input needs Python");
  if (has("--pacing")) return guarded(() => pacingHistory(argv, env));
  if (!argv.includes("--usage") && has("--by")) {
    return guarded(() => {
      const flags = parseFlags(BY, argv);
      const ref = text(flags, "--ref");
      if (ref !== "" && !plainRef.test(ref)) deferNow("ref needs the cleaning rules");
      if (flags.has("--last") && !boundedCount(text(flags, "--last"))) deferNow("integer text");
      if (flags.has("--now")) flagStamp(text(flags, "--now"));
      const ignored = [
        ...(ref === "" ? [] : ["--ref"]),
        ...(flags.has("--last") ? ["--last"] : []),
      ];
      return historyBy(env, {
        by: text(flags, "--by"),
        role: text(flags, "--role"),
        full: flags.has("--full"),
        ignored,
      });
    }, "grouping needs Python");
  }
  return runHistory(argv, env);
}
