import { createHash, timingSafeEqual } from "node:crypto";
import { dirname, resolve } from "node:path";

import { pyRepr } from "../../core/entry.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { action, deferNow, handled, type SelectionResult } from "../selection/types.ts";
import { parseArgs, plain, type Spec } from "./argv.ts";
import { assetsFile, fromCwd, readBounded, readIfPresent, textOf } from "./files.ts";
import { finish, opsResult, words, type OpsCommandResult, type OpsContext } from "./result.ts";

const TOKEN_MAX = 256;
const SPEC: Spec = {
  command: "operator-turn",
  verbs: words("status acquire renew verify release break"),
  valued: words("--resource --token --token-file --fingerprint --state-dir --assets"),
  switches: words("--json --full"),
  required: ["verb", "--resource"],
  paths: words("--token-file --state-dir --assets"),
};
const RESOURCE = pythonRegex(String.raw`^[A-Za-z0-9._:/-]{1,128}\Z`);
const TOKEN = pythonRegex(String.raw`^[A-Za-z0-9_-]{1,256}\Z`);
const DIGEST = pythonRegex(String.raw`^[0-9a-f]{64}\Z`);
const PRINTABLE = pythonRegex(String.raw`^[ -~]*\Z`);
const NON_ASCII = pythonRegex(String.raw`[^\x00-\x7f]`);
const LINE = pythonRegex(String.raw`^[ -~]{1,200}\Z`);
const ISO = pythonRegex(
  String.raw`^([1-8][0-9]{3})-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9][+-]([01][0-9]|2[0-3]):[0-5][0-9]\Z`,
);

type Flags = Map<string, string>;
type Lease = Record<
  "owner" | "operation" | "acquired_at" | "expires_at" | "token_sha256",
  string
> & {
  fingerprint: string | null;
  expiry: number;
};
type Call = { flags: Flags; ctx: OpsContext; resource: string; now: number };

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
const shown = (text: string): string => (text.length <= 80 ? text : text.slice(0, 79) + "…");
const retry = (resource: string): string =>
  `orch.py operator-turn status --resource ${resource} and retry after expires_at`;
const acquireAdvice = (resource: string): string =>
  `orch.py operator-turn acquire --resource ${resource} --owner NAME --operation TEXT`;
const done = (rows: string[], advice: string): SelectionResult =>
  handled(0, [...rows, action(advice)]);

const FIX = action("fix the arguments; run orch.py operator-turn --help");
function usage(message: string): never {
  return finish(1, [`error: ${message}`, FIX]);
}

function refuse(message: string, advice: string): never {
  return finish(3, [`refused: ${message}`, action(advice)]);
}

function epochMillis(text: string): number | undefined {
  const match = ISO.exec(text);
  const [year = 0, month = 1, day = 1] = [1, 2, 3].map((index) => Number(match?.[index]));
  if (new Date(Date.UTC(year, month - 1, day)).getUTCDate() !== day) return undefined;
  const millis = Date.parse(text);
  return match === null || Number.isNaN(millis) ? undefined : millis;
}

function statePath(call: Call): string {
  const { flags, ctx, resource } = call;
  const name = `${sha256(resource).slice(0, 32)}.json`;
  const stateDir = flags.get("--state-dir");
  if (stateDir !== undefined)
    return fromCwd(ctx.cwd, stateDir.endsWith("/") ? stateDir + name : `${stateDir}/${name}`);
  const root = dirname(resolve(ctx.cwd, assetsFile(ctx, flags.get("--assets"))));
  return `${root === "/" ? "" : root}/operator-turns/${name}`;
}

const unreadable = (resource: string): never =>
  refuse(
    "lease file is unreadable",
    `orch.py operator-turn break --resource ${resource} --reason TEXT --actor NAME (audited)`,
  );

function readLease(call: Call): Lease | undefined {
  const text = readIfPresent(statePath(call), 65536);
  if (text === undefined) return undefined;
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return deferNow("lease JSON needs Python");
  }
  const row = (typeof data === "object" && data !== null ? data : {}) as Record<string, unknown>;
  const field = (key: string): string => {
    const value = row[key];
    if (typeof value === "string" && NON_ASCII.test(value)) return deferNow("non-ASCII lease text");
    return typeof value === "string" && PRINTABLE.test(value) ? value : unreadable(call.resource);
  };
  const lease = {
    owner: field("owner"),
    operation: field("operation"),
    acquired_at: field("acquired_at"),
    expires_at: field("expires_at"),
    fingerprint: (row["fingerprint"] ?? null) === null ? null : field("fingerprint"),
    token_sha256: field("token_sha256"),
  };
  if (!DIGEST.test(lease.token_sha256)) return unreadable(call.resource);
  return {
    ...lease,
    expiry: epochMillis(lease.expires_at) ?? deferNow("expiry form needs Python"),
  };
}

