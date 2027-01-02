import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { basename, join, matchesGlob, relative, resolve, sep } from "node:path";

const EXTS = "js,cjs,mjs,jsx,ts,cts,mts,tsx".split(",");
const EXT_RE = EXTS.join("|");
const TEST_RE = new RegExp(`\\.(?:test|spec)\\.(?:${EXT_RE})$`, "u");
const FIXTURE_RE = new RegExp(
  `(?:^|/)(?:__fixtures__|fixtures|test-fixtures|test-helpers)/.*\\.(?:${EXT_RE})$`,
  "u",
);
const POLICY_RULE = "swarmready/no-policy-suppression";
const TIMING_CFG = "engine/tooling/test-timing/oxlint.json";
const NESTED_RE =
  /^(?:\.oxlintrc(?:\.(?:jsonc?|js|cjs|mjs|ts|cts|mts))?|oxlint\.config\.(?:js|cjs|mjs|ts|cts|mts))$/u;
const LOCAL_PROBES = new Map<string, readonly string[]>([
  ["parity/no-raw-regex", ["src/main.ts", "src/nested/main.ts"]],
  [
    "parity/no-unguarded-write",
    ["src/commands/main.ts", "src/commands-dispatch/main.ts", "src/plan-catalog/main.ts"],
  ],
  ["swarmready/no-internal-barrels", ["src/index.ts", "src/mod/index.ts"]],
]);
const sr = (s: string) => new Set(s.split(",").map((n) => `swarmready/${n}`));
const FIXTURE_RULES = sr("no-fixed-listen-ports,no-unit-child-processes");
const PRESET_RULES = sr(
  "no-file-handoff-by-existence,no-long-fixed-sleeps,no-real-time-sleeps,no-short-runtime-timeouts,no-skipped-node-tests,no-wall-clock-assertions,no-fixed-listen-ports,no-unit-child-processes",
);

type Severity = "allow" | "warn" | "deny";
type Matcher = (file: string) => boolean;
type Override = { files: Matcher[]; excludeFiles: Matcher[]; rules: Map<string, Severity> };
type Printed = { rules: Record<string, unknown>; overrides: Override[] };
type RawConfig = {
  options?: { typeAware?: boolean; typeCheck?: boolean };
  ignorePatterns?: unknown;
  overrides?: unknown;
};

// Provisional until swarm-ax/swarmready#304 (nested configs) and swarm-ax/swarmready#305 (type options).
const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
const engineDir = join(root, "engine");
const oxlintBin = join(root, "engine/node_modules/.bin/oxlint");
const ls = (extra: string[]) =>
  execFileSync("git", ["-C", root, "ls-files", "-z", ...extra], { encoding: "utf8" })
    .split("\0")
    .filter(Boolean);
const files = ls([
  "--cached",
  "--others",
  "--exclude-standard",
  "--",
  "engine/",
  ".swarmready/oxlint-nested/",
]);
const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const readRegular = (file: string): Buffer => {
  if (!lstatSync(join(root, file)).isFile()) throw new Error(`${file}: use a regular file.`);
  return readFileSync(join(root, file));
};
const parseObj = (src: string, label: string): Record<string, unknown> => {
  const parsed: unknown = JSON.parse(src);
  if (!isObj(parsed)) throw new Error(`${label}: expected a JSON object.`);
  return parsed;
};
const readJson = (file: string) => parseObj(readRegular(file).toString(), file);
const readStrings = (value: unknown, label: string): string[] => {
  if (!Array.isArray(value)) throw new Error(`${label}: expected an array of strings.`);
  return value.map((item: unknown) => {
    if (typeof item !== "string" || item.trim() === "")
      throw new Error(`${label}: entries must be non-empty strings.`);
    return item;
  });
};
const canonicalId = (name: string) =>
  name.startsWith("eslint/")
    ? name.slice(7)
    : name.startsWith("@typescript-eslint/")
      ? `typescript/${name.slice(19)}`
      : name;
const severityOf = (entry: unknown, label: string): Severity => {
  const s: unknown = Array.isArray(entry) ? entry[0] : entry;
  if (s === "allow" || s === "warn" || s === "deny") return s;
  throw new Error(`${label}: unexpected oxlint printed severity ${JSON.stringify(s)}.`);
};
const isRootActive = (rules: Record<string, unknown>, id: string, label: string) =>
  Object.hasOwn(rules, id) && severityOf(rules[id], `${label}[${id}]`) !== "allow";

