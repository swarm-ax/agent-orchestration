// Shared POSIX shell stubs for landing process tests (0 Python dependency).
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Writes poisoned `python3`/`python` shims that log each invocation and exit 99. */
export function writePythonStubs(stubBin: string, logPath: string): void {
  mkdirSync(stubBin, { recursive: true });
  const q = JSON.stringify(logPath);
  const script = `#!/bin/sh\nprintf '%s\\0' "$0" "$@" >> ${q}\nprintf '\\036' >> ${q}\nexit 99\n`;
  for (const name of ["python3", "python"]) {
    const target = join(stubBin, name);
    writeFileSync(target, script, "utf8");
    chmodSync(target, 0o755);
  }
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
