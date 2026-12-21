import { loadAssets, preference } from "../../core/entry.ts";
import { deferNow, handled } from "../selection/types.ts";
import { parseArgs, type Spec } from "./argv.ts";
import { assetsFile, fromCwd, readIfPresent } from "./files.ts";
import { opsResult, words, type OpsCommandResult, type OpsContext } from "./result.ts";

const SPEC: Spec = {
  command: "usage",
  valued: words(
    "--from --run-id --role --input --sessions --since --plans-dir --model --estimate --quality --refresh-from --ledger --assets --catalog --now",
  ),
  switches: words("--refresh --skip-incomplete --full"),
  required: ["--from"],
  paths: words("--input --sessions --plans-dir --ledger --assets --catalog"),
  choices: {
    "--from": words("claude codex manual t3"),
    "--role": words("implementer reviewer orchestrator"),
  },
};
const HARNESS_ENV = ["AGENT_ORCHESTRATION_HARNESS", "T3CODE_THREAD_ID", "CODEX_THREAD_ID"];

export function runUsage(argv: readonly string[], ctx: OpsContext): OpsCommandResult {
  return opsResult(() => {
    const { flags, on } = parseArgs(SPEC, argv);
    if (on.has("--refresh") && flags.has("--refresh-from")) deferNow("exclusive refresh flags");
    if (HARNESS_ENV.some((name) => (ctx.env[name] ?? "").trim() !== ""))
      deferNow("harness overlay can change the preferences");
    const path = fromCwd(ctx.cwd, assetsFile(ctx, flags.get("--assets")));
    const load = loadAssets(path, (file) => {
      const text = readIfPresent(file, 1 << 20);
      return text === undefined ? undefined : Buffer.from(text);
    });
    if (!load.ok) return deferNow(load.message);
    if (load.assets.has("providers") || load.assets.has("harnesses"))
      return deferNow("provider layout overlays the preferences");
    if (preference(load.assets, "ledger.usage_enabled") === true)
      return deferNow("usage capture writes the ledger");
    return handled(0, ["ok: usage telemetry disabled (preferences.ledger.usage_enabled)"]);
  });
}