function buildProbes() {
  const tracked = files
    .filter((p) => p.startsWith("engine/") && !p.includes("/node_modules/"))
    .map((p) => p.slice(7));
  const dirs = ["", "src/", "tooling/"];
  const fdirs = ["__fixtures__", "fixtures", "test-fixtures", "test-helpers"];
  const test = [
    ...new Set([
      ...dirs.flatMap((d) =>
        ["test", "spec"].flatMap((k) => EXTS.map((e) => `${d}main.${k}.${e}`)),
      ),
      ...tracked.filter((p) => TEST_RE.test(p)),
    ]),
  ];
  const fixture = [
    ...new Set([
      ...test,
      ...dirs.flatMap((d) => fdirs.map((s) => `${d}${s}/helper.ts`)),
      ...tracked.filter((p) => FIXTURE_RE.test(p)),
    ]),
  ];
  return { test, fixture };
}
function compileGlob(raw: string): Matcher {
  const p = raw.startsWith("./") ? raw.slice(2) : raw.includes("/") ? raw : `**/${raw}`;
  const flat = p.replaceAll(/\{[^{}]*\}/gu, "");
  if (/[[\]\\?{}]/u.test(flat) || /(?:[^/]\*\*|\*\*[^/])|(?:^|\/)\./u.test(p))
    return (file) => matchesGlob(file, p);
  const body = p
    .replaceAll(/[.+^$|()]/gu, "\\$&")
    .replaceAll(/\{([^{}]*)\}/gu, (_, inner: string) => `(?:${inner.split(",").join("|")})`)
    .replace(/\/\*\*$/u, "/.+")
    .replaceAll(/\*\*\/|\*\*|\*/gu, (t) =>
      t === "**/" ? "(?:.*/)?" : t === "**" ? ".*" : "[^/]*",
    );
  const re = new RegExp(`^${body}$`, "u");
  return (file) => (/(?:^|\/)\./u.test(file) ? matchesGlob(file, p) : re.test(file));
}
function execTool(file: string, args: string[]) {
  const opts = { cwd: engineDir, encoding: "utf8" as const, maxBuffer: 8 * 1024 * 1024 };
  return new Promise<{ status: number; stdout: string; stderr: string }>((done, reject) => {
    execFile(file, args, opts, (err, stdout, stderr) => {
      const code = err === null ? 0 : err.code;
      if (typeof code !== "number") reject(err ?? new Error(`${file}: failed`));
      else done({ status: code, stdout, stderr });
    });
  });
}
function parseOverrides(value: unknown, label: string): Override[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error(`${label}: overrides must be an array.`);
  return value.map((entry: unknown) => {
    if (!isObj(entry)) throw new Error(`${label}: override entry must be an object.`);
    const ovFiles = readStrings(entry["files"], `${label}.files`).map(compileGlob);
    const excl = entry["excludeFiles"];
    const excludeFiles =
      excl === undefined || excl === null
        ? []
        : readStrings(excl, `${label}.excludeFiles`).map(compileGlob);
    const rawRules = entry["rules"];
    if (rawRules !== undefined && rawRules !== null && !isObj(rawRules))
      throw new Error(`${label}: override rules must be a JSON object.`);
    const rules = new Map<string, Severity>();
    if (isObj(rawRules))
      for (const [id, raw] of Object.entries(rawRules))
        rules.set(id, severityOf(raw, `${label}[${id}]`));
    return { files: ovFiles, excludeFiles, rules };
  });
}
async function printOxlintConfig(configRel: string, label: string): Promise<Printed> {
  const args = ["--threads=1", "-c", configRel, "--print-config"];
  const res = existsSync(oxlintBin)
    ? await execTool(oxlintBin, args)
    : await execTool("pnpm", ["exec", "oxlint", ...args]);
  if (res.status !== 0)
    throw new Error(
      `${label}: oxlint --print-config failed (exit ${String(res.status)}): ${(res.stderr || res.stdout).trim()}`,
    );
  const parsed = parseObj(res.stdout, `${label} (--print-config)`);
  const rules = parsed["rules"] ?? {};
  if (!isObj(rules)) throw new Error(`${label} (--print-config): rules must be a JSON object.`);
  return { rules, overrides: parseOverrides(parsed["overrides"], `${label} (--print-config)`) };
}
async function readTestTimingConfig(): Promise<Printed> {
  try {
    if (!lstatSync(join(root, TIMING_CFG)).isFile())
      throw new Error(`${TIMING_CFG}: use a regular file.`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { rules: {}, overrides: [] };
    throw error;
  }
  return printOxlintConfig("tooling/test-timing/oxlint.json", TIMING_CFG);
}
function readProtectedRules(resolvedRules: Record<string, unknown>): string[] {
  const entry = resolvedRules[POLICY_RULE];
  const msg = `engine/.oxlintrc.json: rules["${POLICY_RULE}"] must be active with a non-empty rules list.`;
  if (!Array.isArray(entry) || severityOf(entry, `rules["${POLICY_RULE}"]`) === "allow")
    throw new Error(msg);
  const rules = isObj(entry[1]) ? entry[1]["rules"] : undefined;
  if (!Array.isArray(rules) || rules.length === 0) throw new Error(msg);
  return readStrings(rules, `rules["${POLICY_RULE}"].rules`);
}
function checkDisabling(label: string, overrides: Override[], names: Map<string, string>): void {
  const disabled = new Set<string>();
  for (const entry of overrides)
    for (const [id, sev] of entry.rules) {
      const name = names.get(id);
      if (sev === "allow" && name !== undefined) disabled.add(name);
    }
  if (disabled.size > 0)
    throw new Error(
      `${label} overrides disable protected rules: ${[...disabled].join(", ")}. Remove the disabling overrides from ${label}.`,
    );
}
function checkScoped(
  rule: string,
  id: string,
  overrides: Override[],
  probes: readonly string[],
): string | undefined {
  const relevant = overrides.filter((entry) => entry.rules.has(id));
  for (const probe of probes) {
    let active = false;
    for (const entry of relevant)
      if (entry.files.some((m) => m(probe)) && !entry.excludeFiles.some((m) => m(probe)))
        active = entry.rules.get(id) !== "allow";
    if (!active) return `${rule} (missing on ${probe})`;
  }
  return undefined;
}
async function checkProtectedRules(rawConfig: RawConfig): Promise<void> {
  if (rawConfig.overrides !== undefined && !Array.isArray(rawConfig.overrides))
    throw new Error("engine/.oxlintrc.json: overrides must be an array.");
  const localCount = Array.isArray(rawConfig.overrides) ? rawConfig.overrides.length : 0;
  const [resolved, timing] = await Promise.all([
    printOxlintConfig(".oxlintrc.json", "engine/.oxlintrc.json"),
    readTestTimingConfig(),
  ]);
  if (resolved.overrides.length < localCount)
    throw new Error("engine/.oxlintrc.json: oxlint --print-config returned fewer overrides.");
  const splitAt = resolved.overrides.length - localCount;
  const presetOv = resolved.overrides.slice(0, splitAt);
  const localOv = resolved.overrides.slice(splitAt);
  const protectedRules = readProtectedRules(resolved.rules);
  for (const [label, ov] of [
    ["engine/.oxlintrc.json", resolved.overrides],
    [TIMING_CFG, timing.overrides],
  ] as const)
    if (ov.some((entry) => entry.rules.has(POLICY_RULE)))
      throw new Error(
        `${label}: overrides must not configure ${POLICY_RULE}. Remove ${POLICY_RULE} from ${label} overrides.`,
      );
  const names = new Map(protectedRules.map((r) => [canonicalId(r), r]));
  checkDisabling("extended preset", presetOv, names);
  checkDisabling(TIMING_CFG, timing.overrides, names);
  const probes = buildProbes();
  const inactive: string[] = [];
  for (const rule of protectedRules) {
    const id = canonicalId(rule);
    if (isRootActive(resolved.rules, id, "engine/.oxlintrc.json")) continue;
    const localProbes = LOCAL_PROBES.get(id);
    const gap =
      localProbes !== undefined
        ? checkScoped(rule, id, localOv, localProbes)
        : PRESET_RULES.has(id)
          ? checkScoped(rule, id, presetOv, FIXTURE_RULES.has(id) ? probes.fixture : probes.test)
          : id.startsWith("test-timing/") && isRootActive(timing.rules, id, TIMING_CFG)
            ? undefined
            : rule;
    if (gap !== undefined) inactive.push(gap);
  }
  if (inactive.length > 0)
    throw new Error(
      `engine/.oxlintrc.json: protected rules in ${POLICY_RULE} are not active at their required scope: ${[...new Set(inactive)].join(", ")}. Restore global rules at root in engine/.oxlintrc.json (or its extended preset), scoped local rules in local overrides, scoped preset rules in preset overrides, and test-timing/* rules in ${TIMING_CFG}.`,
    );
}
async function listFiles(bin: string, ...args: string[]): Promise<string[]> {
  const res = await execTool(process.execPath, [
    join(import.meta.dirname, "../node_modules", bin),
    ...args,
  ]);
  if (res.status !== 0)
    throw new Error(`${bin} failed (exit ${String(res.status)}): ${res.stderr}`);
  return res.stdout
    .split(/\r?\n/u)
    .filter(Boolean)
    .map((p) => resolve(engineDir, p));
}
async function checkLintedSources(): Promise<void> {
  // Oxlint names the files it will lint; git's reading of ignore rules differs (e.g. braces).
  const [lintedList, programList] = await Promise.all([
    listFiles("oxlint/bin/oxlint", "--threads=1", "--debug=files", "."),
    // The TypeScript program also reaches files outside engine/ through imports.
    listFiles("tsrs/bin/tsrs", "--listFilesOnly"),
  ]);
  const linted = new Set(lintedList);
  const program = programList.filter((p) => !p.endsWith(".json"));
  const tracked = ls(["--cached", "--", "engine/"])
    .filter((p) => /\.[cm]?[jt]sx?$/u.test(p))
    .map((p) => join(root, p))
    .filter((p) => existsSync(p));
  const skipped = [...new Set([...tracked, ...program])]
    .filter((p) => !p.split(sep).includes("node_modules") && !linted.has(p))
    .map((p) => relative(root, p));
  if (skipped.length > 0)
    throw new Error(
      `Oxlint skips these sources, so it does not type-check them: ${skipped.join(", ")}. Remove the matching .gitignore or .eslintignore rule, or keep imported sources under engine/.`,
    );
}
function checkNestedConfigs(): void {
  const allowed = new Map<string, string>();
  for (const file of files.filter((p) => p.startsWith(".swarmready/oxlint-nested/"))) {
    if (!file.endsWith(".json")) throw new Error(`${file}: use a JSON allowlist fragment.`);
    const f = readJson(file) as { path?: unknown; sha256?: unknown; reason?: unknown };
    if (
      typeof f.path !== "string" ||
      typeof f.sha256 !== "string" ||
      !/^[a-f0-9]{64}$/u.test(f.sha256) ||
      typeof f.reason !== "string" ||
      f.reason.trim() === "" ||
      allowed.has(f.path)
    )
      throw new Error(`${file}: provide a unique path, sha256 and nonempty reason.`);
    allowed.set(f.path, f.sha256);
  }
  for (const file of files.filter(
    (p) => p.startsWith("engine/") && p !== "engine/.oxlintrc.json",
  )) {
    if (!NESTED_RE.test(basename(file))) continue;
    const digest = createHash("sha256").update(readRegular(file)).digest("hex");
    if (allowed.get(file) !== digest)
      throw new Error(
        `${file}: remove the nested config or add a reviewed .swarmready/oxlint-nested/ JSON fragment with path, sha256 ${digest}, and reason.`,
      );
    allowed.delete(file);
  }
  if (allowed.size > 0)
    throw new Error(
      `Remove stale nested Oxlint allowlist entries: ${[...allowed.keys()].join(", ")}.`,
    );
}

const config = readJson("engine/.oxlintrc.json") as RawConfig;
for (const option of ["typeAware", "typeCheck"] as const)
  if (config.options?.[option] !== true)
    throw new Error(`engine/.oxlintrc.json: set options.${option} to true.`);
// Oxlint does not type-check a file it skips, so nothing may hide a tracked source file from it.
if (JSON.stringify(config.ignorePatterns) !== '["**/node_modules/**"]')
  throw new Error('engine/.oxlintrc.json: set ignorePatterns to ["**/node_modules/**"].');
const [protectedRes, lintedRes] = await Promise.allSettled([
  checkProtectedRules(config),
  checkLintedSources(),
]);
if (protectedRes.status === "rejected") throw protectedRes.reason;
if (lintedRes.status === "rejected") throw lintedRes.reason;
checkNestedConfigs();
