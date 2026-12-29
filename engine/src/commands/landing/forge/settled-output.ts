import { splitLines } from "../../../core/yaml.ts";
import { given, landCheckCommand, type LandArgs } from "../command.ts";
import { freshReceipt } from "./queue-text.ts";

export function settledOutput(a: LandArgs, error: string): string {
  const retry = given(a, "receipt") ? freshReceipt(a) : landCheckCommand(a, [], ["base", "head"]);
  const stdout = `action: hold landing; ${error}; verify the previous outcome before running ${retry}\n`;
  return a["json"] === true ? jsonHold(stdout, a["limit"]) : stdout;
}

/** orch_json.command_output for a status-3 hold. A quoted retry can span several lines. */
function jsonHold(stdout: string, limit: unknown): string {
  const budget = typeof limit === "number" && Number.isInteger(limit) ? limit : 16384;
  const lines = splitLines(stdout);
  const decision =
    lines.findLast((line) =>
      ["action: ", "ok: ", "error: "].some((prefix) => line.startsWith(prefix)),
    ) ?? "";
  const encode = (line: string, warnings: string[], truncated: boolean) => {
    const colon = line.indexOf(": ");
    const kind = line.slice(0, colon);
    const summary = line.slice(colon + 2);
    const marker = "; action: ";
    const at = summary.indexOf(marker);
    const next =
      kind === "action"
        ? summary
        : kind === "error" && at >= 0
          ? summary.slice(at + marker.length)
          : "";
    return (
      JSON.stringify({
        schema: 1,
        ok: false,
        decision: { kind, code: 3, summary, next: next || null },
        warnings,
        data: {},
        truncated,
        next_cursor: null,
      }) + "\n"
    );
  };
  const full = encode(
    decision,
    lines.filter((line) => line !== decision),
    false,
  );
  if (Buffer.byteLength(full) <= budget) return full;
  const hint = "rerun with --fields or a larger --limit for omitted data";
  return Buffer.byteLength(encode(decision, [hint], false)) <= budget
    ? encode(decision, [hint], true)
    : encode("action: " + hint, [], true);
}
