import { lstatSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

import {
  loadAssets,
  loadPolicy,
  markDecimal,
  runGit,
  spawnTextExec,
  type AssetsLoad,
  type FieldCheck,
  type Policy,
  type PolicyFile,
  type YamlMap,
  type YamlValue,
} from "../../core/entry.ts";
import { parseYaml, strip } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { casefold } from "../../plan-catalog/states.ts";
import { readRegularFile } from "../../regular-file.ts";
import { JsonDecodeError } from "../landing/forge/errors.ts";
import { isDict, pyJsonLoads, type PyObject } from "../landing/forge/py-json.ts";
import { deferNow } from "./types.ts";

export { skillFile } from "../../skill-dir.ts";

const absent = new Set(["ENOENT", "ENOTDIR"]);
// The shared YAML reader folds `2.0` into the integer 2; Python keeps it a float (invalid), so
// such a threshold is quoted before parsing. Forms this cannot recognize defer, as does any
// character outside printable ASCII on its line: the two readers trim Unicode spaces apart.
const floatCount = pythonRegex(
  String.raw`(orchestrator_min_(?:phases|children|hours)["']?[ \t]*:[ \t]*)([-+]?[0-9]+(?:\.[0-9]*)?(?:[eE][-+]?[0-9]+)?)(?=[ \t\r]*(?:[#,}\n]|$))`,
);
const oddThreshold = pythonRegex(
  String.raw`orchestrator_min_(?:phases|children|hours)(?!["']?[ \t]*:[ \t]*[^ \t&*!|>#\r\n])|orchestrator_min_[^\n]*[^\t\r\n -~]|[^\t\r\n -~][^\n]*orchestrator_min_|\r(?!\n)`,
);
const isFloat = (number: string): boolean =>
  number.includes(".") || number.toLowerCase().includes("e");
// `split` yields [text, key, number, text, …].
const quoteFloats = (text: string): string =>
  text
    .split(floatCount)
    .map((part, at) => (at % 3 === 2 && isFloat(part) ? `"${part}"` : part))
    .join("");

/** Reads raw bytes once; missing files yield `undefined`, read errors defer cleanly. */
function readOptionalBytes(file: string, missing = absent): Buffer | undefined {
  try {
    return readRegularFile(file);
  } catch (error) {
    if (missing.has((error as NodeJS.ErrnoException).code ?? "")) return undefined;
    return deferNow("assets need Python to read");
  }
}

function assetsMapping(load: AssetsLoad): YamlMap {
  // Python's own message names the path, which the call record must not hold.
  if (!load.ok)
    return deferNow(
      load.reason === "unreadable" ? "assets need Python to read" : "assets are not a mapping",
    );
  requireDistinctPools(load.assets.get("providers"));
  return load.assets;
}

function checkThresholdSyntax(text: string): void {
  if (oddThreshold.test(text)) deferNow("surface threshold form");
}

/** Parsed assets.yaml; a missing file is empty, and anything Python would reject defers. */
export function readAssets(path: string, readBytes = readOptionalBytes): YamlMap {
  return assetsMapping(
    loadAssets(
      path,
      (file) => {
        const bytes = readBytes(file);
        if (bytes === undefined) return undefined;
        const text = bytes.toString("utf8");
        checkThresholdSyntax(text);
        const quoted = quoteFloats(text);
        return quoted === text ? bytes : Buffer.from(quoted);
      },
      true,
    ),
  );
}

/** Surface consumes typed preferences and passes the source along to the gate writer. */
export function readSurfaceAssets(path: string): { map: YamlMap; text: string } {
  const bytes = readOptionalBytes(path, new Set(["ENOENT"]));
  if (bytes === undefined) return { map: new Map(), text: "" };
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return {
      map: assetsMapping({ ok: false, reason: "unreadable", message: "" }),
      text: "",
    };
  }
  checkThresholdSyntax(text);
  const value = parseYaml(text, {
    pythonNumerals: true,
    exactIntegers: true,
    wholeDecimal: markDecimal,
  });
  const map = assetsMapping(
    value === null || value instanceof Map
      ? { ok: true, assets: value instanceof Map ? value : new Map<string, YamlValue>() }
      : { ok: false, reason: "not-a-mapping", message: "" },
  );
  return { map, text };
}

/** Python refuses a provider id listed twice, ignoring case. */
function requireDistinctPools(providers: unknown): void {
  const ids = (Array.isArray(providers) ? providers : []).flatMap((pool: unknown) => {
    const id: unknown = pool instanceof Map ? pool.get("id") : undefined;
    return typeof id === "string" && id !== "" ? [casefold(id)] : [];
  });
  if (new Set(ids).size < ids.length) deferNow("duplicate provider ID");
}

