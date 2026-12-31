// `_dispatch_expected` without a receipt: the settings of `--expected`, or of the row it names.
import { isDict, type PyJson } from "../commands/landing/forge/py-json.ts";
import { contextMismatch } from "./expected-context.ts";
import { expectedProblem, unreadableReceipt } from "./expected-refusal.ts";
import { inputJson } from "./observed-input.ts";
import { setting } from "./observed-payload.ts";
import { isAscii, isProviderModelEffort, serviceTiers } from "./pycompat.ts";
import { deferNow, type DispatchEnv, flagValue, type readArgs } from "./result.ts";

type Args = ReturnType<typeof readArgs>;
type Settings = { rung: string; service_tier: string; candidates?: PyJson | undefined } & Record<
  "role" | "complexity" | "risk",
  string | undefined
>;

const fields = ["role", "complexity", "risk"] as const;

function chosen(
  args: Args,
  selection: PyJson | undefined,
  tier: PyJson | undefined,
  recorded: Record<string, PyJson | undefined>,
): Settings | { problem: string } {
  if (typeof selection === "string" && !isAscii(selection)) deferNow("expected settings");
  if (
    typeof selection !== "string" ||
    !isProviderModelEffort(selection) ||
    typeof tier !== "string" ||
    !serviceTiers.includes(tier)
  )
    return { problem: expectedProblem };
  const problem = contextMismatch(args, recorded);
  if (problem !== undefined) return { problem };
  const [role, complexity, risk] = fields.map((field) => {
    const value = recorded[field] ?? flagValue(args, `--${field}`);
    return value === undefined || typeof value === "string" ? value : deferNow("expected settings");
  });
  return { rung: selection, service_tier: tier, role, complexity, risk };
}

export function expectedSettings(args: Args, env: DispatchEnv): Settings | { problem: string } {
  const expected = flagValue(args, "--expected") ?? "";
  if (!expected.startsWith("@")) {
    const comma = expected.indexOf(",");
    const selection = comma < 0 ? expected : expected.slice(0, comma);
    const tier = comma < 0 ? "" : expected.slice(comma + 1);
    return chosen(args, selection, tier === "" ? "default" : tier, {});
  }
  const file = expected.slice(1);
  // Only `--observed` gives a lone dash the meaning of standard input.
  const read = inputJson(file === "-" ? "./-" : file, env);
  if (read === undefined) return { problem: unreadableReceipt };
  const row = read.value;
  if (!isDict(row) || row.get("event") !== "select")
    return { problem: "pass a select ledger row with --expected @FILE" };
  const parts = ["provider", "model", "effort"].map((key) => setting(row.get(key)));
  const built = parts.includes(undefined) ? undefined : `${parts[0]}:${parts[1]}@${parts[2]}`;
  const expectedFromRow = chosen(
    args,
    row.get("requested") ?? built,
    row.has("service_tier") ? row.get("service_tier") : "default",
    Object.fromEntries(fields.map((field) => [field, row.get(field)])),
  );
  return "problem" in expectedFromRow
    ? expectedFromRow
    : { ...expectedFromRow, candidates: row.get("candidates") };
}
