import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { dirname, resolve } from "node:path";

import { pyRepr } from "../../core/entry.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { action, deferNow, handled, type SelectionResult } from "../selection/types.ts";
import { parseArgs, plain, type Spec } from "./argv.ts";
import { assetsFile, fromCwd, readBounded, textOf } from "./files.ts";
import { opsResult, words, type OpsCommandResult, type OpsContext } from "./result.ts";
import { readState, withTurn, type Turn } from "./turn-files.ts";
import { leaseJson, pyJson, stamp, type JsonField, type LeaseView as View } from "./turn-text.ts";

const TOKEN_MAX = 256;
const JSON_LIMIT = 16_384;
const PY_INT = pythonRegex(String.raw`^[+-]?[0-9]+(?:_[0-9]+)*\Z`);
const PY_ASCII_SPACE = " \t\n\v\f\r\x1c\x1d\x1e\x1f";
const SPEC: Spec = {
  command: "operator-turn",
  verbs: words("status acquire renew verify release break"),
  valued: words(
    "--resource --token --token-file --fingerprint --state-dir --assets --owner --operation --ttl-seconds --outcome --reason --actor --now",
  ),
  switches: words("--json --full"),
  required: ["verb", "--resource"],
  paths: words("--token-file --state-dir --assets"),
  choices: { "--outcome": words("ok failed aborted") },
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
type Held = { lease: Lease; drift: boolean };
type Lease = View & {
  token_sha256: string;
  expiry: number;
  row: Record<string, unknown>;
};
type Call = {
  flags: Flags;
  ctx: OpsContext;
  resource: string;
  now: number;
  offset: () => number;
  state: string;
};

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
const shown = (text: string): string => (text.length <= 80 ? text : text.slice(0, 79) + "…");
const retry = (resource: string): string =>
  `orch.py operator-turn status --resource ${resource} and retry after expires_at`;
const acquireAdvice = (resource: string): string =>
  `orch.py operator-turn acquire --resource ${resource} --owner NAME --operation TEXT`;
const breakAdvice = (resource: string): string =>
  `orch.py operator-turn break --resource ${resource} --reason TEXT --actor NAME (audited)`;
/** What a verb answers, before it is printed as lines or as the `--json` envelope. */
type Outcome = { data: JsonField[]; broken?: JsonField[]; advice: string };

const done = (data: JsonField[], advice: string): Outcome => ({ data, advice });

const FIX = "fix the arguments; run orch.py operator-turn --help";

/** A usage error (exit 1) or refusal (exit 3): the lines Python prints, last one the action. */
class Failure extends Error {
  readonly code: number;
  readonly advice: string;
  constructor(code: number, message: string, advice: string) {
    super(message);
    this.code = code;
    this.advice = advice;
  }
}

const usage: (message: string) => never = (message) => {
  throw new Failure(1, `error: ${message}`, FIX);
};
const refuse: (message: string, advice: string) => never = (message, advice) => {
  throw new Failure(3, `refused: ${message}`, advice);
};

function epochMillis(text: string): number | undefined {
  const match = ISO.exec(text);
  const [year = 0, month = 1, day = 1] = [1, 2, 3].map((index) => Number(match?.[index]));
  if (new Date(Date.UTC(year, month - 1, day)).getUTCDate() !== day) return undefined;
  const millis = Date.parse(text);
  return match === null || Number.isNaN(millis) ? undefined : millis;
}

function statePath(call: Omit<Call, "state">): string {
  const { flags, ctx, resource } = call;
  const name = `${sha256(resource).slice(0, 32)}.json`;
  const stateDir = flags.get("--state-dir");
  if (stateDir !== undefined)
    return fromCwd(ctx.cwd, stateDir.endsWith("/") ? stateDir + name : `${stateDir}/${name}`);
  const root = dirname(resolve(ctx.cwd, assetsFile(ctx, flags.get("--assets"))));
  return `${root === "/" ? "" : root}/operator-turns/${name}`;
}

class Unreadable extends Error {}

const unreadable = (resource: string): never =>
  refuse("lease file is unreadable", breakAdvice(resource));

function parseLease(data: unknown): Lease {
  const row = (typeof data === "object" && data !== null ? data : {}) as Record<string, unknown>;
  const own = (key: string): unknown => (Object.hasOwn(row, key) ? row[key] : undefined);
  const field = (key: string): string => {
    const value = own(key);
    if (typeof value === "string" && NON_ASCII.test(value)) return deferNow("non-ASCII lease text");
    if (typeof value === "string" && PRINTABLE.test(value)) return value;
    throw new Unreadable("lease");
  };
  const lease = {
    owner: field("owner"),
    operation: field("operation"),
    acquired_at: field("acquired_at"),
    expires_at: field("expires_at"),
    fingerprint: (own("fingerprint") ?? null) === null ? null : field("fingerprint"),
    token_sha256: field("token_sha256"),
  };
  if (!DIGEST.test(lease.token_sha256)) throw new Unreadable("lease");
  return {
    ...lease,
    row,
    expiry: epochMillis(lease.expires_at) ?? deferNow("expiry form needs Python"),
  };
}

/** The lease on disk; `break` (`strict` off) also gets `"unreadable"` for a lease no other command may use. */
function readLease(call: Call): Lease | undefined;
function readLease(call: Call, strict: false): Lease | "unreadable" | undefined;
function readLease(call: Call, strict = true): Lease | "unreadable" | undefined {
  const text = readState(call.state, 65536);
  if (text === undefined) return undefined;
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return deferNow("lease JSON needs Python");
  }
  try {
    return parseLease(data);
  } catch (error) {
    if (!(error instanceof Unreadable)) throw error;
    return strict ? unreadable(call.resource) : "unreadable";
  }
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

function turnText(call: Pick<Call, "flags">, name: string, required: true): string;
function turnText(call: Pick<Call, "flags">, name: string): string | undefined;
function turnText(call: Pick<Call, "flags">, name: string, required = false): string | undefined {
  const text = call.flags.get(`--${name}`);
  if (text === undefined && !required) return undefined;
  if (text === undefined || !LINE.test(text) || text.trim() === "")
    usage(`--${name} must be one printable line of at most 200 characters`);
  return text;
}

/** Parse a Python `int(raw)` value (whitespace, sign, single underscores, fullwidth digits). */
function parsePyInt(raw: string): bigint | undefined {
  let start = 0;
  let end = raw.length;
  while (start < end && PY_ASCII_SPACE.includes(raw[start] ?? "")) start += 1;
  while (end > start && PY_ASCII_SPACE.includes(raw[end - 1] ?? "")) end -= 1;
  let normalized = "";
  for (let i = start; i < end; i += 1) {
    const code = raw.charCodeAt(i);
    normalized +=
      code >= 0xff10 && code <= 0xff19 ? String.fromCharCode(code - 0xfee0) : (raw[i] ?? "");
  }
  return PY_INT.test(normalized) ? BigInt(normalized.replaceAll("_", "")) : undefined;
}

function turnTtl(call: Pick<Call, "flags">): number {
  const raw = call.flags.get("--ttl-seconds");
  if (raw === undefined) return 900;
  const ttl = parsePyInt(raw);
  if (ttl === undefined || ttl < 1n || ttl > 86400n) usage("--ttl-seconds must be 1..86400");
  return Number(ttl);
}

/** `_turn_view` as fields, in the order Python builds it. */
const turnView = (lease: View, expired: boolean): JsonField[] => [
  ["owner", lease.owner],
  ["operation", lease.operation],
  ["acquired_at", lease.acquired_at],
  ["expires_at", lease.expires_at],
  ["fingerprint", lease.fingerprint],
  ["expired", expired],
];

const view = (lease: View, expired: boolean): JsonField[] => [
  ["state", "held"],
  ...turnView(lease, expired),
];

function status(call: Call): Outcome {
  const lease = readLease(call);
  if (lease === undefined) return done([["state", "free"]], acquireAdvice(call.resource));
  const expired = lease.expiry <= call.now;
  const advice = expired ? "acquire to take over the expired lease" : retry(call.resource);
  return done(view(lease, expired), advice);
}

/** `_holder`: the lease must exist, match the token and be unexpired; `drift` is the fingerprint check. */
function holder(call: Call, lease: Lease | undefined, token: string, fingerprint?: string): Held {
  const { resource } = call;
  if (lease === undefined) refuse("not held", acquireAdvice(resource));
  if (!timingSafeEqual(Buffer.from(sha256(token), "hex"), Buffer.from(lease.token_sha256, "hex")))
    refuse(
      "token does not match the current holder",
      `use the token from your acquire, or wait for ${retry(resource)}`,
    );
  if (lease.expiry <= call.now)
    refuse(`lease expired at ${lease.expires_at}`, `acquire again with ${acquireAdvice(resource)}`);
  return { lease, drift: fingerprint !== undefined && fingerprint !== lease.fingerprint };
}

function verify(call: Call): Outcome {
  const fingerprint = turnText(call, "fingerprint");
  const seen = readLease(call);
  const { lease, drift } = holder(call, seen, turnToken(call), fingerprint);
  if (drift)
    refuse(
      `drift: fingerprint ${pyRepr(shown(fingerprint ?? ""))} differs from acquire ${pyRepr(shown(lease.fingerprint ?? ""))}`,
      "re-inspect the resource, then release with --outcome aborted or break with a reason",
    );
  return done([...view(lease, false), ["verified", true]], "proceed with the next change");
}

const FIELDS = ["owner", "operation", "acquired_at", "expires_at", "fingerprint", "token_sha256"];

function auditRow(call: Call, event: string, lease: View | undefined, extra: JsonField[]): string {
  const fields: JsonField[] = [
    ["ts", stamp(call.now, call.offset())],
    ["event", event],
    ["resource", call.resource],
    ["owner", lease?.owner ?? null],
    ["operation", lease?.operation ?? null],
    ["acquired_at", lease?.acquired_at ?? null],
    ["expires_at", lease?.expires_at ?? null],
    ["fingerprint", lease?.fingerprint ?? null],
    ...extra,
  ];
  return pyJson(fields, true);
}

/** `_turn_locked` after its wait. Python prints the path as given, so any other spelling defers. */
function lockBusy(call: Call): never {
  const path = `${call.state}.lock.sqlite`;
  const given = call.flags.get("--state-dir");
  if ((given !== undefined && !call.state.startsWith(`${given}/`)) || !PRINTABLE.test(path))
    deferNow("lock path needs Python");
  const name = path.length <= 160 ? path : path.slice(0, 159) + "…";
  return refuse(
    "turn lock is busy or not a private file",
    `retry the command; if it repeats, keep ${name} a regular file with mode 0600`,
  );
}

/** A mutation checks the zone first, so a mismatch defers before any directory or lock file exists. */
function turned<T>(call: Call, work: (turn: Turn) => T): T {
  call.offset();
  return withTurn(call.state, call.resource, () => lockBusy(call), work);
}

/** Draw 24 random bytes as base64url (32 chars), redrawing if it starts with `-`. */
function mintToken(draw: (size: number) => Buffer): string {
  for (;;) {
    const token = draw(24).toString("base64url");
    if (!token.startsWith("-")) return token;
  }
}

function resourceName(flags: Flags): string {
  const resource = flags.get("--resource") ?? "";
  if (!RESOURCE.test(resource) || resource.includes(".."))
    usage("--resource must match [A-Za-z0-9._:/-]{1,128} without '..'");
  return resource;
}

function acquireFields(call: Pick<Call, "flags">) {
  const owner = turnText(call, "owner", true);
  const operation = turnText(call, "operation", true);
  const fingerprint = turnText(call, "fingerprint") ?? null;
  const ttl = turnTtl(call);
  return { owner, operation, fingerprint, ttl };
}

// Keyed acquire must never enter the lease lock or mint a token.
export function refuseKeyedAcquire(flags: Flags): OpsCommandResult {
  return opsResult(() =>
    render(false, () => {
      resourceName(flags);
      acquireFields({ flags });
      return usage(
        "acquire prints the token once; run it without --idempotency-key (receipts would store it)",
      );
    }),
  );
}

function acquire(call: Call): Outcome {
  const { resource, now } = call;
  const { owner, operation, fingerprint, ttl } = acquireFields(call);
  return turned(call, (turn) => {
    const old = readLease(call);
    if (old !== undefined && old.expiry > now)
      refuse(
        `held by ${shown(old.owner)} for ${shown(old.operation)} until ${old.expires_at}`,
        `${retry(resource)}; if the holder is gone: ${breakAdvice(resource)}`,
      );
    const token = call.ctx.token?.() ?? mintToken(call.ctx.randomBytes ?? randomBytes);
    const fresh: View = {
      owner,
      operation,
      acquired_at: stamp(now, call.offset()),
      expires_at: stamp(now + ttl * 1000, call.offset()),
      fingerprint,
    };
    const rows = [auditRow(call, "acquire", fresh, [["ttl_seconds", ttl]])];
    if (old !== undefined)
      rows.unshift(auditRow(call, "expired-recovered", old, [["recovered_by", owner]]));
    turn.commit({ replace: leaseJson(fresh, sha256(token)), rows });
    const keep = `keep the token private; run work, then orch.py operator-turn release --resource ${resource} --token-file FILE`;
    return done([...view(fresh, false), ["token", token]], keep);
  });
}

function renew(call: Call): Outcome {
  const { resource, now } = call;
  const token = turnToken(call);
  const ttl = turnTtl(call);
  return turned(call, (turn) => {
    const { lease } = holder(call, readLease(call), token);
    if (Object.keys(lease.row).some((key) => !FIELDS.includes(key)))
      deferNow("the lease has fields the port would not rewrite");
    const next: View = { ...lease, expires_at: stamp(now + ttl * 1000, call.offset()) };
    const text = leaseJson(next, lease.token_sha256, Object.hasOwn(lease.row, "fingerprint"));
    turn.commit({ replace: text, rows: [auditRow(call, "renew", next, [["ttl_seconds", ttl]])] });
    const advice = `continue the work, then release with orch.py operator-turn release --resource ${resource}`;
    return done(view(next, false), advice);
  });
}

function release(call: Call): Outcome {
  const token = turnToken(call);
  const fingerprint = turnText(call, "fingerprint");
  const outcome = call.flags.get("--outcome") ?? "ok";
  return turned(call, (turn) => {
    const { lease, drift } = holder(call, readLease(call), token, fingerprint);
    const extra: JsonField[] = [
      ["outcome", outcome],
      ["drift", drift],
      ["released_fingerprint", fingerprint ?? null],
    ];
    turn.commit({ rows: [auditRow(call, "release", lease, extra)], remove: true });
    const note = drift ? "; fingerprint drifted since acquire (recorded)" : "";
    const data: JsonField[] = [
      ["state", "free"],
      ["outcome", outcome],
      ["drift", drift],
    ];
    return done(data, `turn released${note}`);
  });
}

function breakTurn(call: Call): Outcome {
  const reason = turnText(call, "reason", true);
  const actor = turnText(call, "actor") ?? "unspecified";
  return turned(call, (turn) => {
    const found = readLease(call, false);
    if (found === undefined)
      return done([["state", "free"]], "nothing to break; acquire when ready");
    const lease = found === "unreadable" ? undefined : found;
    const extra: JsonField[] = [
      ["reason", reason],
      ["actor", actor],
    ];
    turn.commit({ rows: [auditRow(call, "break", lease, extra)], remove: true });
    const gone: JsonField[] =
      lease === undefined ? [["unreadable", true]] : turnView(lease, lease.expiry <= call.now);
    const advice = "turn broken and audited; the previous holder's token is now invalid";
    return { data: [["state", "free"]], broken: gone, advice };
  });
}

const VERBS: Record<string, (call: Call) => Outcome> = {
  status,
  verify,
  acquire,
  renew,
  release,
  break: breakTurn,
};

/** `get_now(--now)`: only the exact `YYYY-MM-DDTHH:MM:SS` plus `Z` or `±HH:MM` form is decided here. */
function clockOf(flags: Flags, ctx: OpsContext): Pick<Call, "now" | "offset"> {
  const text = flags.get("--now");
  if (text === undefined) {
    const now = ctx.now?.() ?? Date.now();
    return {
      now,
      offset: () => {
        // Python's TZ: unset is the host zone, empty is UTC, so compare exactly.
        if (ctx.env.TZ !== process.env.TZ) deferNow("the time zone needs Python");
        return -new Date(now).getTimezoneOffset();
      },
    };
  }
  const iso = text.endsWith("Z") ? `${text.slice(0, -1)}+00:00` : text;
  const now = epochMillis(iso) ?? deferNow("--now form needs Python");
  const minutes = Number(iso.slice(20, 22)) * 60 + Number(iso.slice(23, 25));
  return { now, offset: () => (iso[19] === "-" ? -minutes : minutes) };
}

function printed(value: JsonField[1]): string {
  if (typeof value === "string") return shown(value);
  if (value === null) return "None";
  if (typeof value === "boolean") return value ? "True" : "False";
  return String(value);
}

/** `json.dumps(sort_keys=True, separators=(",", ":"))` from keys and already encoded values. */
const compact = (members: string[][]): string =>
  `{${members
    .sort(([a = ""], [b = ""]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, json]) => `${JSON.stringify(key)}:${json}`)
    .join(",")}}`;

const encoded = (fields: JsonField[]): string[][] =>
  fields.map(([key, value]) => [key, JSON.stringify(value)]);

/** `orch_json.command_output`: the schema-1 envelope, without its data once past the byte budget. */
function envelope(code: number, data: string, advice: string, warnings: string[]): string {
  const row = (kept: string, notes: string[], truncated: boolean): string => {
    const decision = JSON.stringify({ kind: "action", code, summary: advice, next: advice });
    return `{"schema":1,"ok":${code === 0},"decision":${decision},"warnings":${JSON.stringify(notes)},"data":${kept},"truncated":${truncated},"next_cursor":null}\n`;
  };
  const full = row(data, warnings, false);
  if (Buffer.byteLength(full, "utf8") <= JSON_LIMIT) return full;
  return row("{}", ["rerun with --fields or a larger --limit for omitted data"], true);
}

function render(json: boolean, run: () => Outcome): SelectionResult {
  try {
    const { data, broken, advice } = run();
    if (json) {
      const members = encoded(data);
      if (broken !== undefined) members.push(["broken", compact(encoded(broken))]);
      return raw(0, envelope(0, compact(members), advice, []));
    }
    const rows = data.map(([key, value]) => `${key}: ${printed(value)}`);
    if (broken !== undefined) rows.push(`broken: ${pyJson(broken, false)}`);
    return handled(0, [...rows, action(advice)]);
  } catch (error) {
    if (!(error instanceof Failure)) throw error;
    const { code, advice, message } = error;
    if (json) return raw(code, envelope(code, "{}", advice, [message]));
    return handled(code, [message, action(advice)]);
  }
}

const raw = (exitCode: number, stdout: string): SelectionResult => ({
  kind: "handled",
  exitCode,
  stdout,
  stderr: "",
});

export function runOperatorTurn(argv: readonly string[], ctx: OpsContext): OpsCommandResult {
  return opsResult(() => {
    const { verb = "", flags, on } = parseArgs(SPEC, argv);
    const ttl = flags.get("--ttl-seconds");
    if (ttl !== undefined && parsePyInt(ttl) === undefined) {
      return {
        kind: "handled",
        exitCode: 2,
        stdout: "",
        stderr: `usage: orch.py operator-turn [options]\norch.py operator-turn: error: argument --ttl-seconds: invalid int value: ${pyRepr(ttl)}\n`,
      };
    }
    return render(on.has("--json"), () => {
      const resource = resourceName(flags);
      const base = { flags, ctx, resource, ...clockOf(flags, ctx) };
      const call: Call = { ...base, state: statePath(base) };
      return (Object.hasOwn(VERBS, verb) ? VERBS[verb] : undefined)?.(call) ?? deferNow(verb);
    });
  });
}
