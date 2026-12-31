// `retro-check --file GROUP`: decides before the first write and again under the retro lock,
// writing at most one `filing` row.
import { flagText, literalRepo, parseArgs, type ArgsSpec } from "../../commands-retro/argv.ts";
import {
  deferNow,
  guarded,
  handled,
  refuse,
  type RetroCommandResult,
  type RetroEnv,
  orchWords,
} from "../../commands-retro/types.ts";
import { ledgerAt, stampOf } from "../ledger/common.ts";
import { failureAssets } from "../ledger/log-assets.ts";
import { prepareRetroWrite, withRetroLock } from "./dispatch.ts";
import { decide, readState, type Ask } from "./filing-decide.ts";
import { dispatchIdentity, type Row } from "./ledger.ts";
import { locate } from "./locate.ts";

const SPEC: ArgsSpec = {
  command: "retro-check",
  usageTail: " (scale: --full --help)",
  valued: {
    "--repo": null,
    "--file": null,
    "--claim": null,
    "--rows": null,
    "--severity": ["P0", "P1", "P2", "P3"],
    "--issue": null,
    "--closed-issue": null,
    "--assets": null,
    "--ledger": null,
    "--now": null,
  },
  switches: ["--release"],
  required: ["--repo"],
  exclusive: [["--rows", "--issue", "--release"]],
  repeat: ["--closed-issue"],
};

/** The row as `_append_ledger` stores it. */
function decorated(repo: string, row: Row): Row {
  return Object.hasOwn(row, "ref_identity") || row.component === "skill:agent-orchestration"
    ? row
    : { ...row, ref_identity: dispatchIdentity(repo, String(row.ref)) };
}

function run(argv: readonly string[], env: RetroEnv): RetroCommandResult {
  const { flags, repeated } = parseArgs(SPEC, argv, literalRepo);
  const vars = env.env ?? {};
  const request = {
    rawRepo: flagText(flags, "--repo") ?? "",
    file: flagText(flags, "--file") ?? deferNow("not a filing"),
    claim: flagText(flags, "--claim"),
    rows: flagText(flags, "--rows"),
    severity: flagText(flags, "--severity"),
    issue: flagText(flags, "--issue"),
    release: flags.has("--release"),
    orch: orchWords(env),
    closed: repeated.get("--closed-issue") ?? [],
    kept: ["--assets", "--ledger", "--now"].flatMap((name) => {
      const value = flagText(flags, name);
      return value === undefined ? [] : [name, value];
    }),
  };
  if (request.severity !== undefined && (request.issue !== undefined || request.release))
    refuse("use --severity when reserving a new --file GROUP");
  const at = locate(flags, env);
  const { repo } = at;
  const ask: Ask = { ...request, repo };
  const assets = failureAssets(env.cwd, at.env.assetsPath, vars, undefined);
  const ledger = ledgerAt(assets, at.ledger).real;
  const ts = stampOf(flags, { ...at.env, env: vars, skillVersion: env.skillVersion ?? "" });
  const now = Date.parse(ts) * 1000;
  const decided = () => decide(readState(ledger, repo), ask, ts, now);
  // Anything that needs Python or the writer is found before the lock is created.
  decided();
  const write = prepareRetroWrite(at.env, ledger);
  return withRetroLock(at.env, ledger, () => {
    const { code, line, row } = decided();
    if (row !== undefined) {
      try {
        write(decorated(repo, row));
      } catch {
        return handled(1, ["action: restore access to the retro ledger and rerun retro-check"]);
      }
    }
    return handled(code, [line]);
  });
}

export const runFiling = (argv: readonly string[], env: RetroEnv): RetroCommandResult =>
  guarded(() => run(argv, env));
