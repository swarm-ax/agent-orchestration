import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, normalize } from "node:path";

import { deadlines } from "./git-ops.ts";
import {
  existingBlobs,
  noFetchGit,
  oneLine,
  parseNameStatus,
  readBlobs,
  runMergeTree,
  type DiffSummary,
} from "./stale-main-git.ts";

const MAIN_REF = "refs/remotes/origin/main";
const MAX_LISTED_TESTS = 5;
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
type Collision = { file: string; mainPath: string; prPath: string; conflictPaths: string[] };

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
  prDiff: DiffSummary,
  mainDiff: DiffSummary,
): string[] {
  const prImpl = new Set(
    [...prDiff.paths, ...prDiff.renames.keys()].filter((p) => !isTest(p) && isCode(p)),
  );
  if (prImpl.size === 0) return [];
  const prStems = new Set([...prImpl].map((p) => p.replace(/\.(?:[cm]?[jt]s|tsx|py)$/u, "")));
  const isDeleted = (p: string) => mainDiff.deleted.has(p) || prDiff.deleted.has(p);
  const matched = new Set(
    [...mainDiff.paths].filter((path) => {
      if (isDeleted(path) || !isTest(path)) return false;
      const stem = /^(.*?)(?:\.[^./]+)?\.test\.[cm]?[jt]s$/u.exec(path)?.[1];
      return stem !== undefined && prStems.has(stem);
    }),
  );
  const prJs = new Set([...prImpl].filter(isJsTs));
  const prJsStems = new Set([...prJs].map((p) => p.replace(/\.(?:[cm]?[jt]s|tsx)$/u, "")));
  const candidates = mainDiff.addedTests.filter((p) => !isDeleted(p) && !matched.has(p));
  if (prJs.size > 0 && candidates.length > 0) {
    const specs = candidates.map((p) => `${mainSha}:${p}`);
    const blobs = readBlobs(cwd, specs, new Set(specs));
    for (const path of candidates) {
      const content = blobs.get(`${mainSha}:${path}`) ?? "";
      if (relativeImports(content, path).some((ref) => prJs.has(ref) || prJsStems.has(ref)))
        matched.add(path);
    }
  }
  return [...matched].sort();
}

function findCollisions(mainDiff: DiffSummary, prDiff: DiffSummary): Collision[] {
  const cols: Collision[] = [];
  for (const [basePath, mainPath] of mainDiff.byBase) {
    const prPath = prDiff.byBase.get(basePath);
    if (prPath === undefined) continue;
    const file = mainDiff.renames.get(basePath) ?? prDiff.renames.get(basePath) ?? basePath;
    if (!isLimitFile(file) && !isLimitFile(mainPath) && !isLimitFile(prPath)) continue;
    cols.push({
      file,
      mainPath,
      prPath,
      conflictPaths: [...new Set([basePath, mainPath, prPath])],
    });
  }
  return cols.sort((a, b) => a.file.localeCompare(b.file));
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
      if (orig !== undefined) byFile.set(orig, [...(byFile.get(orig) ?? []), diag]);
    }
    return byFile;
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

