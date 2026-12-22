import { pyRepr } from "../../core/entry.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { deferNow, handled, type SelectionResult } from "../selection/types.ts";
import { parseArgs, type Spec } from "./argv.ts";
import { fromCwd, readBounded, textOf } from "./files.ts";
import { opsResult, words, type OpsCommandResult, type OpsContext } from "./result.ts";

const SPEC: Spec = {
  command: "check",
  valued: words("--assets --now --catalog --lockfile --available --previous-discovery"),
  switches: ["--full"],
  required: [],
  paths: words("--assets --catalog --lockfile --previous-discovery"),
};
const MAX_LIST = 1 << 20;
const PRINTABLE = pythonRegex(String.raw`^[ -~]*\Z`);

function rejected(flag: string, bad: string): SelectionResult {
  const expected =
    flag === "--previous-discovery"
      ? "a readable discovery JSON file"
      : "comma-separated <provider>:<model-id> pairs, or @<readable file>";
  const shown = PRINTABLE.test(bad) ? bad : pyRepr(bad);
  return handled(1, [
    `error: ${flag} file ${shown}${bad.endsWith(")") ? "" : " is not readable"}`,
    `error: 1 problem(s); action: fix ${flag} (${expected}) and rerun check`,
  ]);
}

export function runCheck(argv: readonly string[], ctx: OpsContext): OpsCommandResult {
  return opsResult(() => {
    const { flags } = parseArgs(SPEC, argv);
    const available = flags.get("--available");
    const previous = flags.get("--previous-discovery");
    if (available === undefined || !available.startsWith("@")) {
      if (previous === undefined) return deferNow("catalog and assets checks need Python");
      return rejected("--previous-discovery", `${previous} (requires --available @discovery.json)`);
    }
    const path = available.slice(1).trimStart();
    if (path === "") return rejected("--available", "@");
    const read = readBounded(fromCwd(ctx.cwd, path), MAX_LIST);
    const unreadable = read === "directory" || read === "error";
    const garbled = typeof read !== "string" && read.length <= MAX_LIST;
    if (unreadable || (garbled && textOf(read, MAX_LIST) === undefined))
      return rejected("--available", path);
    return deferNow("a readable discovery file continues into the full check");
  });
}
