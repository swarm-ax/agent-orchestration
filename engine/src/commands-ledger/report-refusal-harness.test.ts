import assert from "node:assert/strict";

type Capture = { status: string; exitCode?: number; stdout?: string; stderr?: string };

export function assertNativeRefusal(result: Capture, detail?: string): string {
  assert.equal(result.status, "handled", detail ?? JSON.stringify(result));
  assert.ok(result.exitCode === 1 || result.exitCode === 2, detail ?? JSON.stringify(result));
  const output = (result.stdout ?? "") + (result.stderr ?? "");
  assert.ok(
    output.split("\n").some((line) => line.startsWith("error: ")),
    detail ?? output,
  );
  assert.ok(
    output.split("\n").some((line) => line.startsWith("action: ")),
    detail ?? output,
  );
  return output;
}
