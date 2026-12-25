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
import { basename, dirname, join, resolve } from "node:path";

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

function safeSummaryFile(info: Stats, uid: number): boolean {
  return (
    info.isFile() &&
    info.nlink === 1 &&
    info.size <= SUMMARY_MAX_BYTES &&
    info.uid === uid &&
    (info.mode & 0o077) === 0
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

function readSummaryFile(path: string): LoadedSummary {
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
  if (!safeSummaryFile(linfo, uid)) return { kind: "invalid" };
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
    if (!safeSummaryFile(fstatSync(fd), uid)) return { kind: "invalid" };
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

function isFreshSummary(data: ReadonlyMap<string, PyJson>, now: number): boolean | undefined {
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
  return age >= 0 && age < SUMMARY_TTL_SECONDS;
}

function summaryAdvice(
  data: PyJson,
  identity: string,
  cwdInput: string,
  now: number,
): string | undefined {
  if (!isDict(data) || data.get("repo") !== identity) return undefined;
  const rawCount = data.get("count");
  if (rawCount instanceof PyInt) return rawCount.value <= 0n ? undefined : REFRESH_SUMMARY;
  if (typeof rawCount !== "number" || rawCount <= 0) return undefined;
  const eligible = data.get("eligible");
  if (!isList(eligible) || eligible.length !== rawCount) return REFRESH_SUMMARY;
  const inside = cwdMatches(eligible, cwdInput);
  if (inside === undefined) return undefined;
  const count = inside ? rawCount - 1 : rawCount;
  if (count === 0) return undefined;
  const fresh = isFreshSummary(data, now);
  if (fresh === undefined) return undefined;
  if (!fresh) return REFRESH_SUMMARY;
  if (count > DEFAULT_ADVISE_OVER) {
    return `${count} worktrees can be retired; from the repository checkout run orch.py worktrees --retire`;
  }
  return undefined;
}

export function readWorktreeAdvisory(input: SummaryInput): string | undefined {
  const hasRepo = input.repo !== undefined && input.repo !== "";
  const resolvedAssets = resolvePath(resolve(input.cwd, plainPath(input.assetsPath)));
  if (resolvedAssets === undefined) return undefined;
  const assetsDir = dirname(resolvedAssets);
  if (!hasRepo) {
    try {
      if (!readdirSync(assetsDir).some((name) => name.startsWith(SUMMARY_PREFIX))) return undefined;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    }
  }
  if (input.assets !== undefined && preference(input.assets, "worktrees") !== undefined) {
    deferNow("worktree preferences need Python");
  }
  if (input.policy !== undefined) {
    let policy: Policy;
    try {
      policy = input.policy();
    } catch (error) {
      const reason = deferralReason(error);
      if (reason !== undefined) deferNow(reason);
      throw error;
    }
    if (policy.fields.has("Worktrees") || policy.invalidFields.has("Worktrees")) {
      deferNow("repository policy overrides worktree options");
    }
  }
  const location = summaryLocation(input, assetsDir);
  if (location === undefined) return undefined;
  const loaded = readSummaryFile(location.path);
  if (loaded.kind === "missing") return hasRepo ? REFRESH_SUMMARY : undefined;
  if (loaded.kind === "invalid") return undefined;
  return summaryAdvice(loaded.value, location.identity, input.cwd, input.now ?? Date.now() / 1000);
}
