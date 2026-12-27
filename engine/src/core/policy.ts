// Repository policy discovery and structural parsing, matching _locate_repo_policy and
// _parse_policy_bullets in skills/agent-orchestration/scripts/orch_policy_parser.py.
// I/O is injected. Typed field grammars plug in through `FieldCheck`; none are ported yet:
// _typed_process_field, High risk items, Retro lanes rules, Models, Known failures,
// Skill-version semver, glob_errors, Retro.cap_exempt_severity and --check link verification.
// Python _report_policy_result reports glob_errors and Retro.cap_exempt_severity before the
// Publish-mode, Skill-version and Retro repairs, so a policyDecision built on a FieldCheck
// matches Python only once the slice porting those two checks extends it. Without a
// FieldCheck, policyDecision never reports a found policy as valid.
import { pythonRegex } from "../parity/regex.ts";
import { agentsSection, isKeyedBullet, policyText, pyRepr } from "./policy-text.ts";
import { splitLines, strip } from "./yaml.ts";

export const POLICY_KEYS: readonly string[] = (
  "Skill-version|Implement|Review|PR|Land|Merge-queue|Merge-queue-checks|Merged-result check|" +
  "Merged-result env|High risk|Models|Conversations|Surface|Evidence|Verification|Checkpoints|" +
  "Known failures|Retro land|Retro lanes|Repo-name|Ledger|Usage|Context|Tick|Board|Supervision|" +
  "Release|Review-options|Refusal|Review-skip|Rebalance|Worker-self-review|Publish-mode|" +
  "Review-signal|Review-attest|Prod|Prod-remote|Prod-changes|Prod-window-override|" +
  "Owner-language|Report-acks|Retro|Worktrees|Priority"
).split("|");
const KEY_MAP = new Map(POLICY_KEYS.map((key) => [key.toLowerCase(), key]));
const LIST_CAP = 10;

export type PolicyFile = ".agents/orchestration.md" | "AGENTS.md";
/** Returns the file bytes, `undefined` when absent, and throws an Error whose message explains an unreadable file. */
export type PolicyRead = (file: PolicyFile) => Uint8Array | undefined;
/** Typed grammar for one field of `source`: the error messages for `value`, empty when valid. */
export type FieldCheck = (key: string, value: string, source: PolicyFile) => readonly string[];
export interface Policy {
  found: boolean;
  source?: PolicyFile;
  fields: Map<string, string>;
  warnings: string[];
  errors: string[];
  invalidFields: Set<string>;
  /** True when a FieldCheck ran, or when no policy was found. */
  typed: boolean;
}

const re = (source: string) => pythonRegex(source, "i");
const gate = (name: string) =>
  String.raw`(?<![a-z0-9])review[\s_*` + "`" + String.raw`-]*(${name})(?![a-z0-9])`;
const GATES = ["signal", "attest", "options"].map(
  (name) => [`Review-${name}`, re(gate(name))] as const,
);
const gateDeclaration = re(
  String.raw`^\s*(?:\|\s*)?[*_` +
    "`]*" +
    gate("signal|attest|options") +
    "[*_`]*" +
    String.raw`\s*[:|]`,
);
const retroLanes = re(String.raw`^\s*[*_` + "`]*Retro lanes[*_`]*" + String.raw`\s*:`);
const retroSettings = re(
  String.raw`^\s*(?:\ufeff\s*)?(?:[-*+|]\s*)?[*_` + "`]*Retro[*_`]*" + String.raw`\s*[:|]`,
);
const capMention = re(String.raw`\bcap_exempt_severity\b`);
const malformedRetro = re(
  String.raw`^\s*(?:\ufeff\s*)?(?:(?:[-*+|>•]|\d+[.)])\s*)?[*_` +
    "`]*Retros?[*_`]*" +
    String.raw`\s*(?:[:={|]|$)`,
);
const highRisk = re(String.raw`^\s*[*_` + "`]*High risk[*_`]*" + String.raw`\s*:`);
const anyHeading = pythonRegex(String.raw`^#{1,6}\s+`);
const nested = pythonRegex(String.raw`^[ \t]+[-*+]\s+`);
const plus = pythonRegex(String.raw`^\+\s+`);
const indented = pythonRegex(String.raw`^[ \t]+\S`);
const bullet = pythonRegex(String.raw`^[-*]\s+`);
const field = pythonRegex(String.raw`^[-*]\s+([^:\n]+?):\s*(.*)$`);
// Without a colon the lazy key group would rescan the line for every split of the
// leading whitespace, so colon-free lines skip the regex (they never match).
const fieldMatch = (line: string) => (line.includes(":") ? field.exec(line) : null);
const markerPrefix = pythonRegex(String.raw`^\s*(?:[-*+|]\s*)?`);
const decode = (bytes: Uint8Array) => new TextDecoder("utf-8").decode(bytes);

