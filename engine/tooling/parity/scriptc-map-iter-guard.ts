// scriptc lowers for...of over a Map's entries iterator (`for (const [k, v] of map)`, `map.entries()`,
// assignment and pair heads, `map ?? []`) to iterKey and iterValue at the loop's location. Under
// --optimization release and speed that loop truncates decimals on * / % (also inside an inlined
// helper) and crashes on destructured entries: https://github.com/vercel-labs/scriptc/issues/5798,
// provisional home https://github.com/swarm-ax/swarmready/issues/775. native-build.ts fails closed on
// such a loop in a native entry's IR. Remove the Map check once #5798 is verified fixed upstream
// with value-exact output for both repros in release AND speed. The Intl check shares the IR emit.
import { spawn } from "node:child_process";
import { closeSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import process from "node:process";

export const MAP_ITER_ACTION =
  "action: iterate the Map with map.values(), map.keys() + map.get(), map.forEach((v, k) => ...), or a copy (Array.from(map), or [...map] where scriptc cannot lower Array.from) for a small map with an early exit, not for...of map or map.entries() (https://github.com/vercel-labs/scriptc/issues/5798, https://github.com/swarm-ax/swarmready/issues/775)";
export const SPAWN_RES_ACTION =
  "action: read proc.stdout and proc.stderr directly into a plain object literal (e.g. { status: proc.status, stdout: proc.stdout, stderr: proc.stderr, error: proc.error }) instead of coercing SpawnSyncReturns<Buffer> to a plain record";
export const INTL_ACTION =
  "Replace Intl in the native graph with an ICU-free implementation. The linux-arm64-gnu and linux-*-musl runtime packs carry no ICU.";
const REPEAT =
  "repeat locally: cd engine && pnpm exec node tooling/native-build.ts --coverage-only";
const FORMAT = "action: update tooling/parity/scriptc-map-iter-guard.ts to the IR format";
/** Upper bound for one `--emit ir`; the native entry takes about a minute in CI. */
const EMIT_TIMEOUT_MS = 600_000;
// Exactly the helpers scriptc emits once per element type for [...map], Array.from(map) and
// map.forEach: they carry their first caller's location and compile correctly (the guard's test runs
// them). Each takes the Map first, as `m` or (collection.ingest) `source`. A user method can only match
// the name with a quoted name in a class named map or collection, and its first parameter is `this`.
const HELPER = /^%(?:map\.(?:entries|forEach|keys|values)|collection\.ingest)\.[0-9a-f]{12}$/u;
// A module function and a class method in an imported module, named like the engine's own code.
const CANARY_LOOPS = [
  "export function sum(m: Map<string, number>): number {",
  "  let s = 0;",
  "  for (const [, w] of m) s += w * 2;",
  "  return s;",
  "}",
  "export class Box {",
  '  #m = new Map<string, number>([["a", 1.5]]);',
  "  total(): number {",
  "    let s = 0;",
  "    for (const [k, w] of this.#m) s += w + k.length;",
  "    return s;",
  "  }",
  "}",
].join("\n");
const CANARY =
  'import { spawnSync } from "node:child_process";\n' +
  'import { Box, sum } from "./map-iter-loops.ts";\n' +
  'console.log(sum(new Map([["a", 1.5]])), new Box().total());\n' +
  'console.log(new Intl.NumberFormat("en").format(1));\n' +
  'const spawnResCoerce = (): { stdout: Buffer } => spawnSync("true");\n' +
  "console.log(spawnResCoerce().stdout.length);\n";

type Loc = { file: string; start: number; end: number };
export type MapIterLoop = { file: string; line: number };
type IntlSite = Loc & { member: string };
const malformed = (what: string) => new Error(`scriptc IR ${what}; ${FORMAT}`);

function isLoc(value: unknown): value is Loc {
  const loc = value as Partial<Loc> | null;
  return typeof loc?.file === "string" && Number.isInteger(loc.start) && Number.isInteger(loc.end);
}

function isHelper(name: string, params: unknown): boolean {
  const first = (Array.isArray(params) ? params[0] : undefined) as
    | { name?: unknown; type?: { kind?: unknown } }
    | undefined;
  const map = name.startsWith("%map.") ? "m" : "source";
  return HELPER.test(name) && first?.name === map && first.type?.kind === "map";
}

function isSpawnResMembersHelper(name: string, params: unknown): boolean {
  const first = (Array.isArray(params) ? params[0] : undefined) as
    | { type?: { kind?: unknown } }
    | undefined;
  return name.startsWith("%builtin.members.") && first?.type?.kind === "spawnRes";
}

// scriptc coverage accepts supported Intl calls. Their lowered runtime calls carry the icu prefix.
function intlSite(fn: unknown, loc: unknown): IntlSite | undefined {
  if (typeof fn !== "string") throw malformed("has a libCall without a function name");
  if (!fn.startsWith("icu.")) return;
  if (!isLoc(loc) || loc.start < 0 || loc.end < loc.start)
    throw malformed(`has no valid location for ${fn}`);
  const member = /^icu\.(dateTimeFormat|listFormat|numberFormat)(?:[A-Z]|$)/u.exec(fn)?.[1];
  const name =
    member === undefined ? fn : `Intl.${member.charAt(0).toUpperCase()}${member.slice(1)}`;
  return { ...loc, member: name };
}

function irFunctions(ir: unknown) {
  const functions = (ir as { functions?: unknown } | null)?.functions;
  if (!Array.isArray(functions) || functions.length === 0) throw malformed("has no functions");
  return (functions as ({ name?: unknown; params?: unknown; body?: unknown } | null)[]).map(
    (fn) => {
      if (typeof fn?.name !== "string") throw malformed("has a function without a name");
      if (!Array.isArray(fn.body)) throw malformed(`function ${fn.name} has no body array`);
      return { name: fn.name, params: fn.params, body: fn.body };
    },
  );
}

/** Inspect only the lowered program, whose bodies contain code reached from the native entry. */
export function inspectNativeIr(ir: unknown): {
  loops: MapIterLoop[];
  intl: IntlSite[];
  spawnResBytes: MapIterLoop[];
} {
  const seen = new Map<string, string>();
  const both = new Map<string, Loc>();
  const intl = new Map<string, IntlSite>();
  const spawnResBytes = new Map<string, Loc>();
  for (const fn of irFunctions(ir)) {
    const helper = isHelper(fn.name, fn.params);
    const spawnMembers = isSpawnResMembersHelper(fn.name, fn.params);
    const stack: object[] = [fn.body];
    for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
      const item = node as {
        kind?: unknown;
        method?: unknown;
        loc?: unknown;
        fn?: unknown;
        type?: unknown;
      };
      if (item.kind === "libCall") {
        const site = intlSite(item.fn, item.loc);
        if (site !== undefined) intl.set(`${site.file}\0${site.start}\0${site.member}`, site);
      }
      if (
        spawnMembers &&
        item.kind === "dynCheck" &&
        (item.type as { kind?: unknown } | null)?.kind === "bytes"
      ) {
        if (!isLoc(item.loc)) throw malformed(`spawnRes coercion in ${fn.name} has no valid loc`);
        spawnResBytes.set(`${item.loc.file}\0${item.loc.start}\0${item.loc.end}`, item.loc);
      }
      if (
        !helper &&
        item.kind === "mapIntrinsic" &&
        (item.method === "iterKey" || item.method === "iterValue")
      ) {
        if (!isLoc(item.loc)) throw new Error(`scriptc IR ${item.method} in ${fn.name} has no loc`);
        const key = `${item.loc.file}\0${item.loc.start}\0${item.loc.end}`;
        const other = seen.get(key);
        if (other !== undefined && other !== item.method) both.set(key, item.loc);
        else seen.set(key, item.method);
      }
      for (const value of Object.values(item))
        if (value !== null && typeof value === "object") stack.push(value);
    }
  }
  return {
    loops: loopLines(both.values()),
    intl: [...intl.values()],
    spawnResBytes: loopLines(spawnResBytes.values()),
  };
}

