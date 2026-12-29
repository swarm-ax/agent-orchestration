import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const STRICT_UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const HOST_PATH_RE =
  /(?:^|[^A-Za-z0-9_.~-])(?:file:\/\/(?:localhost|127\.0\.0\.1)?(?=\/))?(?:\/(?:dev|proc|sys|srv|boot|lib|lib64|bin|sbin|snap|media|run|root|etc|opt|usr|mnt|private|Volumes|Users|home|var|tmp)(?:\/|$|[^A-Za-z0-9_.-])|[A-Za-z]:[\\/])/u;
const DATE_RE =
  /(?:^|[^0-9])\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?)?(?=[^0-9]|$)/u;
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_BUFFER = 4 * 1024 * 1024;

type OracleOptions = {
  env?: NodeJS.ProcessEnv;
  input?: string | Buffer;
  timeoutMs?: number;
  maxBuffer?: number;
};

export function pythonOracleMode(env: NodeJS.ProcessEnv = process.env): "run" | "skip" {
  return env["AO_ALLOW_PYTHON"] === "0" ? "skip" : "run";
}

export function runPythonOracle(args: string[], opts: OracleOptions = {}): Buffer {
  try {
    return execFileSync("python3", args, {
      env: opts.env ?? process.env,
      input: opts.input,
      maxBuffer: opts.maxBuffer ?? DEFAULT_MAX_BUFFER,
      timeout: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      killSignal: "SIGKILL",
    });
  } catch (error) {
    const orig = error as NodeJS.ErrnoException;
    if (orig.code === "ENOENT") {
      const wrapped = new Error(
        "python3 not found; set AO_ALLOW_PYTHON=0 to skip the live oracle explicitly",
        { cause: error },
      ) as NodeJS.ErrnoException;
      wrapped.code = orig.code;
      throw wrapped;
    }
    throw error;
  }
}

export function decodeUtf8Strict(bytes: Buffer): string {
  const text = STRICT_UTF8.decode(bytes);
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    throw new Error("unexpected UTF-8 BOM in oracle or golden bytes");
  }
  return text;
}

export function assertCleanGoldenText(text: string): void {
  if (HOST_PATH_RE.test(text) || DATE_RE.test(text)) {
    throw new Error("golden fixture contains disallowed host path or date");
  }
}

function checkDecodedClean(value: unknown): void {
  if (typeof value === "string") {
    assertCleanGoldenText(value);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach(checkDecodedClean);
    return;
  }
  if (value !== null && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      assertCleanGoldenText(key);
      checkDecodedClean(item);
    }
  }
}

export function readGolden<T>(fixturePath: string): T {
  const text = decodeUtf8Strict(readFileSync(fixturePath));
  assertCleanGoldenText(text);
  const parsed = JSON.parse(text) as T;
  checkDecodedClean(parsed);
  return parsed;
}
