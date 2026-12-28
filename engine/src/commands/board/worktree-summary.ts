import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  type Stats,
} from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

import { preference, runGit, spawnTextExec, type Policy, type YamlMap } from "../../core/entry.ts";
import { strip } from "../../core/yaml.ts";
import { JsonDecodeError } from "../landing/forge/errors.ts";
import {
  isDict,
  isList,
  PyFloat,
  PyInt,
  pyJsonLoads,
  type PyJson,
} from "../landing/forge/py-json.ts";
import { Defer } from "../review/report-text.ts";
import { deferNow } from "../selection/types.ts";
import { deferralReason } from "../shared/result.ts";

const SUMMARY_PREFIX = ".worktrees-";
const ADVISORY_PREFIX = "worktree-advisory-";
const SUMMARY_TTL_SECONDS = 3600;
const SUMMARY_MAX_BYTES = 64 * 1024;
const GIT_SECONDS = 2;
const DEFAULT_MIN_IDLE_HOURS = 24;
const DEFAULT_ADVISE_OVER = 20;
const REFRESH_SUMMARY =
  "refresh worktree eligibility from the repository checkout with orch.py worktrees";

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export type SummaryInput = {
  cwd: string;
  assetsPath: string;
  env?: Readonly<Record<string, string | undefined>> | undefined;
  repo?: string | undefined;
  assets?: YamlMap | undefined;
  policy?: (() => Policy) | undefined;
  now?: number | undefined;
};

type LoadedSummary = { kind: "missing" } | { kind: "invalid" } | { kind: "data"; value: PyJson };

function plainPath(path: string): string {
  if (path.startsWith("~") || path.startsWith("//")) deferNow("path form needs Python");
  return path;
}

function resolvePath(path: string): string | undefined {
  const abs = resolve(plainPath(path));
  try {
    return realpathSync(abs);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
    if (lstatSync(abs, { throwIfNoEntry: false }) !== undefined)
      deferNow("dangling symlink path needs Python");
    const parent = dirname(abs);
    if (parent === abs) return abs;
    const resolvedParent = resolvePath(parent);
    return resolvedParent === undefined ? undefined : join(resolvedParent, basename(abs));
  }
}

function pathKey(path: string): string {
  return createHash("sha256").update(path).digest("hex").slice(0, 16);
}

function safeSummaryFile(info: Stats, uid: number, external: boolean): boolean {
  return (
    info.isFile() &&
    info.nlink === 1 &&
    info.size <= SUMMARY_MAX_BYTES &&
    info.uid === uid &&
    (external ? (info.mode & 0o7777) === 0o600 : (info.mode & 0o077) === 0)
  );
}

function checkUtf8Bytes(bytes: Buffer): string {
  const head = bytes.subarray(0, 4);
  if (
    bytes.length >= 2 &&
    (head.includes(0) ||
      (bytes[0] === 0xff && bytes[1] === 0xfe) ||
      (bytes[0] === 0xfe && bytes[1] === 0xff))
  ) {
    deferNow("non-UTF-8 JSON encoding needs Python");
  }
  const body =
    bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf
      ? bytes.subarray(3)
      : bytes;
  try {
    return utf8.decode(body);
  } catch {
    return deferNow("non-UTF-8 JSON bytes need Python");
  }
}

function readSummaryFile(path: string, external: boolean): LoadedSummary {
  const uid = process.getuid?.();
  if (uid === undefined) deferNow("worktree summary uid check needs Python");
  let linfo: Stats;
  try {
    linfo = lstatSync(path);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? { kind: "missing" }
      : { kind: "invalid" };
  }
  if (!safeSummaryFile(linfo, uid, external)) return { kind: "invalid" };
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? { kind: "missing" }
      : { kind: "invalid" };
  }
  let bytes: Buffer;
  try {
    if (!safeSummaryFile(fstatSync(fd), uid, external)) return { kind: "invalid" };
    const buffer = Buffer.alloc(SUMMARY_MAX_BYTES + 1);
    let size = 0;
    for (let got = 1; got > 0 && size < buffer.length; size += got)
      got = readSync(fd, buffer, size, buffer.length - size, size);
    if (size > SUMMARY_MAX_BYTES) return { kind: "invalid" };
    bytes = buffer.subarray(0, size);
  } catch {
    return { kind: "invalid" };
  } finally {
    closeSync(fd);
  }
  const text = checkUtf8Bytes(bytes);
  try {
    return { kind: "data", value: pyJsonLoads(text, false, true) };
  } catch (error) {
    if (error instanceof JsonDecodeError) return { kind: "invalid" };
    if (error instanceof Defer) return deferNow(error.message);
    throw error;
  }
}