/** Git checkout root of `cwd`, or `cwd` itself outside a checkout (`_default_repo_dir`). */
export function checkoutRoot(
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
  keepEnv?: readonly string[],
): string {
  const result = runGit(spawnTextExec, ["rev-parse", "--show-toplevel"], {
    cwd: resolve(cwd),
    env,
    ...(keepEnv === undefined ? {} : { keepEnv }),
  });
  const root = result.code === 0 ? strip(result.stdout) : "";
  return statSync(root, { throwIfNoEntry: false })?.isDirectory() === true ? root : resolve(cwd);
}

// Strings are kept and a float becomes an object no integer option accepts.
const jsonToken = pythonRegex(
  String.raw`("(?:[^"\\]|\\.)*"|-?(?:Infinity|NaN)|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][-+]?[0-9]+)?)`,
);
const markFloat = (token: string): string => {
  if (token.startsWith('"')) return token;
  // NaN, Infinity and overflowing numbers have no JSON spelling to keep their Python type.
  if (!Number.isFinite(Number(token))) deferNow("non-finite JSON number");
  return isFloat(token) ? `{"\\u0000float":${token}}` : token;
};

/**
 * Whether `raw` may hold a number that needs marking, outside every string: a float (`.`, `e` or
 * `E` after a digit), a non-finite constant, or 200 digits in a row. One pass, not a regex: this
 * runs on every ledger row, and a timestamp's seconds must not send it down the slow path.
 */
function mayMark(raw: string): boolean {
  let digits = 0;
  for (let at = 0; at < raw.length; at++) {
    const code = raw.charCodeAt(at);
    if (code === 34) {
      at = closingQuote(raw, at);
      if (at < 0) return false;
      digits = 0;
    } else if (code >= 48 && code <= 57) {
      if (++digits === 200) return true;
    } else {
      if (digits > 0 && (code === 46 || code === 69 || code === 101)) return true;
      // The `N` of `NaN` and the `I` of `Infinity`.
      if (code === 78 || code === 73) return true;
      digits = 0;
    }
  }
  return false;
}

/** The quote that ends the string opened at `open`; -1 when none does, which is invalid JSON. */
function closingQuote(raw: string, open: number): number {
  for (let at = raw.indexOf('"', open + 1); at > 0; at = raw.indexOf('"', at + 1)) {
    let slashes = 0;
    while (raw.charCodeAt(at - 1 - slashes) === 92) slashes++;
    if (slashes % 2 === 0) return at;
  }
  return -1;
}

/** Python `json.loads` with floats told apart from integers; `undefined` when invalid. */
export function parseJson(raw: string, allowNulValues = false): unknown {
  // An escaped NUL could spell the float wrapper's key.
  if (raw.includes("\\u0000")) {
    if (!allowNulValues) deferNow("escaped NUL in JSON");
    for (let at = raw.indexOf('"'); at >= 0; at = raw.indexOf('"', at + 1)) {
      const end = closingQuote(raw, at);
      if (end < 0) return undefined;
      if (
        raw.slice(at, end).includes("\\u0000") &&
        raw
          .slice(end + 1)
          .trimStart()
          .startsWith(":")
      )
        deferNow("escaped NUL in JSON");
      at = end;
    }
  }
  const text = mayMark(raw)
    ? raw
        .split(jsonToken)
        .map((part, at) => (at % 2 === 1 ? markFloat(part) : part))
        .join("")
    : raw;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/** A policy JSON mapping, with numbers kept as their Python types for option validation. */
export function parsePolicyJsonObject(raw: string): PyObject | undefined {
  try {
    const value = pyJsonLoads(raw, false, true);
    return isDict(value) ? value : undefined;
  } catch (error) {
    if (error instanceof JsonDecodeError) return undefined;
    throw error;
  }
}

/**
 * `.agents/orchestration.md` or the AGENTS.md section, read the way Python reads it. A read
 * Python reports as an error (dangling link, ENOTDIR, non-file, no permission, bad UTF-8) ends
 * in `errors` starting `cannot read `, whose text is not Python's. `seen` gets each text read.
 */
export function readPolicy(
  dir: string,
  check: FieldCheck,
  strict: boolean,
  full = false,
  seen?: (text: string) => void,
): Policy {
  const read = (file: PolicyFile): Uint8Array | undefined => {
    const path = join(dir, file);
    try {
      const info = statSync(path);
      if (info.isFile() && (info.mode & 0o444) !== 0) {
        const bytes = readRegularFile(path);
        seen?.(bytes.toString("utf8"));
        return strict ? (new TextDecoder("utf-8", { fatal: true }).decode(bytes), bytes) : bytes;
      }
    } catch (error) {
      const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
      if (missing && lstatSync(path, { throwIfNoEntry: false }) === undefined) return undefined;
    }
    throw new Error("unreadable");
  };
  return loadPolicy(dir, read, check, full);
}
