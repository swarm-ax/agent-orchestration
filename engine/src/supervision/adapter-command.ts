// How the zero-token supervisor (#1580) runs a configured command: an argv list with no shell, a
// minimal environment, a deadline and an output cap. Failure reasons are written here: adapter
// output is never echoed, since it may hold secrets.
import { runBounded } from "../host/discovery-process.ts";
import { pythonRegex } from "../parity/regex.ts";

/** A stable code and a one-line reason. */
export interface AdapterFailure {
  readonly code: string;
  readonly reason: string;
}

export interface CommandSettings {
  command: readonly string[] | undefined;
  /** The key is set but is not a valid argv list. */
  invalid: AdapterFailure | undefined;
}

export type Env = Readonly<Record<string, string | undefined>>;

// Python `str.isprintable()`.
const PRINTABLE = pythonRegex(String.raw`^(?:[^\p{C}\p{Z}]| )+\Z`, "u");

/** 1 to 32 non-empty printable strings; `check` applies the same rule in both engines. */
export function isArgv(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.length <= 32 &&
    value.every((arg) => typeof arg === "string" && PRINTABLE.test(arg))
  );
}

const PASSED = ["PATH", "HOME", "LANG", "LC_ALL", "TMPDIR", "XDG_RUNTIME_DIR"];

export type AdapterRun = { ok: true; stdout: string } | { ok: false; failure: AdapterFailure };

/** Run `argv`; a failure's code is `<kind>-timeout`, `-output-too-large` or `-exit`. */
export function runAdapter(
  kind: "snapshot" | "delivery",
  argv: readonly string[],
  options: { env: Env; timeoutSeconds: number; maxBytes: number; input?: string },
): AdapterRun {
  const env: Record<string, string> = {};
  for (const name of PASSED) {
    const value = options.env[name];
    if (value !== undefined) env[name] = value;
  }
  const run = runBounded(argv[0] ?? "", argv.slice(1), {
    env,
    ...(options.input === undefined ? {} : { input: options.input }),
    timeoutMs: options.timeoutSeconds * 1000,
    maxBytes: options.maxBytes,
  });
  const fail = (code: string, reason: string): AdapterRun => ({
    ok: false,
    failure: { code: `${kind}-${code}`, reason },
  });
  if (run.errorCode === "ETIMEDOUT")
    return fail("timeout", `no result within ${options.timeoutSeconds}s`);
  if (run.errorCode === "ENOBUFS")
    return fail("output-too-large", `more than ${options.maxBytes} bytes of output`);
  if (run.status !== 0)
    return fail(
      "exit",
      run.status === null ? `ended by ${run.signal ?? run.errorCode}` : `exit status ${run.status}`,
    );
  if (run.errorCode !== undefined) return fail("exit", `input or output failed: ${run.errorCode}`);
  return { ok: true, stdout: run.stdout };
}