function summaryLocation(
  input: SummaryInput,
  assetsDir: string,
): { path: string; identity: string } | undefined {
  const target = input.repo !== undefined && input.repo !== "" ? input.repo : ".";
  const vars = input.env ?? process.env;
  const git = runGit(
    spawnTextExec,
    ["-C", target, "rev-parse", "--path-format=absolute", "--git-common-dir"],
    {
      cwd: resolve(input.cwd),
      env: { ...vars, GIT_OPTIONAL_LOCKS: "0" },
      keepEnv: ["GIT_*"],
      timeoutMs: GIT_SECONDS * 1000,
    },
  );
  if (git.code !== 0) return undefined;
  let raw: string;
  try {
    raw = utf8.decode(git.stdoutBytes);
  } catch {
    return deferNow("git common directory is not UTF-8");
  }
  const trimmed = strip(raw.replaceAll("\r\n", "\n").replaceAll("\r", "\n"));
  const common = trimmed === "" ? resolve(input.cwd) : resolve(input.cwd, trimmed);
  const resolvedCommon = resolvePath(common);
  if (resolvedCommon === undefined) return undefined;
  const identity = createHash("sha256").update(resolvedCommon).digest("hex");
  return { path: join(assetsDir, `${SUMMARY_PREFIX}${identity}.json`), identity };
}

function cwdMatches(eligible: readonly PyJson[], cwdInput: string): boolean | undefined {
  if (eligible.some((item) => isDict(item) || isList(item))) return undefined;
  const keys = new Set<string>();
  for (const item of eligible) if (typeof item === "string") keys.add(item);
  let cwd: string;
  try {
    cwd = realpathSync(resolve(cwdInput));
  } catch {
    return undefined;
  }
  for (let folder = cwd; ;) {
    if (keys.has(pathKey(folder))) return true;
    const parent = dirname(folder);
    if (parent === folder) return false;
    folder = parent;
  }
}

function freshTimestamp(
  data: ReadonlyMap<string, PyJson>,
  now: number,
  ttl: number,
): number | false | undefined {
  if (!data.has("min_idle_hours")) return undefined;
  const hours = data.get("min_idle_hours");
  const hoursMatch =
    hours === DEFAULT_MIN_IDLE_HOURS ||
    (hours instanceof PyFloat && hours.value === DEFAULT_MIN_IDLE_HOURS);
  if (!hoursMatch) return false;
  if (!data.has("at")) return undefined;
  const at = data.get("at");
  if (at instanceof PyInt) return deferNow("worktree summary timestamp needs Python");
  const atSeconds =
    typeof at === "number"
      ? at
      : at instanceof PyFloat
        ? at.value
        : typeof at === "boolean"
          ? Number(at)
          : undefined;
  if (atSeconds === undefined) return undefined;
  const age = now - atSeconds;
  return age >= 0 && age < ttl ? atSeconds : false;
}

type FreshSummary = { at: number; advice: string | undefined };

function summaryTtl(data: ReadonlyMap<string, PyJson>): number | undefined {
  const raw = data.get("ttl_seconds");
  if (raw === undefined) return SUMMARY_TTL_SECONDS;
  const ttl = raw instanceof PyFloat ? raw.value : raw;
  if (typeof ttl === "number" && Number.isInteger(ttl) && ttl > 0) return ttl;
  return undefined;
}

function summaryAdvice(
  data: PyJson,
  identity: string,
  cwdInput: string,
  now: number,
): FreshSummary | string | undefined {
  if (!isDict(data) || data.get("repo") !== identity) return undefined;
  const schema = data.get("schema");
  if (schema !== undefined && schema !== 1) return undefined;
  const ttl = summaryTtl(data);
  if (ttl === undefined) return undefined;
  const rawCount = data.get("count");
  if (rawCount instanceof PyInt) return rawCount.value <= 0n ? undefined : REFRESH_SUMMARY;
  if (typeof rawCount !== "number" || rawCount < 0) return undefined;
  const eligible = data.get("eligible");
  if (!isList(eligible) || eligible.length !== rawCount)
    return rawCount === 0 ? undefined : REFRESH_SUMMARY;
  const inside = cwdMatches(eligible, cwdInput);
  if (inside === undefined) return undefined;
  const count = inside ? rawCount - 1 : rawCount;
  const at = freshTimestamp(data, now, ttl);
  if (at === false) return !data.has("ttl_seconds") && count > 0 ? REFRESH_SUMMARY : undefined;
  if (at === undefined) return undefined;
  const advice =
    count > DEFAULT_ADVISE_OVER
      ? `${count} worktrees can be retired; from the repository checkout run orch.py worktrees --retire`
      : undefined;
  return { at, advice };
}

