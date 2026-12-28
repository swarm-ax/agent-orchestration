import { spawnSync } from "node:child_process";
import { globSync, readFileSync } from "node:fs";

type Diagnostic = {
  labels?: Array<{ span?: { line?: number } }>;
  code: string;
  filename: string;
  message: string;
};

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isDiagnostic(value: unknown): value is Diagnostic {
  if (
    !record(value) ||
    typeof value.code !== "string" ||
    typeof value.filename !== "string" ||
    typeof value.message !== "string"
  )
    return false;
  return (
    value.labels === undefined ||
    (Array.isArray(value.labels) &&
      value.labels.every(
        (label: unknown) =>
          record(label) &&
          (label.span === undefined ||
            (record(label.span) &&
              (label.span.line === undefined || typeof label.span.line === "number"))),
      ))
  );
}

const DEV_SHM_ALLOWLIST = new Set([
  "src/slice-router/shadow.test.ts",
  "src/commands/landing/forge/gh-path.process.test.ts",
  "tooling/parity/twin/box.test.ts",
  "tooling/tests/scratch-dir.test.ts",
  "tooling/tests/scratch-place.test.ts",
]);

function devShmLines(source: string): number[] {
  const lines: number[] = [];
  let inBlock = false;
  for (const [index, raw] of source.split(/\r?\n/u).entries()) {
    let code = "";
    let i = 0;
    while (i < raw.length) {
      if (inBlock) {
        const end = raw.indexOf("*/", i);
        if (end === -1) break;
        inBlock = false;
        i = end + 2;
      } else if (raw.startsWith("/*", i)) {
        inBlock = true;
        i += 2;
      } else if (raw.startsWith("//", i)) {
        break;
      } else {
        code += raw[i];
        i += 1;
      }
    }
    if (/["'`][^"'`]*\/dev\/shm\b/u.test(code)) lines.push(index + 1);
  }
  return lines;
}

const files = globSync("**/*.test.ts", { exclude: ["**/node_modules/**"] }).sort();
const devShmFindings: Array<{ file: string; line: number }> = [];
for (const file of files) {
  const normalized = file.replaceAll("\\", "/");
  if (DEV_SHM_ALLOWLIST.has(normalized)) continue;
  for (const line of devShmLines(readFileSync(file, "utf8")))
    devShmFindings.push({ file: normalized, line });
}
for (const { file, line } of devShmFindings) {
  console.error(
    `${file}:${line}: error: hardcoded "/dev/shm" literal is forbidden in *.test.ts (test-timing/no-fixed-dev-shm)\n` +
      `action: replace "/dev/shm" with tmpdir() (from "node:os") or scratchRoot() (from tooling/scratch-root.ts) so tests inherit the managed scratch folder.`,
  );
}
if (devShmFindings.length > 0) process.exitCode = 1;

const fragments = globSync("tooling/test-timing/exemptions/**/*.json").sort();
type Exemption = {
  path: string;
  rule: string;
  line: number;
  request: string;
  fragment: string;
  matched: boolean;
};
const exemptions: Exemption[] = [];
for (const path of fragments) {
  try {
    const item: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (
      item === null ||
      typeof item !== "object" ||
      !("path" in item) ||
      !("rule" in item) ||
      !("line" in item) ||
      !("request" in item) ||
      typeof item.path !== "string" ||
      !files.includes(item.path) ||
      typeof item.rule !== "string" ||
      typeof item.line !== "number" ||
      !Number.isSafeInteger(item.line) ||
      item.line < 1 ||
      typeof item.request !== "string" ||
      item.request.trim() === ""
    )
      throw new Error("invalid fragment");
    exemptions.push({
      path: item.path,
      rule: item.rule,
      line: item.line,
      request: item.request,
      fragment: path,
      matched: false,
    });
  } catch {
    console.warn(`test-timing: Fix or remove invalid exemption ${path}.`);
  }
}
if (files.length) {
  const result = spawnSync(
    process.execPath,
    [
      "node_modules/oxlint/bin/oxlint",
      "-c",
      "tooling/test-timing/oxlint.json",
      "-f",
      "json",
      ...files,
    ],
    { encoding: "utf8" },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) {
    process.stderr.write(result.stdout + result.stderr);
    process.exitCode = result.status ?? 1;
  } else {
    const report: unknown = JSON.parse(result.stdout);
    if (
      !record(report) ||
      !Array.isArray(report.diagnostics) ||
      !report.diagnostics.every(isDiagnostic)
    )
      throw new Error("Invalid oxlint diagnostics");
    const diagnostics: Diagnostic[] = report.diagnostics;
    for (const diagnostic of diagnostics) {
      const line = diagnostic.labels?.[0]?.span?.line;
      const rule = /^test-timing\(([^)]+)\)$/u.exec(diagnostic.code)?.[1];
      const exemption = exemptions.find(
        (item) => item.path === diagnostic.filename && item.line === line && item.rule === rule,
      );
      if (exemption) exemption.matched = true;
      else
        console.warn(`${diagnostic.filename}:${line}: ${diagnostic.code}: ${diagnostic.message}`);
    }
    for (const item of exemptions)
      if (!item.matched) console.warn(`test-timing: Remove stale exemption ${item.fragment}.`);
  }
}
