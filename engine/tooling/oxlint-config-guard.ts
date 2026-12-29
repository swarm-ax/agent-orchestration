import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { basename, join, matchesGlob, relative, resolve, sep } from "node:path";

const EXTS = "js,cjs,mjs,jsx,ts,cts,mts,tsx".split(",");
const TEST_RE = new RegExp(`\\.(?:test|spec)\\.(?:${EXTS.join("|")})$`, "u");
const FIXTURE_RE = new RegExp(
  `(?:^|/)(?:__fixtures__|fixtures|test-fixtures|test-helpers)/.*\\.(?:${EXTS.join("|")})$`,
  "u",
);
const POLICY_RULE = "swarmready/no-policy-suppression";
const MAIN_CFG = "engine/.oxlintrc.json";
const TIMING_CFG = "engine/tooling/test-timing/oxlint.json";
const NESTED_RE =
  /^(?:\.oxlintrc(?:\.(?:jsonc?|js|cjs|mjs|ts|cts|mts))?|oxlint\.config\.(?:js|cjs|mjs|ts|cts|mts))$/u;
const GLOBAL_PROBES =
  "src/main.ts,src/nested/main.ts,tooling/main.ts,src/main.test.ts,tooling/main.test.ts".split(",");
const LOCAL_PROBES = new Map<string, readonly string[]>([
  ["parity/no-raw-regex", ["src/main.ts", "src/nested/main.ts"]],
  [
    "parity/no-unguarded-write",
    "src/commands/main.ts,src/commands-dispatch/main.ts,src/plan-catalog/main.ts".split(","),
  ],
  ["swarmready/no-internal-barrels", ["src/index.ts", "src/mod/index.ts"]],
]);
const sr = (s: string) => new Set(s.split(",").map((n) => `swarmready/${n}`));
const FIXTURE_RULES = sr("no-fixed-listen-ports,no-unit-child-processes");
const PRESET_RULES = sr(
  "no-file-handoff-by-existence,no-long-fixed-sleeps,no-real-time-sleeps,no-short-runtime-timeouts,no-skipped-node-tests,no-wall-clock-assertions,no-fixed-listen-ports,no-unit-child-processes",
);
type Severity = "allow" | "warn" | "deny";
const rawSev = (r: unknown): Severity | undefined => {
  const s = Array.isArray(r) ? (r as readonly unknown[])[0] : r;
  if (s === "off" || s === "allow" || s === 0) return "allow";
  if (s === "warn" || s === 1) return "warn";
  return s === "error" || s === "deny" || s === 2 ? "deny" : undefined;
};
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
const ls = (extra: string) =>
  execFileSync("git", ["-C", root, "ls-files", "-z", ...extra.split(" ")], { encoding: "utf8" })
    .split("\0")
    .filter(Boolean);
const files = ls("--cached --others --exclude-standard -- engine/ .swarmready/oxlint-nested/");
const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
function fail(msg: string): never {
  throw new Error(msg);
}
const readRegular = (file: string) =>
  lstatSync(join(root, file)).isFile()
    ? readFileSync(join(root, file))
    : fail(`${file}: use a regular file.`);
function parseObj(src: string, label: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(src);
  return isObj(parsed) ? parsed : fail(`${label}: expected a JSON object.`);
}
const readJson = (file: string) => parseObj(readRegular(file).toString(), file);
const readStrings = (v: unknown, label: string): string[] =>
  Array.isArray(v)
    ? v.map((x: unknown) =>
        typeof x === "string" && x.trim() !== ""
          ? x
          : fail(`${label}: entries must be non-empty strings.`),
      )
    : fail(`${label}: expected an array of strings.`);
const canonicalId = (n: string) =>
  n.startsWith("eslint/")
    ? n.slice(7)
    : n.startsWith("@typescript-eslint/")
      ? `typescript/${n.slice(19)}`
      : n;
const severityOf = (entry: unknown, label: string): Severity => {
  const s: unknown = Array.isArray(entry) ? entry[0] : entry;
  return s === "allow" || s === "warn" || s === "deny"
    ? s
    : fail(`${label}: unexpected oxlint printed severity ${JSON.stringify(s)}.`);
};
const isRootActive = (rules: Record<string, unknown>, id: string, label: string) =>
  Object.hasOwn(rules, id) && severityOf(rules[id], `${label}[${id}]`) !== "allow";