function appendComplexityRisks(
  byFile: Map<string, string[]>,
  lintInputs: readonly LintInput[],
  mainByFile: ReadonlyMap<string, string>,
): void {
  const mergedDiags = lintBlobs(lintInputs);
  const flagged = [...mergedDiags.keys()];
  if (flagged.length === 0) return;
  const mainDiags = lintBlobs(
    flagged.map((file) => ({ file, content: mainByFile.get(file) ?? "", prefix: "b" })),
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
  cols: readonly Collision[],
): { risks: RiskEntry[]; tree: string | undefined } {
  if (cols.length === 0) return { risks: [], tree: undefined };
  const wanted = new Set(cols.flatMap((c) => c.conflictPaths));
  const { tree, conflicted } = runMergeTree(cwd, mainSha, headSha, wanted);
  const risks: RiskEntry[] = [];
  const mergeable: Collision[] = [];
  for (const col of cols) {
    if (col.conflictPaths.some((p) => conflicted.has(p)))
      risks.push({ file: col.file, reasons: ["conflict"], conflict: true });
    else mergeable.push(col);
  }
  if (tree === undefined || mergeable.length === 0) return { risks, tree };
  const baseSpec = (f: string) =>
    `${mainSha}:engine/tooling/max-lines-baseline/${f.slice("engine/".length)}.max-lines`;
  const required = new Set(mergeable.map((c) => `${tree}:${c.file}`));
  const specs = mergeable.flatMap((c) => [
    `${tree}:${c.file}`,
    `${mainSha}:${c.mainPath}`,
    `${headSha}:${c.prPath}`,
    baseSpec(c.file),
  ]);
  const blobs = readBlobs(cwd, specs, required);
  const byFile = new Map<string, string[]>();
  const mainByFile = new Map<string, string>();
  const lintInputs: LintInput[] = [];
  for (const c of mergeable) {
    const merged = blobs.get(`${tree}:${c.file}`);
    if (merged === undefined) continue;
    const main = blobs.get(`${mainSha}:${c.mainPath}`) ?? "";
    mainByFile.set(c.file, main);
    byFile.set(
      c.file,
      lineRisk(
        c.file,
        merged,
        main,
        blobs.get(`${headSha}:${c.prPath}`) ?? "",
        blobs.get(baseSpec(c.file)),
      ),
    );
    lintInputs.push({ file: c.file, content: merged, prefix: "m" });
  }
  appendComplexityRisks(byFile, lintInputs, mainByFile);
  for (const [file, reasons] of byFile)
    if (reasons.length > 0) risks.push({ file, reasons, conflict: false });
  return { risks: risks.sort((a, b) => a.file.localeCompare(b.file)), tree };
}

function buildWorktreeCommand(
  mainShort: string,
  headShort: string,
  risks: readonly RiskEntry[],
  listedTests: readonly string[],
): string {
  if (risks.some((entry) => entry.conflict))
    return `git merge-tree --write-tree ${mainShort} ${headShort}`;
  const lintFiles = risks.map((e) => shellQuote(e.file.slice("engine/".length)));
  const allEngine = listedTests.length > 0 && listedTests.every((p) => p.startsWith("engine/"));
  const inner: string[] = [];
  if (lintFiles.length > 0) {
    const files = lintFiles.join(" ");
    inner.push(
      `cd "$wt/engine" && node node_modules/oxlint/bin/oxlint -c tooling/function-limits.json ${files} && wc -l ${files}`,
    );
  }
  if (listedTests.length > 0) {
    const rel = listedTests.map((p) => shellQuote(allEngine ? p.slice("engine/".length) : p));
    const prefix = allEngine ? (lintFiles.length > 0 ? "" : 'cd "$wt/engine" && ') : 'cd "$wt" && ';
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
    const names = listedTests.map((p) => p.split("/").at(-1) ?? p).join(", ");
    const more =
      tests.length > listedTests.length ? `, +${tests.length - listedTests.length} more` : "";
    parts.push(`tests=${tests.length} (${names}${more})`);
  }
  return oneLine(
    `stale-main: ${parts.join(" ")}; action: ${buildWorktreeCommand(mainShort, headShort, risks, listedTests)}`,
    4096,
  );
}

/** Single-line advisory comparing `head` against the local `origin/main` ref (never fetches). */
export function staleMainAdvice(head: string, cwd: string): string | undefined {
  let mainSha: string;
  try {
    mainSha = noFetchGit(cwd, ["rev-parse", "--verify", "--quiet", `${MAIN_REF}^{commit}`]);
  } catch {
    return "stale-main: unavailable (local origin/main missing); action: git fetch origin main";
  }
  if (mainSha === "")
    return "stale-main: unavailable (local origin/main missing); action: git fetch origin main";
  const [mainShort, headShort] = [mainSha.slice(0, 10), head.slice(0, 10)];
  let baseSha: string;
  try {
    baseSha = noFetchGit(cwd, ["merge-base", mainSha, head]);
  } catch {
    return `stale-main: unavailable (no local merge-base for ${headShort} and origin/main@${mainShort}); action: git fetch origin main`;
  }
  if (baseSha === mainSha) return undefined;
  try {
    const mainDiff = parseNameStatus(
      noFetchGit(cwd, ["diff", "--name-status", "-M", "-z", `${baseSha}..${mainSha}`]),
    );
    const prDiff = parseNameStatus(
      noFetchGit(cwd, ["diff", "--name-status", "-M", "-z", `${baseSha}..${head}`]),
    );
    if (mainDiff.paths.size === 0 || prDiff.paths.size === 0) return undefined;
    const { risks, tree } = findSameFileRisks(cwd, mainSha, head, findCollisions(mainDiff, prDiff));
    const candidates = findRelevantTests(cwd, mainSha, prDiff, mainDiff);
    const tests = existingBlobs(cwd, tree ?? mainSha, candidates);
    return risks.length === 0 && tests.length === 0
      ? undefined
      : formatAdvisory(mainShort, headShort, risks, tests);
  } catch (error) {
    return `stale-main: unavailable (${oneLine(String(error))}); action: git fetch origin main`;
  }
}
