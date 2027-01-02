import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, normalize } from "node:path";

import { deadlines, git, redact } from "./git-ops.ts";

const MAIN_REF = "refs/remotes/origin/main";
const MAX_LISTED_TESTS = 5;
const MAX_BLOB_BYTES = 256 * 1024;
const OXLINT_BIN = join(import.meta.dirname, "../../node_modules/oxlint/bin/oxlint");
const FUNCTION_LIMITS_CFG = join(import.meta.dirname, "../function-limits.json");
const CATALOG_PATH = "engine/src/slice-router/record-reason-catalog.ts";

const isTest = (path: string) => /\.test\.[cm]?[jt]s$/u.test(path);
const isJsTs = (path: string) => /\.(?:[cm]?[jt]s|tsx)$/u.test(path);
const isCode = (path: string) => /\.(?:[cm]?[jt]s|tsx|py)$/u.test(path);
const isLimitFile = (path: string) =>
  /^engine\/.*\.(?:ts|mts|cts|tsx|mjs)$/u.test(path) && path !== CATALOG_PATH;
const lineCount = (source: string) => source.split("\n").length - Number(source.endsWith("\n"));
const defaultLimit = (path: string) => (/\.(?:test|fixture)\.[^.]+$/u.test(path) ? 600 : 400);
const shellQuote = (v: string) => (/^[\w./:-]+$/u.test(v) ? v : `'${v.replaceAll("'", `'\\''`)}'`);

type RiskEntry = { file: string; reasons: string[]; conflict: boolean };
type OxlintDiag = {
  filename: string;
  message: string;
  code: string;
  labels?: { span?: { line?: number } }[];
};
type LintInput = { file: string; content: string; prefix: string };

function readBlobs(cwd: string, specs: readonly string[]): Map<string, string> {
  const result = new Map<string, string>();
  if (specs.length === 0) return result;
  const output = execFileSync("git", ["--no-replace-objects", "cat-file", "--batch"], {
    cwd,
    input: `${specs.join("\n")}\n`,
    stdio: ["pipe", "pipe", "pipe"],
    timeout: deadlines.fetchMs,
    maxBuffer: 32 * 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  let offset = 0;
  for (const spec of specs) {
    const newline = output.indexOf(10, offset);
    if (newline < 0) break;
    const header = output.subarray(offset, newline).toString("utf8");
    offset = newline + 1;
    if (header.endsWith(" missing")) continue;
    const [, kind, sizeText] = header.split(" ");
    const size = Number(sizeText);
    if (!Number.isSafeInteger(size) || size < 0 || offset + size > output.length) break;
    if (kind === "blob" && size <= MAX_BLOB_BYTES)
      result.set(spec, output.subarray(offset, offset + size).toString("utf8"));
    offset += size + 1;
  }
  return result;
}

function relativeImports(source: string, filePath: string): string[] {
  const dir = dirname(filePath);
  const resolved: string[] = [];
  for (const match of source.matchAll(/(?:from|import\s*\()\s*["'](\.\.?\/[^"']+)["']/gu)) {
    const target = normalize(join(dir, match[1] ?? "")).replaceAll("\\", "/");
    resolved.push(target, target.replace(/\.(?:[cm]?[jt]s|tsx)$/u, ""));
  }
  return resolved;
}

function findRelevantTests(
  cwd: string,
  mainSha: string,
  prPaths: ReadonlySet<string>,
  mainPaths: ReadonlySet<string>,
  mainAddedTests: readonly string[],
): string[] {
  const prImpl = new Set([...prPaths].filter((path) => !isTest(path) && isCode(path)));
  if (prImpl.size === 0) return [];
  const prStems = new Set([...prImpl].map((path) => path.replace(/\.(?:[cm]?[jt]s|tsx|py)$/u, "")));
  const matched = new Set(
    [...mainPaths].filter((path) => {
      const stem = isTest(path)
        ? /^(.*?)(?:\.[^./]+)?\.test\.[cm]?[jt]s$/u.exec(path)?.[1]
        : undefined;
      return stem !== undefined && prStems.has(stem);
    }),
  );
  const prJs = new Set([...prImpl].filter(isJsTs));
  const prJsStems = new Set([...prJs].map((path) => path.replace(/\.(?:[cm]?[jt]s|tsx)$/u, "")));
  const candidates = mainAddedTests.filter((path) => !matched.has(path));
  if (prJs.size > 0 && candidates.length > 0) {
    const blobs = readBlobs(
      cwd,
      candidates.map((path) => `${mainSha}:${path}`),
    );
    for (const path of candidates) {
      const content = blobs.get(`${mainSha}:${path}`) ?? "";
      if (relativeImports(content, path).some((ref) => prJs.has(ref) || prJsStems.has(ref)))
        matched.add(path);
    }
  }
  return [...matched].sort();
}

function runMergeTree(cwd: string, mainSha: string, headSha: string, overlap: readonly string[]) {
  const result = spawnSync(
    "git",
    ["--no-replace-objects", "merge-tree", "--write-tree", "--name-only", mainSha, headSha],
    { cwd, encoding: "utf8", maxBuffer: 16 * 1024 * 1024, timeout: deadlines.fetchMs },
  );
  if (result.error) throw result.error;
  const lines = result.stdout.split("\n");
  const tree = /^[0-9a-f]{40}$/u.test(lines[0] ?? "") ? lines[0] : undefined;
  const conflicted = new Set<string>();
  const wanted = result.status === 0 ? new Set<string>() : new Set(overlap);
  for (let i = 1; wanted.size > 0 && i < lines.length && lines[i] !== ""; i++) {
    const entry = lines[i] ?? "";
    if (wanted.has(entry)) conflicted.add(entry);
  }
  return { tree, conflicted };
}

function diagLabel(diag: OxlintDiag): string {
  const line = diag.labels?.[0]?.span?.line ?? 0;
  const cx = /complexity of (\d+)\. Maximum allowed is (\d+)/u.exec(diag.message);
  if (cx !== null) return `complexity ${cx[1]}/${cx[2]} at line ${line}`;
  const st = /too many statements \((\d+)\)\. Maximum allowed is (\d+)/u.exec(diag.message);
  return st !== null
    ? `max-statements ${st[1]}/${st[2]} at line ${line}`
    : `${diag.code} at line ${line}`;
}

function lintBlobs(files: readonly LintInput[]): Map<string, OxlintDiag[]> {
  const byFile = new Map<string, OxlintDiag[]>();
  if (files.length === 0 || !existsSync(OXLINT_BIN) || !existsSync(FUNCTION_LIMITS_CFG))
    return byFile;
  const tempDir = mkdtempSync(join(tmpdir(), "ao-stale-oxlint-"));
  try {
    const targetToFile = new Map<string, string>();
    for (const item of files) {
      const target = join(tempDir, `${item.prefix}-${item.file.replaceAll("/", "__")}`);
      writeFileSync(target, item.content);
      targetToFile.set(target, item.file);
    }
    const res = spawnSync(
      process.execPath,
      [OXLINT_BIN, "-c", FUNCTION_LIMITS_CFG, "-f", "json", ...targetToFile.keys()],
      { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, timeout: deadlines.fetchMs },
    );
    if (res.status !== 0 || res.stdout.trim() === "") return byFile;
    const parsed = JSON.parse(res.stdout) as { diagnostics?: OxlintDiag[] };
    for (const diag of parsed.diagnostics ?? []) {
      const orig = targetToFile.get(diag.filename);
      if (orig === undefined) continue;
      byFile.set(orig, [...(byFile.get(orig) ?? []), diag]);
    }
    return byFile;
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

function appendComplexityRisks(
  byFile: Map<string, string[]>,
  lintInputs: readonly LintInput[],
  mainSha: string,
  blobs: ReadonlyMap<string, string>,
): void {
  const mergedDiags = lintBlobs(lintInputs);
  const flagged = [...mergedDiags.keys()];
  if (flagged.length === 0) return;
  const mainDiags = lintBlobs(
    flagged.map((file) => ({ file, content: blobs.get(`${mainSha}:${file}`) ?? "", prefix: "b" })),
  );
  for (const file of flagged) {
    const existing = new Set((mainDiags.get(file) ?? []).map(diagLabel));
    const added = (mergedDiags.get(file) ?? []).map(diagLabel).filter((l) => !existing.has(l));
    if (added.length > 0) byFile.set(file, [...(byFile.get(file) ?? []), ...added]);
  }
}

function lineRisk(file: string, merged: string, main: string, pr: string, baseline?: string) {
  const fallback = defaultLimit(file);
  const num = Number(baseline?.trim() ?? "");
  const limit = Number.isSafeInteger(num) && num >= fallback ? num : fallback;
  const mergedLines = lineCount(merged);
  if (mergedLines > limit) return [`max-lines ${mergedLines}/${limit}`];
  const grewBoth = mergedLines > lineCount(main) && mergedLines > lineCount(pr);
  return mergedLines * 100 > limit * 90 && grewBoth
    ? [`near max-lines ${mergedLines}/${limit}`]
    : [];
}

function findSameFileRisks(
  cwd: string,
  mainSha: string,
  headSha: string,
  overlap: readonly string[],
) {
  if (overlap.length === 0) return [];
  const { tree, conflicted } = runMergeTree(cwd, mainSha, headSha, overlap);
  const risks: RiskEntry[] = overlap
    .filter((file) => conflicted.has(file))
    .map((file) => ({ file, reasons: ["conflict"], conflict: true }));
  const mergeable = overlap.filter((file) => !conflicted.has(file));
  if (tree === undefined || mergeable.length === 0) return risks;
  const baseSpec = (file: string) =>
    `${mainSha}:engine/tooling/max-lines-baseline/${file.slice("engine/".length)}.max-lines`;
  const blobs = readBlobs(
    cwd,
    mergeable.flatMap((f) => [`${tree}:${f}`, `${mainSha}:${f}`, `${headSha}:${f}`, baseSpec(f)]),
  );
  const byFile = new Map<string, string[]>();
  const lintInputs: LintInput[] = [];
  for (const file of mergeable) {
    const merged = blobs.get(`${tree}:${file}`);
    if (merged === undefined) continue;
    const reasons = lineRisk(
      file,
      merged,
      blobs.get(`${mainSha}:${file}`) ?? "",
      blobs.get(`${headSha}:${file}`) ?? "",
      blobs.get(baseSpec(file)),
    );
    byFile.set(file, reasons);
    lintInputs.push({ file, content: merged, prefix: "m" });
  }
  appendComplexityRisks(byFile, lintInputs, mainSha, blobs);
  for (const [file, reasons] of byFile)
    if (reasons.length > 0) risks.push({ file, reasons, conflict: false });
  return risks.sort((a, b) => a.file.localeCompare(b.file));
}

function buildWorktreeCommand(
  mainShort: string,
  headShort: string,
  risks: readonly RiskEntry[],
  listedTests: readonly string[],
): string {
  if (risks.some((entry) => entry.conflict))
    return `git merge-tree --write-tree ${mainShort} ${headShort}`;
  const lintFiles = risks.map((entry) => shellQuote(entry.file.slice("engine/".length)));
  const allEngineTests =
    listedTests.length > 0 && listedTests.every((path) => path.startsWith("engine/"));
  const inner: string[] = [];
  let inEngine = false;
  if (lintFiles.length > 0) {
    const files = lintFiles.join(" ");
    inner.push(
      `cd "$wt/engine" && node node_modules/oxlint/bin/oxlint -c tooling/function-limits.json ${files} && wc -l ${files}`,
    );
    inEngine = true;
  }
  if (listedTests.length > 0) {
    const rel = listedTests.map((p) => shellQuote(allEngineTests ? p.slice("engine/".length) : p));
    const prefix = allEngineTests ? (inEngine ? "" : 'cd "$wt/engine" && ') : 'cd "$wt" && ';
    inner.push(`${prefix}node --test ${rel.join(" ")}`);
  }
  const setup = [
    `wt=$(mktemp -d)`,
    `trap 'git worktree remove --force "$wt" >/dev/null 2>&1; rm -rf "$wt"' EXIT`,
    `root=$(git rev-parse --show-toplevel)`,
    `git worktree add -q --detach "$wt" ${mainShort}`,
    `git -C "$wt" -c user.name=ao -c user.email=ao@local merge -q --no-commit --no-ff ${headShort}`,
    `{ [ ! -d "$root/engine/node_modules" ] || [ ! -d "$wt/engine" ] || ln -s "$root/engine/node_modules" "$wt/engine/node_modules"; }`,
  ];
  return `(${[...setup, ...inner].join(" && ")})`;
}

function formatAdvisory(
  mainShort: string,
  headShort: string,
  risks: readonly RiskEntry[],
  tests: readonly string[],
): string {
  const parts = [`origin/main@${mainShort}`];
  if (risks.length > 0)
    parts.push(`risk=${risks.map((e) => `${e.file} (${e.reasons.join(", ")})`).join(", ")}`);
  const listedTests = tests.slice(0, MAX_LISTED_TESTS);
  if (tests.length > 0) {
    const names = listedTests.map((path) => path.split("/").at(-1) ?? path).join(", ");
    const more =
      tests.length > listedTests.length ? `, +${tests.length - listedTests.length} more` : "";
    parts.push(`tests=${tests.length} (${names}${more})`);
  }
  return `stale-main: ${parts.join(" ")}; action: ${buildWorktreeCommand(mainShort, headShort, risks, listedTests)}`;
}

/** Single-line advisory comparing `head` against the local `origin/main` ref (never fetches). */
export function staleMainAdvice(head: string, cwd: string): string | undefined {
  let mainSha: string;
  try {
    mainSha = git(cwd, ["rev-parse", "--verify", "--quiet", `${MAIN_REF}^{commit}`]);
  } catch {
    return "stale-main: unavailable (local origin/main missing); action: git fetch origin main";
  }
  if (mainSha === "")
    return "stale-main: unavailable (local origin/main missing); action: git fetch origin main";
  const [mainShort, headShort] = [mainSha.slice(0, 10), head.slice(0, 10)];
  let baseSha: string;
  try {
    baseSha = git(cwd, ["merge-base", mainSha, head]);
  } catch {
    return `stale-main: unavailable (no local merge-base for ${headShort} and origin/main@${mainShort}); action: git fetch origin main`;
  }
  if (baseSha === mainSha) return undefined;
  try {
    const rawMain = git(cwd, [
      "diff",
      "--name-status",
      "--no-renames",
      "-z",
      `${baseSha}..${mainSha}`,
    ]);
    const rawPr = git(cwd, ["diff", "--name-only", "--no-renames", "-z", `${baseSha}..${head}`]);
    const tokens = rawMain.split("\0");
    const mainPaths = new Set<string>();
    const mainAddedTests: string[] = [];
    for (let i = 0; i + 1 < tokens.length; i += 2) {
      const [status, path] = [tokens[i] ?? "", tokens[i + 1] ?? ""];
      if (path === "") continue;
      mainPaths.add(path);
      if (status === "A" && isTest(path)) mainAddedTests.push(path);
    }
    const prPaths = new Set(rawPr.split("\0").filter(Boolean));
    if (mainPaths.size === 0 || prPaths.size === 0) return undefined;
    const overlap = [...prPaths.intersection(mainPaths)].filter(isLimitFile).sort();
    const risks = findSameFileRisks(cwd, mainSha, head, overlap);
    const tests = findRelevantTests(cwd, mainSha, prPaths, mainPaths, mainAddedTests);
    return risks.length === 0 && tests.length === 0
      ? undefined
      : formatAdvisory(mainShort, headShort, risks, tests);
  } catch (error) {
    return `stale-main: unavailable (${redact(String(error))}); action: git fetch origin main`;
  }
}