function mightHaveSummary(dir: string, prefix: string): boolean {
  try {
    return readdirSync(dir).some((name) => name.startsWith(prefix));
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

function advisoryLocation(
  input: SummaryInput,
  assetsDir: string,
  override: string | false | undefined,
) {
  if (override === false) return undefined;
  const env = input.env ?? process.env;
  const home = env.HOME ?? "";
  if (typeof override === "string" && override !== "") {
    const fromHome = override === "~" || override.startsWith("~/");
    if (fromHome && !isAbsolute(home)) return undefined;
    const path = fromHome ? join(home, override.slice(1)) : resolve(assetsDir, override);
    return { path, dir: dirname(path), prefix: basename(path) };
  }
  const xdg = env.XDG_STATE_HOME ?? "";
  const state = isAbsolute(xdg) ? xdg : isAbsolute(home) ? join(home, ".local", "state") : "";
  if (state === "") return undefined;
  return { path: undefined, dir: join(state, "swarmready"), prefix: ADVISORY_PREFIX };
}

function loadAdvice(
  path: string,
  context: { identity: string; cwd: string; now: number; hasRepo: boolean },
  external: boolean,
  hasAlternative = false,
) {
  try {
    const loaded = readSummaryFile(path, external);
    if (loaded.kind === "data")
      return summaryAdvice(loaded.value, context.identity, context.cwd, context.now);
    return loaded.kind === "missing" && !external && context.hasRepo ? REFRESH_SUMMARY : undefined;
  } catch (error) {
    if ((external || hasAlternative) && deferralReason(error) !== undefined) return undefined;
    throw error;
  }
}

export function readWorktreeAdvisory(input: SummaryInput): string | undefined {
  const override = input.assets && preference(input.assets, "worktree_advisory_path");
  if (
    override !== undefined &&
    override !== false &&
    (typeof override !== "string" || override === "")
  )
    return "invalid preferences.worktree_advisory_path in assets.yaml. Set it to false or a file path";
  const hasRepo = input.repo !== undefined && input.repo !== "";
  const resolvedAssets = resolvePath(resolve(input.cwd, plainPath(input.assetsPath)));
  if (resolvedAssets === undefined) return undefined;
  const assetsDir = dirname(resolvedAssets);
  const advisory = advisoryLocation(input, assetsDir, override);
  if (
    !hasRepo &&
    !mightHaveSummary(assetsDir, SUMMARY_PREFIX) &&
    (advisory === undefined || !mightHaveSummary(advisory.dir, advisory.prefix))
  )
    return undefined;
  checkSummaryPolicy(input);
  const location = summaryLocation(input, assetsDir);
  if (location === undefined) return undefined;
  return readSources(location, advisory, input, hasRepo);
}

function checkSummaryPolicy(input: SummaryInput): void {
  if (input.assets !== undefined && preference(input.assets, "worktrees") !== undefined) {
    deferNow("worktree preferences need Python");
  }
  const policy = input.policy?.();
  if (
    policy !== undefined &&
    (policy.fields.has("Worktrees") || policy.invalidFields.has("Worktrees"))
  )
    deferNow("repository policy overrides worktree options");
}

function readSources(
  location: { path: string; identity: string },
  advisory: ReturnType<typeof advisoryLocation>,
  input: SummaryInput,
  hasRepo: boolean,
): string | undefined {
  const context = {
    identity: location.identity,
    cwd: input.cwd,
    now: input.now ?? Date.now() / 1000,
    hasRepo,
  };
  const extra =
    advisory &&
    loadAdvice(
      advisory.path ?? join(advisory.dir, `${ADVISORY_PREFIX}${location.identity}.json`),
      context,
      true,
    );
  const external = typeof extra === "object" ? extra : undefined;
  const local = loadAdvice(location.path, context, false, external !== undefined);
  if (typeof local === "object")
    return external && external.at > local.at ? external.advice : local.advice;
  return external ? external.advice : local;
}
