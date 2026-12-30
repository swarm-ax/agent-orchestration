import { spawnSync } from "node:child_process";
import { existsSync, globSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";

import { runEmptyProcessGuard } from "../empty-process-tests.ts";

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

const explicitFiles = process.argv.slice(2);
const files =
  explicitFiles.length > 0
    ? explicitFiles
    : globSync("**/*.test.ts", { exclude: ["**/node_modules/**"] }).sort();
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
  const reportDir = mkdtempSync(join(tmpdir(), "ao-dev-shm-lint-"));
  const reportFile = join(reportDir, "findings.jsonl");
  const devShmMessage =
    'hardcoded "/dev/shm" literal is forbidden in *.test.ts\n' +
    'action: replace "/dev/shm" with tmpdir() (from "node:os") or scratchRoot() (from tooling/scratch-root.ts) so tests inherit the managed scratch folder.';
  const seenDevShm = new Set<string>();
  const recordDevShm = (filename: string, line: number | undefined) => {
    const normalized = (
      isAbsolute(filename) ? relative(process.cwd(), filename) : filename
    ).replaceAll("\\", "/");
    if (DEV_SHM_ALLOWLIST.has(normalized)) return;
    const key = `${normalized}:${String(line ?? 0)}`;
    if (seenDevShm.has(key)) return;
    seenDevShm.add(key);
    console.error(`${normalized}:${line}: error: test-timing(no-fixed-dev-shm): ${devShmMessage}`);
    process.exitCode = 1;
  };
  try {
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
      {
        encoding: "utf8",
        env: { ...process.env, AO_DEV_SHM_REPORT_FILE: reportFile },
      },
    );
    if (result.error) throw result.error;
    if (existsSync(reportFile)) {
      for (const raw of readFileSync(reportFile, "utf8").split(/\r?\n/u)) {
        if (raw.trim() === "") continue;
        const entry: unknown = JSON.parse(raw);
        if (record(entry) && typeof entry.file === "string" && typeof entry.line === "number")
          recordDevShm(entry.file, entry.line);
      }
    }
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
        if (rule === "no-fixed-dev-shm") {
          recordDevShm(diagnostic.filename, line);
          continue;
        }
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
  } finally {
    rmSync(reportDir, { recursive: true, force: true });
  }
}

if (runEmptyProcessGuard(explicitFiles.length > 0 ? explicitFiles : undefined) !== 0)
  process.exitCode = 1;