function tokenFromFile(path: string): string {
  const text = textOf(readBounded(path, TOKEN_MAX), TOKEN_MAX);
  if (text === undefined)
    usage(
      `--token-file must be a regular file of at most ${TOKEN_MAX} bytes holding the acquire token`,
    );
  return plain.test(text) ? text.trim() : deferNow("token file text needs Python");
}

function turnToken(call: Call): string {
  const inline = call.flags.get("--token");
  const file = call.flags.get("--token-file");
  if (inline !== undefined && file !== undefined)
    usage("pass either --token or --token-file, not both");
  const token = file === undefined ? inline : tokenFromFile(fromCwd(call.ctx.cwd, file));
  if (token === undefined || !TOKEN.test(token))
    usage(
      "pass the acquire token (letters, digits, '-' and '_') with --token-file FILE or --token TOKEN",
    );
  return token;
}

function view(lease: Lease, expired: boolean): string[] {
  const keys = ["owner", "operation", "acquired_at", "expires_at"] as const;
  const fingerprint = lease.fingerprint === null ? "None" : shown(lease.fingerprint);
  return [
    "state: held",
    ...keys.map((key) => `${key}: ${shown(lease[key])}`),
    `fingerprint: ${fingerprint}`,
    `expired: ${expired ? "True" : "False"}`,
  ];
}

function status(call: Call): SelectionResult {
  const lease = readLease(call);
  if (lease === undefined) return done(["state: free"], acquireAdvice(call.resource));
  const expired = lease.expiry <= call.now;
  const advice = expired ? "acquire to take over the expired lease" : retry(call.resource);
  return done(view(lease, expired), advice);
}

function turnFingerprint(call: Call): string | undefined {
  const fingerprint = call.flags.get("--fingerprint");
  if (fingerprint !== undefined && (!LINE.test(fingerprint) || fingerprint.trim() === ""))
    usage("--fingerprint must be one printable line of at most 200 characters");
  return fingerprint;
}

function verify(call: Call): SelectionResult {
  const { resource } = call;
  const fingerprint = turnFingerprint(call);
  const lease = readLease(call);
  const token = turnToken(call);
  if (lease === undefined) refuse("not held", acquireAdvice(resource));
  if (!timingSafeEqual(Buffer.from(sha256(token), "hex"), Buffer.from(lease.token_sha256, "hex")))
    refuse(
      "token does not match the current holder",
      `use the token from your acquire, or wait for ${retry(resource)}`,
    );
  if (lease.expiry <= call.now)
    refuse(`lease expired at ${lease.expires_at}`, `acquire again with ${acquireAdvice(resource)}`);
  if (fingerprint !== undefined && fingerprint !== lease.fingerprint)
    refuse(
      `drift: fingerprint ${pyRepr(shown(fingerprint))} differs from acquire ${pyRepr(shown(lease.fingerprint ?? ""))}`,
      "re-inspect the resource, then release with --outcome aborted or break with a reason",
    );
  return done([...view(lease, false), "verified: True"], "proceed with the next change");
}

export function runOperatorTurn(argv: readonly string[], ctx: OpsContext): OpsCommandResult {
  return opsResult(() => {
    const { verb = "", flags, on } = parseArgs(SPEC, argv);
    if (on.has("--json")) deferNow("--json wraps the output in an envelope");
    const resource = flags.get("--resource") ?? "";
    if (!RESOURCE.test(resource) || resource.includes(".."))
      usage("--resource must match [A-Za-z0-9._:/-]{1,128} without '..'");
    const call: Call = { flags, ctx, resource, now: ctx.now?.() ?? Date.now() };
    if (verb === "status") return status(call);
    if (verb === "verify") return verify(call);
    if (verb === "renew" || verb === "release") turnToken(call);
    if (verb === "release") turnFingerprint(call);
    return deferNow(`${verb} takes the lease lock and writes`);
  });
}
