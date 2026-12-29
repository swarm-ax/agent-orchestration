type Kind = "b" | "s" | "e" | "a" | "o" | "i" | "h";
type Flag = { name: string; kind: Kind; choices?: readonly string[] };
export type Spec = {
  flags: readonly Flag[];
  byName: ReadonlyMap<string, Flag>;
  req: readonly string[];
  mutex: readonly string[];
  minPos: number;
  maxPos: number;
  alias: boolean;
  /** Each positional's `choices`, by position; empty where it takes any value. */
  choices?: readonly (readonly string[])[] | undefined;
};
const HELP: Flag = { name: "--help", kind: "h" };
const ROLES = "implementer|reviewer|orchestrator";
const TIERS = "trivial|standard|hard|frontier";
const RISKS = "low|medium|high";
const COMMON = "!full assets now catalog idempotency-key";
function parseFlag(tok: string): Flag {
  const c0 = tok[0] ?? "";
  const kind: Kind =
    c0 === "!"
      ? "b"
      : c0 === "+"
        ? "e"
        : c0 === "*"
          ? "a"
          : c0 === "?"
            ? "o"
            : c0 === "#"
              ? "i"
              : "s";
  const body = kind === "s" ? tok : tok.slice(1);
  const eq = body.indexOf("=");
  const name = `--${eq < 0 ? body : body.slice(0, eq)}`;
  return eq < 0 ? { name, kind } : { name, kind, choices: body.slice(eq + 1).split("|") };
}
/** One command's argparse surface. `flags` marks each name's kind: `!` none, `+` one or more,
 * `*` any number, `?` optional, `#` int; `req` and `mutex` are spelled as `spec` takes them. */
export function buildSpec({
  flags: def,
  req,
  mutex,
  min,
  max,
  alias,
  choices,
}: {
  flags: string;
  req: string;
  mutex: string;
  min: number;
  max: number | null;
  alias: boolean;
  choices?: string;
}): Spec {
  const flags: Flag[] = [
    { name: "-h", kind: "h" },
    HELP,
    ...def.split(" ").filter(Boolean).map(parseFlag),
  ];
  return {
    flags,
    byName: new Map(flags.map((f) => [f.name, f])),
    req: req ? req.split(" ").map((r) => `--${r}`) : [],
    mutex: mutex ? mutex.split(" ") : [],
    minPos: min,
    maxPos: max ?? Infinity,
    alias,
    choices: choices?.split(" ").map((slot) => (slot ? slot.split("|") : [])),
  };
}
const spec = (def: string, req = "", mutex = "", max = 0, alias = false): Spec =>
  buildSpec({ flags: `${COMMON} ${def}`, req, mutex, min: 0, max, alias });
const SPECS: Readonly<Record<string, Spec>> = {
  select: spec(
    `!final-review !ui !fail-on-low base head repo-dir run-id rubric repo plan plans-dir ledger available override reason prefer-family ref implementer current exclude-provider +paths surface-rule=owner-steers|other-repo|stacked|phases|children|hours|bounded-work|harness role=${ROLES} complexity=${TIERS} risk=${RISKS} #coordination=0|1|2 fallback=proceed|defer|ask below-tier=stage|wait|proceed phase=plan|review|supervise`,
  ),
  launch: spec(
    `!print-brief !doc-review !no-doc-review !no-probe plans-dir check-brief parent ref run-id head available ledger out conversation-language harness resume codex-profile run-resume exclude-provider +paths brief-role=${ROLES} phase=prepare|implement review-required=yes|no`,
    "",
    "--print-brief:--check-brief",
    1,
  ),
  escalate: spec(
    `!dry-run !approved repo-name ref current available implementer run-id to ledger role=${ROLES} cause=rework|findings|status #findings complexity=${TIERS} risk=${RISKS} #coordination=0|1|2`,
    "role ref current cause available",
  ),
  "land-check": spec(
    `!plan !wait-checks !status repo-name ref available repo repo-dir base head attestation adapter forge-state target plan-ref write-receipt receipt ledger clear-followup entry ?retry-removed risk=${RISKS} operation=queue|merge queue-confirmation=pending|not-admitted merge-method=squash|merge|rebase`,
    "ref risk",
    "--adapter:--forge-state --write-receipt:--receipt",
    0,
    true,
  ),
};
const isDigit = (c: number): boolean => c >= 48 && c <= 57;
export function looksLikeOption(token: string): boolean {
  if (token.length < 2 || token.charCodeAt(0) !== 45 || token.includes(" ")) return false;
  const c1 = token.charCodeAt(1);
  return !isDigit(c1) && !(c1 === 46 && token.length > 2 && isDigit(token.charCodeAt(2)));
}
function badInt(raw: string, choices?: readonly string[]): boolean {
  const s = raw.trim();
  const start = s.startsWith("+") || s.startsWith("-") ? 1 : 0;
  if (start === s.length) return true;
  let plain = true;
  for (let i = start; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 128 && c !== 95 && !isDigit(c)) return true;
    plain = plain && isDigit(c);
  }
  if (!plain || choices === undefined || s.length > 4300) return false;
  let z = start;
  while (z + 1 < s.length && s.charCodeAt(z) === 48) z++;
  const d = s.slice(z);
  return !choices.includes(d === "0" ? "0" : s.startsWith("-") ? `-${d}` : d);
}
type FlagMatch = { kind: "flag"; flag: Flag; inline: string | undefined };
type Opt = { kind: "pos" | "unknown" | "ambiguous" } | FlagMatch;
function resolveOpt(token: string, sp: Spec): Opt {
  if (token.length < 2 || token.charCodeAt(0) !== 45) return { kind: "pos" };
  const eq = token.indexOf("=");
  const name = eq < 0 ? token : token.slice(0, eq);
  const inline = eq < 0 ? undefined : token.slice(eq + 1);
  const exact = sp.byName.get(name);
  if (exact !== undefined) return { kind: "flag", flag: exact, inline };
  if (token.startsWith("-h") && !token.startsWith("--") && token.charCodeAt(2) !== 61)
    return { kind: "flag", flag: HELP, inline: undefined };
  if (name.startsWith("--") || (name === "-" && eq >= 0)) {
    let ms = sp.flags.filter((f) => f.name.startsWith(name));
    if (sp.alias && ms.length > 1) {
      const f = ms.filter((m) => m.name !== "--repo-dir");
      if (f.length > 0) ms = f;
    }
    if (ms.length === 1) return { kind: "flag", flag: ms[0] as Flag, inline };
    if (ms.length > 1) return { kind: "ambiguous" };
  }
  return looksLikeOption(token) ? { kind: "unknown" } : { kind: "pos" };
}
const isVal = (tok: string | undefined, sp: Spec): tok is string =>
  tok !== undefined && tok !== "--" && resolveOpt(tok, sp).kind === "pos";
