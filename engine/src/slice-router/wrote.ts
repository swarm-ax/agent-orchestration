/**
 * Per-call state-write guard for the slice router (`wire.ts`). Shared write helpers call
 * `markWrite(path)` just before the first byte written or rename/unlink that mutates persistent
 * state. From that point on, `wire.ts` must never hand the call over to Python (nor rethrow a raw
 * stack), and instead prints an `error:` and an exact runnable `action:` line and exits 1.
 *
 * Leaf module with zero imports so any writer or compiled native target can import it without
 * cycles or Node-only dependencies.
 */

let wrote = false;
let target = "";

const LEDGER_COMMANDS = new Set(["log", "select", "dispatch-check", "usage"]);
const CAT_COMMANDS = new Set(["item", "decide", "pause", "resume", "plan", "tick", "snapshot"]);

/** Called just before a call's first state-mutating byte, rename or unlink. */
export function markWrite(path = ""): void {
  wrote = true;
  if (path !== "") target = path;
}

/** Resets the guard at the start and end of each routed call in this process. */
export function resetWrite(): void {
  wrote = false;
  target = "";
}

function quote(value: string): string {
  if (value === "") return "''";
  for (let at = 0; at < value.length; at++) {
    const code = value.charCodeAt(at);
    const safe =
      (code >= 0x30 && code <= 0x39) ||
      (code >= 0x41 && code <= 0x5a) ||
      (code >= 0x61 && code <= 0x7a) ||
      code === 0x2d ||
      code === 0x2e ||
      code === 0x2f ||
      code === 0x3a ||
      code === 0x5f;
    if (!safe) return "'" + value.replaceAll("'", "'\"'\"'") + "'";
  }
  return value;
}

function flagValue(argv: readonly string[], name: string): string | undefined {
  const prefix = `${name}=`;
  for (let at = 1; at < argv.length; at++) {
    const token = argv[at] ?? "";
    if (token === "--") break;
    if (token === name) return argv[at + 1];
    if (token.startsWith(prefix)) return token.slice(prefix.length);
  }
  return undefined;
}

function operatorTurnCheck(argv: readonly string[]): string | undefined {
  const resource = flagValue(argv, "--resource");
  if (resource === undefined || resource === "") return undefined;
  const parts = ["orch.py", "operator-turn", "status", "--resource", quote(resource)];
  const stateDir = flagValue(argv, "--state-dir");
  if (stateDir !== undefined && stateDir !== "") parts.push("--state-dir", quote(stateDir));
  const assets = flagValue(argv, "--assets");
  if (assets !== undefined && assets !== "") parts.push("--assets", quote(assets));
  return parts.join(" ");
}

function checkCommand(command: string, argv: readonly string[]): string {
  if (command === "operator-turn") {
    const status = operatorTurnCheck(argv);
    if (status !== undefined) return status;
  }
  if (target !== "") {
    if (LEDGER_COMMANDS.has(command) || target.endsWith(".jsonl"))
      return `tail -n 5 ${quote(target)}`;
    if (CAT_COMMANDS.has(command)) return `cat ${quote(target)}`;
    return `cat ${quote(target)}`;
  }
  if (LEDGER_COMMANDS.has(command)) return "orch.py history --last 5";
  return `orch.py ${command} --help`;
}

function singleLine(text: string): string {
  return text.replaceAll("\r", " ").replaceAll("\n", " ");
}

/**
 * Returns the two-line `error:` / `action:` stderr message when the current call already wrote
 * persistent state, or `undefined` when nothing has been written yet.
 */
export function writeGuard(argv: readonly string[]): string | undefined {
  if (!wrote) return undefined;
  const command = argv[0] ?? "command";
  const where = target === "" ? "state" : singleLine(target);
  const check = singleLine(checkCommand(command, argv));
  return (
    `error: engine failed after writing ${where}; skipped Python fallback\n` +
    `action: run ${check} to check whether the write landed before repeating ${singleLine(command)}\n`
  );
}