function loopLines(locations: Iterable<Loc>): MapIterLoop[] {
  const lines = new Map<string, string>();
  return Array.from(locations, ({ file, start }) => {
    const text = lines.get(file) ?? readFileSync(file, "utf8");
    lines.set(file, text);
    return { file, line: text.slice(0, start).split("\n").length };
  }).sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
}

function shown(file: string): string {
  const near = relative(process.cwd(), file);
  return near.startsWith("..") ? file : near;
}

export function mapIterLoops(ir: unknown): MapIterLoop[] {
  return inspectNativeIr(ir).loops;
}

export function rejectNativeIntl(sites: readonly IntlSite[]): void {
  if (sites.length === 0) return;
  const sources = new Map<string, string>();
  const labels = sites.map(({ file, start, member }) => {
    const text = sources.get(file) ?? readFileSync(file, "utf8");
    sources.set(file, text);
    const prefix = text.slice(0, start);
    const line = prefix.split("\n").length;
    const column = start - prefix.lastIndexOf("\n");
    return `${shown(file)}:${line}:${column}: ${member}`;
  });
  throw new Error(`SC3002: ${INTL_ACTION} (${REPEAT})\n${labels.join("\n")}`);
}

/** `scriptc build <entry> --emit ir` (frontend and IR only), failing on a nonzero exit, a timeout or bad JSON. */
export async function emitIr(
  entry: string,
  out: string,
  env: NodeJS.ProcessEnv,
  timeoutMs = EMIT_TIMEOUT_MS,
): Promise<unknown> {
  rmSync(out, { force: true }); // a run that writes nothing must not read an earlier IR
  const log = openSync(`${out}.log`, "w");
  const args = ["build", entry, "--emit", "ir", "--node-islands", "off", "--print", "diagnostics"];
  let timer: NodeJS.Timeout | undefined;
  const status = await new Promise<number | "timeout" | null>((resolve, reject) => {
    const child = spawn("scriptc", [...args, "-o", out], { env, stdio: ["ignore", log, log] });
    let killed = false;
    // A synchronous step can hold the event loop past the deadline; let a pending exit land first.
    const expire = () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      killed = true;
      child.kill("SIGKILL");
    };
    timer = setTimeout(() => setImmediate(expire), timeoutMs);
    child.once("error", reject).once("close", (code) => resolve(killed ? "timeout" : code));
  }).finally(() => {
    clearTimeout(timer);
    closeSync(log);
  });
  if (status === "timeout")
    throw new Error(
      `scriptc --emit ir timed out after ${timeoutMs / 1000} s in ${entry}; ${REPEAT}`,
    );
  if (status !== 0)
    throw new Error(
      `scriptc --emit ir failed (exit ${status}) in ${entry}: ${readFileSync(`${out}.log`, "utf8").slice(-2000)}`,
    );
  try {
    return JSON.parse(readFileSync(out, "utf8"));
  } catch (error) {
    throw new Error(`scriptc --emit ir wrote unreadable IR for ${entry}; ${REPEAT}`, {
      cause: error,
    });
  }
}

