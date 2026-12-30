import { deferNow, finish, handled } from "./commands/shared/result.ts";
import { pythonRegex } from "./parity/regex.ts";

export const validKey = pythonRegex(String.raw`^[A-Za-z0-9._:-]{1,128}\Z`);
export const validRetention = pythonRegex(String.raw`^[1-9][0-9]{0,5}\Z`);
export const invalidKeyMessage =
  "pass a 1–128 character --idempotency-key using letters, digits, '.', '_', ':' or '-'";

/** For commands whose argument fingerprint still belongs to Python. */
export function requirePythonKey(key: string | undefined): void {
  if (key === undefined) return;
  if (!validKey.test(key)) finish(handled(1, [`action: ${invalidKeyMessage}`]));
  deferNow("--idempotency-key");
}

/** A recorded refusal asks for a new key before the caller retries. */
export function askNewKey(stdout: string): string {
  const lines = stdout.replaceAll(pythonRegex(String.raw`\n+\Z`, "g"), "").split("\n");
  const last = lines.at(-1) ?? "";
  const text =
    last.startsWith("action: ") || last.includes("; action: ")
      ? lines.join("\n") + "; "
      : stdout + "action: ";
  return text + "use a new --idempotency-key after addressing this result\n";
}