const stripMarkup = (raw: string): string => {
  let key = strip(raw);
  for (const wrap of ["**", "__", "`"]) {
    if (key.length > 2 * wrap.length && key.startsWith(wrap) && key.endsWith(wrap)) {
      key = strip(key.slice(wrap.length, -wrap.length));
    }
  }
  return key;
};

const isRetroDeclaration = (line: string) => retroLanes.test(line) || retroSettings.test(line);

function capped(items: readonly string[], full: boolean): string[] {
  if (full || items.length <= LIST_CAP) return [...items];
  return [...items.slice(0, LIST_CAP), `… ${items.length - LIST_CAP} more (rerun with --full)`];
}

interface BulletState extends Policy {
  last: string | undefined;
  seenBullet: boolean;
  riskDiagnostics: (string | undefined)[];
}

function reject(state: BulletState, line: string, message: string): void {
  state.errors.push(message);
  const candidate = stripMarkup(line.replace(markerPrefix, "").split(":")[0] ?? "");
  const key = retroSettings.test(line) ? "Retro" : KEY_MAP.get(candidate.toLowerCase());
  if (key === "High risk") state.riskDiagnostics.push(undefined);
  for (const [name, mention] of GATES) if (mention.test(line)) state.invalidFields.add(name);
  if (key === "Retro lanes" || key === "Retro land" || key === "Retro")
    state.invalidFields.add(key);
  if (capMention.test(line)) state.invalidFields.add("Retro");
}

function addField(state: BulletState, line: string, full: boolean): void {
  const match = fieldMatch(line);
  if (!match)
    return reject(state, line, `malformed policy line (expected '- Key: value'): ${strip(line)}`);
  const raw = stripMarkup(match[1] ?? "");
  const value = strip(match[2] ?? "");
  const key = KEY_MAP.get(raw.toLowerCase());
  if (key === undefined) {
    const known = capped(
      POLICY_KEYS.filter((name) => name !== "Retro lanes"),
      full,
    ).join(", ");
    return reject(state, line, `unknown policy key ${pyRepr(raw)} (expected one of: ${known})`);
  }
  const problem = state.fields.has(key)
    ? `duplicate policy key ${pyRepr(key)}`
    : value
      ? undefined
      : `${key}: empty value`;
  if (problem !== undefined) {
    state.errors.push(problem);
    state.invalidFields.add(key);
    return;
  }
  state.fields.set(key, value);
  state.last = key;
}

function parseLine(state: BulletState, line: string, full: boolean): void {
  const last = state.last;
  state.last = undefined;
  if (strip(line) === "" || anyHeading.test(line)) return;
  if (nested.test(line))
    return reject(state, line, `nested bullets are not supported in policy: ${strip(line)}`);
  if (plus.test(line))
    return reject(state, line, `unsupported '+' bullet (use '- Key: value'): ${strip(line)}`);
  if (indented.test(line)) {
    if (last === undefined || gateDeclaration.test(line) || isRetroDeclaration(line)) {
      return reject(state, line, `unexpected indented line in policy: ${strip(line)}`);
    }
    if (highRisk.test(line))
      state.riskDiagnostics.push(`unexpected indented line in policy: ${strip(line)}`);
    state.fields.set(last, `${state.fields.get(last) ?? ""} ${strip(line)}`);
    state.last = last;
    return;
  }
  if (bullet.test(line)) {
    state.seenBullet = true;
    return addField(state, line, full);
  }
  const message = `non-bullet line in policy section (expected '- Key: value'): ${strip(line)}`;
  const preambleEnds =
    gateDeclaration.test(line) ||
    isRetroDeclaration(line) ||
    (malformedRetro.test(line) && capMention.test(line));
  if (state.seenBullet || preambleEnds) reject(state, line, message);
  else if (highRisk.test(line)) state.riskDiagnostics.push(message);
}

/** Fields and structural diagnostics of a policy section's lines. */
export function parsePolicyLines(lines: readonly string[], full = false): Policy {
  const state: BulletState = {
    found: true,
    fields: new Map(),
    warnings: [],
    errors: [],
    invalidFields: new Set(),
    typed: false,
    last: undefined,
    seenBullet: false,
    riskDiagnostics: [],
  };
  // Callers pass splitlines() output; an element with a line break is split the same way so
  // the line regexes never see one (an empty element stays a blank line).
  const split = lines.flatMap((line) => {
    const parts = splitLines(line);
    return parts.length === 0 ? [""] : parts;
  });
  for (const line of policyText(split)) parseLine(state, line, full);
  if (
    state.riskDiagnostics.length > 0 &&
    (state.fields.has("Retro lanes") || state.invalidFields.has("Retro lanes"))
  ) {
    state.invalidFields.add("High risk");
    state.errors.push(...state.riskDiagnostics.filter((message) => message !== undefined));
  }
  const { last: _last, seenBullet: _seen, riskDiagnostics: _risk, ...policy } = state;
  return policy;
}