function buildProbes() {
  const tracked = files
    .filter((p) => p.startsWith("engine/") && !p.includes("/node_modules/"))
    .map((p) => p.slice(7));
  const dirs = ["", "src/", "tooling/"];
  const fdirs = "__fixtures__,fixtures,test-fixtures,test-helpers".split(",");
  const synthTest = dirs.flatMap((d) =>
    ["test", "spec"].flatMap((k) => EXTS.map((e) => `${d}main.${k}.${e}`)),
  );
  const synthFixture = [
    ...synthTest,
    ...dirs.flatMap((d) => fdirs.map((s) => `${d}${s}/helper.ts`)),
  ];
  const test = [...new Set([...synthTest, ...tracked.filter((p) => TEST_RE.test(p))])];
  const fixture = [
    ...new Set([...test, ...synthFixture, ...tracked.filter((p) => FIXTURE_RE.test(p))]),
  ];
  return { synthTest, synthFixture, test, fixture };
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
const execTool = (file: string, args: string[]) =>
  new Promise<{ status: number; stdout: string; stderr: string }>((done, reject) => {
    const opts = { cwd: engineDir, encoding: "utf8" as const, maxBuffer: 8 * 1024 * 1024 };
    execFile(file, args, opts, (err, stdout, stderr) => {
      const code = err === null ? 0 : err.code;
      if (typeof code !== "number") reject(err ?? new Error(`${file}: failed`));
      else done({ status: code, stdout, stderr });
    });
  });
function parseOverrides(value: unknown, label: string): Override[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) fail(`${label}: overrides must be an array.`);
  return value.map((entry: unknown) => {
    if (!isObj(entry)) fail(`${label}: override entry must be an object.`);
    const ovFiles = readStrings(entry["files"], `${label}.files`).map(compileGlob);
    const excl = entry["excludeFiles"];
    const excludeFiles =
      excl === undefined || excl === null
        ? []
        : readStrings(excl, `${label}.excludeFiles`).map(compileGlob);
    const rawRules = entry["rules"];
    if (rawRules !== undefined && rawRules !== null && !isObj(rawRules))
      fail(`${label}: override rules must be a JSON object.`);
    const rules = new Map<string, Severity>();
    if (isObj(rawRules))
      for (const [id, raw] of Object.entries(rawRules))
        rules.set(id, severityOf(raw, `${label}[${id}]`));
    return { files: ovFiles, excludeFiles, rules };
  });
}
async function printOxlintConfig(rel: string, label: string, optional = false): Promise<Printed> {
  if (optional) {
    try {
      if (!lstatSync(join(root, label)).isFile()) fail(`${label}: use a regular file.`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { rules: {}, overrides: [] };
      throw error;
    }
  }
  const args = ["--threads=1", "-c", rel, "--print-config"];
  const bin = join(engineDir, "node_modules/.bin/oxlint");
  const res = existsSync(bin)
    ? await execTool(bin, args)
    : await execTool("pnpm", ["exec", "oxlint", ...args]);
  if (res.status !== 0)
    fail(
      `${label}: oxlint --print-config failed (exit ${String(res.status)}): ${(res.stderr || res.stdout).trim()}`,
    );
  const parsed = parseObj(res.stdout, `${label} (--print-config)`);
  const rules = parsed["rules"] ?? {};
  if (!isObj(rules)) fail(`${label} (--print-config): rules must be a JSON object.`);
  return { rules, overrides: parseOverrides(parsed["overrides"], `${label} (--print-config)`) };
}
function readProtectedRules(resolvedRules: Record<string, unknown>): string[] {
  const entry = resolvedRules[POLICY_RULE];
  const msg = `${MAIN_CFG}: rules["${POLICY_RULE}"] must be active with a non-empty rules list.`;
  if (!Array.isArray(entry) || severityOf(entry, `rules["${POLICY_RULE}"]`) === "allow") fail(msg);
  const rules = isObj(entry[1]) ? entry[1]["rules"] : undefined;
  return Array.isArray(rules) && rules.length > 0
    ? readStrings(rules, `rules["${POLICY_RULE}"].rules`)
    : fail(msg);
}
function checkOverrideInvariants(
  rawOv: unknown[],
  ov: { preset: Override[]; local: Override[]; timing: Override[] },
  names: Map<string, string>,
): void {
  if ([...ov.preset, ...ov.local].some((e) => e.rules.has(POLICY_RULE)))
    fail(
      `${MAIN_CFG}: overrides must not configure ${POLICY_RULE}. Remove ${POLICY_RULE} from ${MAIN_CFG} overrides.`,
    );
  if (ov.timing.some((e) => e.rules.has(POLICY_RULE)))
    fail(
      `${TIMING_CFG}: overrides must not configure ${POLICY_RULE}. Remove ${POLICY_RULE} from ${TIMING_CFG} overrides.`,
    );
  const aliased = new Set<string>();
  ov.local.forEach((entry, i) => {
    const raw = rawOv[i];
    const rawRules = isObj(raw) && isObj(raw["rules"]) ? raw["rules"] : {};
    for (const [id, sev] of entry.rules) {
      const name = names.get(id);
      if (name !== undefined && (!Object.hasOwn(rawRules, name) || rawSev(rawRules[name]) !== sev))
        aliased.add(name);
    }
  });
  if (aliased.size > 0)
    fail(
      `${MAIN_CFG}: local overrides must use exact protected rule names (not aliases) for: ${[...aliased].join(", ")}. Replace rule aliases with their listed names in ${POLICY_RULE}.`,
    );
  for (const [label, list] of [
    ["extended preset", ov.preset],
    [TIMING_CFG, ov.timing],
  ] as const) {
    const disabled = new Set<string>();
    for (const e of list)
      for (const [id, sev] of e.rules)
        if (sev === "allow" && names.has(id)) disabled.add(names.get(id) ?? id);
    if (disabled.size > 0)
      fail(
        `${label} overrides disable protected rules: ${[...disabled].join(", ")}. Remove the disabling overrides from ${label}.`,
      );
  }
}
function checkScoped(
  rule: string,
  id: string,
  overrides: Override[],
  probes: readonly string[],
  initial = false,
): string | undefined {
  const relevant = overrides.filter((e) => e.rules.has(id));
  for (const probe of probes) {
    let active = initial;
    for (const e of relevant)
      if (e.files.some((m) => m(probe)) && !e.excludeFiles.some((m) => m(probe)))
        active = e.rules.get(id) !== "allow";
    if (!active) return `${rule} (missing on ${probe})`;
  }
  return undefined;
}
async function checkProtectedRules(rawConfig: RawConfig): Promise<void> {
  if (rawConfig.overrides !== undefined && !Array.isArray(rawConfig.overrides))
    fail(`${MAIN_CFG}: overrides must be an array.`);
  const rawOverrides = Array.isArray(rawConfig.overrides) ? rawConfig.overrides : [];
  const [resolved, timing] = await Promise.all([
    printOxlintConfig(".oxlintrc.json", MAIN_CFG),
    printOxlintConfig("tooling/test-timing/oxlint.json", TIMING_CFG, true),
  ]);
  if (resolved.overrides.length < rawOverrides.length)
    fail(`${MAIN_CFG}: oxlint --print-config returned fewer overrides.`);
  const splitAt = resolved.overrides.length - rawOverrides.length;
  const presetOv = resolved.overrides.slice(0, splitAt);
  const protectedRules = readProtectedRules(resolved.rules);
  const names = new Map(protectedRules.map((r) => [canonicalId(r), r]));
  checkOverrideInvariants(
    rawOverrides,
    { preset: presetOv, local: resolved.overrides.slice(splitAt), timing: timing.overrides },
    names,
  );
  const probes = buildProbes();
  const inactive: string[] = [];
  for (const rule of protectedRules) {
    const id = canonicalId(rule);
    const localProbes = LOCAL_PROBES.get(id);
    const [full, synth] = FIXTURE_RULES.has(id)
      ? [probes.fixture, probes.synthFixture]
      : [probes.test, probes.synthTest];
    const gap = isRootActive(resolved.rules, id, MAIN_CFG)
      ? checkScoped(rule, id, resolved.overrides, GLOBAL_PROBES, true)
      : localProbes !== undefined
        ? checkScoped(rule, id, resolved.overrides, localProbes)
        : PRESET_RULES.has(id)
          ? (checkScoped(rule, id, presetOv, full) ??
            checkScoped(rule, id, resolved.overrides, synth))
          : id.startsWith("test-timing/") && isRootActive(timing.rules, id, TIMING_CFG)
            ? undefined
            : rule;
    if (gap !== undefined) inactive.push(gap);
  }
  if (inactive.length > 0)
    fail(
      `${MAIN_CFG}: protected rules in ${POLICY_RULE} are not active at their required scope: ${[...new Set(inactive)].join(", ")}. Restore global rules at root in ${MAIN_CFG} (or its extended preset), scoped local rules in local overrides, scoped preset rules in preset overrides, and test-timing/* rules in ${TIMING_CFG}.`,
    );
}
async function checkLintedSources(): Promise<void> {
  const runList = async (bin: string, ...args: string[]) => {
    const res = await execTool(process.execPath, [join(engineDir, "node_modules", bin), ...args]);
    if (res.status !== 0) fail(`${bin} failed (exit ${String(res.status)}): ${res.stderr}`);
    return res.stdout
      .split(/\r?\n/u)
      .filter(Boolean)
      .map((p) => resolve(engineDir, p));
  };
  // Oxlint names the files it will lint; git's reading of ignore rules differs (e.g. braces).
  const [lintedList, programList] = await Promise.all([
    runList("oxlint/bin/oxlint", "--threads=1", "--debug=files", "."),
    // The TypeScript program also reaches files outside engine/ through imports.
    runList("tsrs/bin/tsrs", "--listFilesOnly"),
  ]);
  const linted = new Set(lintedList);
  const tracked = ls("--cached -- engine/")
    .filter((p) => /\.[cm]?[jt]sx?$/u.test(p))
    .map((p) => join(root, p))
    .filter(existsSync);
  const skipped = [...new Set([...tracked, ...programList.filter((p) => !p.endsWith(".json"))])]
    .filter((p) => !p.split(sep).includes("node_modules") && !linted.has(p))
    .map((p) => relative(root, p));
  if (skipped.length > 0)
    fail(
      `Oxlint skips these sources, so it does not type-check them: ${skipped.join(", ")}. Remove the matching .gitignore or .eslintignore rule, or keep imported sources under engine/.`,
    );
}
function checkNestedConfigs(): void {
  const allowed = new Map<string, string>();
  for (const file of files) {
    if (!file.startsWith(".swarmready/oxlint-nested/")) continue;
    if (!file.endsWith(".json")) fail(`${file}: use a JSON allowlist fragment.`);
    const { path: p, sha256: s, reason: r } = readJson(file);
    if (
      typeof p !== "string" ||
      typeof s !== "string" ||
      !/^[a-f0-9]{64}$/u.test(s) ||
      typeof r !== "string" ||
      r.trim() === "" ||
      allowed.has(p)
    )
      fail(`${file}: provide a unique path, sha256 and nonempty reason.`);
    allowed.set(p, s);
  }
  for (const file of files) {
    if (!file.startsWith("engine/") || file === MAIN_CFG || !NESTED_RE.test(basename(file)))
      continue;
    const digest = createHash("sha256").update(readRegular(file)).digest("hex");
    if (allowed.get(file) !== digest)
      fail(
        `${file}: remove the nested config or add a reviewed .swarmready/oxlint-nested/ JSON fragment with path, sha256 ${digest}, and reason.`,
      );
    allowed.delete(file);
  }
  if (allowed.size > 0)
    fail(`Remove stale nested Oxlint allowlist entries: ${[...allowed.keys()].join(", ")}.`);
}

const config = readJson(MAIN_CFG) as RawConfig;
for (const opt of ["typeAware", "typeCheck"] as const)
  if (config.options?.[opt] !== true) fail(`${MAIN_CFG}: set options.${opt} to true.`);
// Oxlint does not type-check a file it skips, so nothing may hide a tracked source file from it.
if (JSON.stringify(config.ignorePatterns) !== '["**/node_modules/**"]')
  fail(`${MAIN_CFG}: set ignorePatterns to ["**/node_modules/**"].`);
const [pRes, lRes] = await Promise.allSettled([checkProtectedRules(config), checkLintedSources()]);
if (pRes.status === "rejected") throw pRes.reason;
if (lRes.status === "rejected") throw lRes.reason;
checkNestedConfigs();
