// Shared POSIX shell stubs for landing process tests (0 Python dependency).
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Writes `python3`/`python` shims that log NUL+RS-delimited argv and exit 99 (or delegate). */
export function writePythonStubs(
  stubBin: string,
  logPath: string,
  opts?: { delegateTo: string; preYieldHook?: string },
): void {
  mkdirSync(stubBin, { recursive: true });
  const q = JSON.stringify(logPath);
  const hook = opts?.preYieldHook === undefined ? "" : `${opts.preYieldHook}\n`;
  const tail = opts === undefined ? "exit 99\n" : `exec ${JSON.stringify(opts.delegateTo)} "$@"\n`;
  const script = `#!/bin/sh\nprintf '%s\\0' "$0" "$@" >> ${q}\nprintf '\\036' >> ${q}\n${hook}${tail}`;
  for (const name of ["python3", "python"]) {
    const target = join(stubBin, name);
    writeFileSync(target, script, "utf8");
    chmodSync(target, 0o755);
  }
}

/** Parses a NUL+RS-delimited log produced by `writePythonStubs` into exact argv vectors. */
export function parsePyStubCalls(logPath: string): string[][] {
  const raw = readFileSync(logPath, "utf8");
  assert.ok(raw.endsWith("\x1e"), `malformed python stub log: ${JSON.stringify(raw)}`);
  return raw
    .split("\x1e")
    .filter((record) => record !== "")
    .map((record) => {
      assert.ok(record.endsWith("\0"), `malformed python stub record: ${JSON.stringify(record)}`);
      return record.slice(0, -1).split("\0");
    });
}

/** Writes a POSIX shell landing adapter stub supporting read, status, queue, and merge. */
export function writeLandingShellAdapter(
  adapterPath: string,
  forgeFile: string,
  opsLog: string,
  mergedSha: string,
): void {
  writeFileSync(
    adapterPath,
    [
      "#!/bin/sh",
      "set -eu",
      'REQ="$(cat)"',
      `printf '%s\\n' "$REQ" >> ${JSON.stringify(opsLog)}`,
      'case "$REQ" in',
      `  *'"operation": "read"'*|*'"operation":"read"'*) cat ${JSON.stringify(forgeFile)} ;;`,
      `  *'"operation": "status"'*|*'"operation":"status"'*) printf '{"status":"not admitted"}\\n' ;;`,
      `  *'"operation": "queue"'*|*'"operation":"queue"'*) printf '{"status":"queued"}\\n' ;;`,
      `  *'"operation": "merge"'*|*'"operation":"merge"'*) printf '{"status":"merged","sha":"%s"}\\n' ${JSON.stringify(mergedSha)} ;;`,
      "  *) exit 2 ;;",
      "esac",
      "",
    ].join("\n"),
    "utf8",
  );
  chmodSync(adapterPath, 0o755);
}
