import { preference } from "../../core/assets.ts";
import { pyRepr } from "../../core/policy-text.ts";
import type { YamlMap, YamlValue } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { trimNoBom as pyStrip } from "../../plan-catalog/queries.ts";
import { finish, handled } from "../shared/result.ts";
import { failureRegex, parseResetZoned, type KnownEntry } from "./failure-config.ts";
import { InvalidFailureRegex } from "./failure-regex.ts";

export * as cfg from "./failure-config.ts";
export type { KnownEntry };

export const RETRY_CLASSES = ["context-cap", "tool", "unknown"] as const;
export const MAX_RETRIES = 2;
export const RESERVE_BEFORE_RETRY =
  "rerun orch.py select and log its new selection with orch.py log --event select before dispatch";
export const FAILURE_CATEGORIES: Readonly<Record<string, string>> = {
  infra: "no-ops",
  tool: "tool-economy",
  refusal: "refusal",
};
export const RERUN_ACTION_TEXT =
  "rerun the failed job or command once (references/verification.md); if it fails again, diagnose it as a real failure";

const re = (p: string, flags = "i"): RegExp => pythonRegex(p, flags);
const WS_RE = re(String.raw`\s+`, "g");
const ACCOUNT_QUOTA = String.raw`hit your (?:weekly|usage|daily|monthly|session)\b|(?:weekly|usage|daily|monthly|session) limit|quota (?:reached|exceeded|limit)`;
const TOKEN_RATE = String.raw`tokens?[ -]*(?:per|/)[ -]*min(?:ute)?s?|per[ -]minute[ -]tokens?`;
const REQUEST_RATE = String.raw`requests?[ -]*(?:per|/)[ -]*min(?:ute)?s?|per[ -]minute[ -]requests?`;
const RATE_SIGNAL = String.raw`(?:\b(?:rate[ _-]?limits?|throttl\w*|too many requests)\b|\b(?:http(?:/\d(?:\.\d)?)?|status(?:[ _-]code)?|error(?:[ _-]code)?|code)[ /:=]+429\b)`;
const ACCOUNT_QUOTA_RE = re(ACCOUNT_QUOTA);
const QUOTA_RE = re(
  `${ACCOUNT_QUOTA}|rate[ _-]?limit|too many requests|try again (?:at|in)|resource[_ ]exhausted`,
);
const MINUTE_THROTTLE_RE = re(
  `${RATE_SIGNAL}[^.!?;]{0,64}?(?<![.\\w])(?:rpm|tpm|${TOKEN_RATE}|${REQUEST_RATE})\\b|(?<![.\\w])(?:rpm|tpm|${TOKEN_RATE}|${REQUEST_RATE})\\b[^.!?;]{0,64}?${RATE_SIGNAL}|\\b(?:limit(?:s|ed)?|exceeded)\\b[^.!?;]{0,64}?\\b(?:${TOKEN_RATE}|${REQUEST_RATE})\\b|\\b(?:${TOKEN_RATE}|${REQUEST_RATE})\\b[^.!?;]{0,64}?\\b(?:limit(?:s|ed)?|exceeded)\\b`,
);
const AUTH_RE = re(
  String.raw`\b(?:401|403|unauthori[sz]ed|forbidden|authentication failed|invalid api key)\b`,
);
const INFRA_RE = re(
  String.raw`ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|socket hang up|TLS handshake timeout|connection (?:reset|refused|timed out)|network is unreachable|(?:HTTP\S*|status(?: code)?|code)[ /:=]*50[234]\b|bad gateway|service unavailable|gateway time-?out|runner (?:lost|preempted|shut ?down)|lost (?:communication|connection) with (?:the )?(?:server|runner)`,
);
const CONTEXT_RE = re(
  String.raw`context[ _-]?(?:length|window|limit)|prompt is too long|maximum context|exceeds? the (?:maximum )?context|max(?:imum)?[ _-]?turns|turn limit|too many tokens|token limit`,
);
const TOOL_RE = re(
  String.raw`InputValidationError|tool[ _-]?use[ _-]?error|tool (?:error|call failed|execution failed)|invalid tool|unknown tool|spawn\b.{0,80}\bENOENT|harness error`,
);
const RESETS_RE = re(String.raw`\bresets?\b`);
const CAP_RE = re(
  String.raw`\bmodel does not support (tool use|tool calling|reasoning effort|service tier)\b`,
);
const CAP_CODE_RE = re(
  String.raw`\b(?:unsupported_tool_use|unsupported_reasoning_effort|unsupported_service_tier)\b`,
);
const CAP_MAP: Readonly<Record<string, string>> = {
  "tool use": "tool_use",
  "tool calling": "tool_use",
  "reasoning effort": "effort",
  "service tier": "service_tier",
  unsupported_tool_use: "tool_use",
  unsupported_reasoning_effort: "effort",
  unsupported_service_tier: "service_tier",
};
const HARNESS_FAMILIES = new Map([
  ["antigravity", "google"],
  ["claude", "anthropic"],
  ["claudeAgent", "anthropic"],
  ["codex", "openai"],
]);
export const REFUSAL_FIELD_RE = re(
  String.raw`(?<!\w)["']?(?:finish_?reason|stop_?reason|block_?reason|(?:error_?)?code|(?:error_?)?type)["']?\s*[:=]\s*(?:"([\w-]+)"|'([\w-]+)'|([\w-]+))(?=$|[\s,;)}\]])`,
  "ig",
);
const OTHER_CLASSES: ReadonlyArray<readonly [string, RegExp]> = [
  ["context-cap", CONTEXT_RE],
  ["infra", INFRA_RE],
  ["tool", TOOL_RE],
];

