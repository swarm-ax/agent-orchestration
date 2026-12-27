import { parseFlags, text, type Spec } from "./argv.ts";
import { historyBy } from "./history-by.ts";
import { calibrationView } from "./history-calibration.ts";
import { compareView } from "./history-compare.ts";
import { pacingHistory } from "./history-pacing.ts";
import { runHistory } from "./history.ts";
import { deferNow, guarded, type LedgerCommandResult, type LedgerEnv } from "./types.ts";

const BY: Spec = {
  command: "history",
  valued: { "--role": ["implementer"], "--by": ["model,effort"] },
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
      if (text(flags, "--role") !== "implementer" || text(flags, "--by") !== "model,effort")
        deferNow("flag needs argparse");
      return historyBy(env, flags.has("--full"));
    }, "grouping needs Python");
  }
  return runHistory(argv, env);
}