function readLines(read: PolicyRead, file: PolicyFile): { lines?: string[]; error?: string } {
  try {
    const bytes = read(file);
    return bytes === undefined ? {} : { lines: splitLines(decode(bytes)) };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * `.agents/orchestration.md`, else the `## Orchestration` section of `AGENTS.md`.
 * `repoDir` only labels AGENTS.md read errors, as Python does.
 */
export function loadPolicy(
  repoDir: string,
  read: PolicyRead,
  check?: FieldCheck,
  full = false,
): Policy {
  const none: Policy = {
    found: false,
    fields: new Map(),
    warnings: [],
    errors: [],
    invalidFields: new Set(),
    typed: true,
  };
  const typed = check !== undefined;
  const dot = readLines(read, ".agents/orchestration.md");
  const failed = (source: PolicyFile, error: string): Policy => ({
    found: true,
    source,
    fields: new Map(),
    warnings: [],
    errors: [error],
    invalidFields: new Set(),
    typed,
  });
  if (dot.error !== undefined)
    return failed(".agents/orchestration.md", `cannot read .agents/orchestration.md: ${dot.error}`);
  const agents = readLines(read, "AGENTS.md");
  const section = agents.error === undefined ? agentsSection(agents.lines ?? []) : [];
  const parsed = (lines: readonly string[], source: PolicyFile): Policy => {
    const { found, fields, warnings, errors, invalidFields } = parsePolicyLines(lines, full);
    return { found, source, fields, warnings, errors, invalidFields, typed };
  };
  let policy: Policy;
  if (dot.lines) {
    policy = parsed(dot.lines, ".agents/orchestration.md");
    if (section?.some(isKeyedBullet) === true) {
      policy.warnings.push(
        "both .agents/orchestration.md and AGENTS.md ## Orchestration exist; ignoring AGENTS.md section",
      );
    }
  } else if (agents.error !== undefined) {
    const label = repoDir === "" || repoDir.endsWith("/") ? repoDir : `${repoDir}/`;
    return failed("AGENTS.md", `cannot read ${label}AGENTS.md: ${agents.error}`);
  } else if (section) {
    policy = parsed(section, "AGENTS.md");
  } else {
    return none;
  }
  // A native build throws when a loop runs over `check ? policy.fields : []`.
  if (check !== undefined)
    for (const [key, value] of Array.from(policy.fields)) {
      const errors = check(key, value, policy.source ?? "AGENTS.md");
      policy.errors.push(...errors);
      if (errors.length > 0) policy.invalidFields.add(key);
    }
  return policy;
}

function repairLine(policy: Policy, rerun: string): string | undefined {
  const source = policy.source ?? "AGENTS.md";
  const invalid = policy.invalidFields;
  if (invalid.has("Publish-mode")) {
    const duplicate = policy.errors.some((error) =>
      error.includes("duplicate policy key 'Publish-mode'"),
    );
    const fix = duplicate
      ? "remove duplicate Publish-mode entries and keep one"
      : "set Publish-mode to draft+hold, ready+hold, or queue-on-publish";
    return `action: edit ${source}: ${fix}; then run ${rerun}`;
  }
  if (invalid.has("Skill-version")) {
    const edit = policy.fields.has("Skill-version")
      ? "replace the Skill-version declaration with one"
      : "keep one";
    return `action: edit ${source}: ${edit} '- Skill-version: >=X.Y.Z' line using the required release numbers`;
  }
  return invalid.has("Retro")
    ? `action: fix the retro policy in ${source} and run ${rerun}`
    : undefined;
}

export interface PolicyDecision {
  ok: boolean;
  /** False when no FieldCheck ran: the line then only says to run the full Python check. */
  typed: boolean;
  line: string;
}

/**
 * The final `ok:`, `error:` or `action:` line of `orch.py policy` for this result.
 * `rerun` is the policy check command that the action lines name.
 */
export function policyDecision(policy: Policy, rerun: string): PolicyDecision {
  if (!policy.found) return { ok: true, typed: true, line: "ok: no policy found (defaults apply)" };
  if (!policy.typed) {
    const line = `action: typed policy checks are not ported; run ${rerun}`;
    return { ok: false, typed: false, line };
  }
  const repair = repairLine(policy, rerun);
  if (repair !== undefined) return { ok: false, typed: true, line: repair };
  if (policy.errors.length > 0) {
    const action =
      "proceed with skill defaults for the invalid field(s) and tell the user once (converting is their call; references/repo-policy.md)";
    return {
      ok: false,
      typed: true,
      line: `error: ${policy.errors.length} problem(s); action: ${action}`,
    };
  }
  const count = policy.fields.size;
  return {
    ok: true,
    typed: true,
    line: `ok: policy valid (${count} field${count === 1 ? "" : "s"})`,
  };
}