function mark(name: string, sp: Spec, seen: Set<string>, next: number): number | "error" {
  for (const pair of sp.mutex) {
    const [a, b] = pair.split(":");
    if ((name === a && seen.has(b ?? "")) || (name === b && seen.has(a ?? ""))) return "error";
  }
  seen.add(name);
  return next;
}
/** The index of the last value that follows the flag at `at`. */
function lastValue(argv: readonly string[], at: number, sp: Spec): number {
  let next = at;
  while (isVal(argv[next + 1], sp)) next++;
  return next;
}
/** `+` and `*`: an inline value is the whole list; only `+` needs one. */
function consumeMany(
  f: Flag,
  inline: string | undefined,
  last: number,
  at: number,
  sp: Spec,
  seen: Set<string>,
): number | "error" {
  if (inline !== undefined) return mark(f.name, sp, seen, at);
  return f.kind === "e" && last === at ? "error" : mark(f.name, sp, seen, last);
}
function consume(m: FlagMatch, argv: readonly string[], at: number, sp: Spec, seen: Set<string>) {
  const { flag: f, inline } = m;
  if (f.kind === "h" || f.kind === "b")
    return inline !== undefined ? "error" : f.kind === "h" ? "help" : mark(f.name, sp, seen, at);
  if (f.kind === "o")
    return mark(f.name, sp, seen, inline === undefined && isVal(argv[at + 1], sp) ? at + 1 : at);
  if (f.kind === "e" || f.kind === "a")
    return consumeMany(f, inline, lastValue(argv, at, sp), at, sp, seen);
  const v = inline ?? (isVal(argv[at + 1], sp) ? argv[at + 1] : undefined);
  if (v === undefined) return "error";
  if (f.kind === "i" ? badInt(v, f.choices) : f.choices !== undefined && !f.choices.includes(v))
    return "error";
  return mark(f.name, sp, seen, inline === undefined ? at + 1 : at);
}
/** Fail-closed predicate: true only on a proven Python argparse error; undecidable lines stay guarded. */
export function hasProvenArgparseError(
  cmd: string,
  sub: readonly string[],
  forInj = false,
): boolean {
  const sp = SPECS[cmd];
  if (sp === undefined) return false;
  return argparseRejects(sp, sub, forInj && cmd === "escalate" ? "--available" : undefined);
}
/** A `-` token may be an option to an older argparse (`-123a` on 3.12), so it proves nothing. */
const badPositional = (kind: Opt["kind"], token: string, choices?: readonly string[]): boolean =>
  kind === "pos" &&
  !token.startsWith("-") &&
  choices !== undefined &&
  choices.length > 0 &&
  !choices.includes(token);
/** `hasProvenArgparseError` over any spec; `waived` names a required flag added later. */
export function argparseRejects(sp: Spec, sub: readonly string[], waived?: string): boolean {
  const seen = new Set<string>();
  let pos = 0;
  let deferred = false;
  for (let i = 0; i < sub.length; i++) {
    const t = sub[i] ?? "";
    if (t === "--") {
      if (sp.maxPos === 0 || pos + sub.length - i - 1 > sp.maxPos) deferred = true;
      break;
    }
    const res = resolveOpt(t, sp);
    if (res.kind !== "flag") {
      if (res.kind === "ambiguous" || badPositional(res.kind, t, sp.choices?.[pos])) return true;
      if (res.kind === "unknown" || ++pos > sp.maxPos) deferred = true;
      continue;
    }
    const step = consume(res, sub, i, sp, seen);
    if (step === "help") return false;
    if (step === "error") return true;
    i = step;
  }
  return deferred || pos < sp.minPos || sp.req.some((r) => r !== waived && !seen.has(r));
}