/** Check the IR format against the canary before assessing the native entries. */
export async function guardNativeIr(
  entries: readonly string[],
  env: NodeJS.ProcessEnv,
  dir: string,
  timeoutMs = EMIT_TIMEOUT_MS,
): Promise<void> {
  const canary = join(dir, "map-iter-canary.ts");
  writeFileSync(canary, CANARY);
  writeFileSync(join(dir, "map-iter-loops.ts"), CANARY_LOOPS);
  // Every child exits before this returns, so the caller may remove dir.
  const settled = await Promise.allSettled(
    [canary, ...entries].map(async (entry, i) => {
      const ir = await emitIr(entry, join(dir, `map-iter-${i}.json`), env, timeoutMs);
      return {
        version: (ir as { irVersion?: unknown } | null)?.irVersion,
        ...inspectNativeIr(ir),
      };
    }),
  );
  const failed = settled.find((result) => result.status === "rejected");
  if (failed !== undefined) throw failed.reason;
  const [seen, ...found] = settled.flatMap((result) =>
    result.status === "fulfilled" ? [result.value] : [],
  );
  if (seen?.loops.map(({ line }) => line).join() !== "3,10" || !Number.isInteger(seen.version))
    throw new Error(
      `the scriptc#5798 guard no longer sees Map entries-iterator loops in scriptc's IR (canary: ${JSON.stringify(seen)}); ${FORMAT}`,
    );
  if (!seen.intl.some(({ member }) => member === "Intl.NumberFormat"))
    throw malformed("canary has no reached Intl.NumberFormat call");
  if (seen.spawnResBytes.length === 0)
    throw malformed("canary has no reached spawnRes bytes coercion");
  const odd = found.findIndex(({ version }) => version !== seen.version);
  if (odd >= 0)
    throw malformed(
      `irVersion ${JSON.stringify(found[odd]?.version)} in ${entries[odd]} differs from the canary's ${String(seen.version)}`,
    );
  rejectNativeIntl(found.flatMap(({ intl }) => intl));
  const coercions = found.flatMap((result) => result.spawnResBytes);
  for (const { file, line } of coercions)
    console.error(
      `${shown(file)}:${line}: SpawnSyncReturns<Buffer> coerced to a plain record (scriptc %builtin.members reads stdout/stderr as strings)`,
    );
  if (coercions.length > 0)
    throw new Error(
      `${coercions.length} SpawnSyncReturns<Buffer> record coercion(s) in native entries (${REPEAT}); ${SPAWN_RES_ACTION}`,
    );
  const loops = found.flatMap((result) => result.loops);
  for (const { file, line } of loops)
    console.error(`${shown(file)}:${line}: for...of over a Map's entries iterator (scriptc#5798)`);
  if (loops.length > 0)
    throw new Error(
      `${loops.length} Map entries-iterator loop(s) in native entries (${REPEAT}); ${MAP_ITER_ACTION}`,
    );
  console.log(`scriptc --emit ir ${entries.join(" ")}: 0 Map entries-iterator loops`);
}