export type ClassifyResult = {
  readonly cls: string;
  readonly knownHit: KnownEntry | undefined;
  readonly resetMs: number | null;
  readonly resetOff?: number;
};
export type RefusalSelectors = {
  readonly backend: string | undefined;
  readonly family: string | undefined;
  readonly modelFamily: string | undefined;
  readonly provider?: string | undefined;
};

export function parseKnown(items: readonly string[]): KnownEntry[] {
  return items.map((item) => {
    const idx = item.indexOf("=>");
    const [rx, act] =
      idx < 0 ? ["", ""] : [pyStrip(item.slice(0, idx)), pyStrip(item.slice(idx + 2))];
    if (!rx || !act) throw new Error(`--known needs REGEX=>ACTION, got: ${item}`);
    const collapsed = act.split(WS_RE).filter(Boolean).join(" ");
    const action = collapsed === "rerun" ? RERUN_ACTION_TEXT : collapsed;
    try {
      return { pattern: failureRegex(rx, "i"), regexText: rx, action };
    } catch (error) {
      const reason = error instanceof Error ? error.message : "unsupported expression";
      throw new Error(`--known regex ${pyRepr(rx)}: ${reason}`);
    }
  });
}

export type ClassifyOptions = {
  readonly known?: readonly KnownEntry[];
  readonly refusals?: readonly RegExp[]; // Compiled for a full match of the structured field.
  readonly refusalText?: readonly RegExp[];
  readonly nowOffset?: number;
  readonly timeZone?: string;
};
const NONE = (
  cls: string,
  knownHit?: KnownEntry,
  resetMs: number | null = null,
  resetOff?: number,
): ClassifyResult => ({ cls, knownHit, resetMs, ...(resetOff !== undefined ? { resetOff } : {}) });

const isRefusal = (text: string, o?: ClassifyOptions): boolean => {
  if ((o?.refusalText ?? []).some((p) => p.test(text))) return true;
  const values = [...text.matchAll(REFUSAL_FIELD_RE)].flatMap((m) => m[1] ?? m[2] ?? m[3] ?? []);
  return values.some((v) => (o?.refusals ?? []).some((p) => p.test(v)));
};

const resetOf = (
  message: string,
  text: string,
  nowMs: number,
  quota: boolean,
  options?: ClassifyOptions,
) => {
  if (!quota && !RESETS_RE.test(text)) return null;
  const [off, tz] = [options?.nowOffset ?? 0, options?.timeZone];
  const first = parseResetZoned(text, nowMs, off, tz);
  return first === null && tz !== undefined && tz !== "" && message !== text
    ? parseResetZoned(message, nowMs, off, tz)
    : first;
};

export function classifyFailure(
  message: string,
  nowMs: number,
  options?: ClassifyOptions,
): ClassifyResult {
  const text = message.split(WS_RE).filter(Boolean).join(" ");
  if (isRefusal(text, options)) return NONE("refusal");
  const known = (options?.known ?? []).find((e) => e.pattern.test(text));
  if (known !== undefined) return NONE("infra", known);
  const quota = QUOTA_RE.test(text);
  const reset = resetOf(message, text, nowMs, quota, options);
  const other = OTHER_CLASSES.find(([, p]) => p.test(text))?.[0];
  if (
    other === undefined &&
    !ACCOUNT_QUOTA_RE.test(text) &&
    !AUTH_RE.test(text) &&
    MINUTE_THROTTLE_RE.test(text)
  )
    return NONE("rate-limit");
  if (quota || reset !== null) return NONE("quota", undefined, reset?.ms ?? null, reset?.off);
  return NONE(other ?? "unknown");
}

export function capabilityFailure(cls: string, text: string): string | undefined {
  if ((cls !== "tool" && cls !== "unknown") || AUTH_RE.test(text)) return undefined;
  const hit = CAP_RE.exec(text)?.[1] ?? CAP_CODE_RE.exec(text)?.[0];
  return hit === undefined ? undefined : CAP_MAP[hit.toLowerCase()];
}

export function refusalSelectors(
  backend: string | undefined,
  provider: string | undefined,
  modelFamily: string | undefined,
): RefusalSelectors {
  const family =
    HARNESS_FAMILIES.get(backend ?? "") ??
    [...HARNESS_FAMILIES].find(([p]) => provider !== undefined && provider.startsWith(p))?.[1];
  return { backend, family, modelFamily, provider };
}

export function compileRefusalPatterns(
  catalog: YamlMap | undefined,
  assets: YamlMap | undefined,
  s: RefusalSelectors,
  freeText: boolean,
): RegExp[] {
  const sources = [
    catalog?.get(freeText ? "refusal_text_patterns" : "refusal_patterns"),
    assets && preference(assets, freeText ? "refusal.text_patterns" : "refusal.patterns"),
  ];
  const keys = new Set(["*", s.backend, s.family, s.modelFamily, s.provider]);
  const out: RegExp[] = [];
  for (const src of sources) {
    if (!(src instanceof Map)) continue;
    for (const key of keys) {
      const vals: YamlValue | undefined = key === undefined ? undefined : src.get(key);
      if (!Array.isArray(vals)) continue;
      for (const p of vals)
        if (typeof p === "string")
          try {
            out.push(failureRegex(p, freeText ? "i" : "", !freeText));
          } catch (error) {
            if (!(error instanceof InvalidFailureRegex))
              finish(
                handled(1, [
                  `error: unsupported refusal pattern ${pyRepr(p)}`,
                  "action: replace the refusal pattern with a supported expression and rerun failure",
                ]),
              );
          }
    }
  }
  return out;
}
