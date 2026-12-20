import { pythonRegex } from "../parity/regex.ts";

type CiFailureCategory = "infra" | "env" | "intermittent" | "defect";

type CiFailureAction = "retry" | "retry_once" | "fix_environment" | "fix_defect";

export type CiFailureInput = {
  /** Combined failure summary, annotation, or log excerpt to classify. */
  summary: string;
  /** Optional HTTP status code observed from the forge or check run. */
  statusCode?: number;
  /** Optional caller-supplied flake signatures (case-insensitive substring match). */
  flakeSignatures?: readonly string[];
  /** Optional rerun count already attempted for this check run. */
  rerunsAttempted?: number;
};

export type CiFailureClassification = {
  category: CiFailureCategory;
  retryable: boolean;
  max_reruns: 0 | 1 | 2;
  action: CiFailureAction;
  reason_code: string;
};

type PatternRule = {
  readonly reason_code: string;
  readonly markers: readonly string[];
};

const INFRA_RULES: readonly PatternRule[] = [
  {
    reason_code: "infra_runner_lost",
    markers: [
      "runner has received a shutdown signal",
      "lost communication with the server",
      "runner lost",
      "hosted runner lost",
      "hosted runner disconnected",
      "hosted runner terminated",
      "hosted runner shut down",
      "hosted runner shutdown",
      "the runner has been terminated",
    ],
  },
  {
    reason_code: "infra_runner_oom",
    markers: [
      "out of memory",
      "oom killed",
      "oom-killed",
      "exit code 137",
      "cannot allocate memory",
    ],
  },
  {
    reason_code: "infra_disk_full",
    markers: ["no space left on device", "enospc", "disk full"],
  },
  {
    reason_code: "infra_rate_limit",
    markers: [
      "secondary rate limit",
      "api rate limit exceeded",
      "rate limit exceeded",
      "abuse detection",
      "too many requests",
    ],
  },
  {
    reason_code: "infra_http_5xx",
    markers: [
      "502 bad gateway",
      "503 service unavailable",
      "504 gateway timeout",
      "500 internal server error",
      "http 500",
      "http 502",
      "http 503",
      "http 504",
      "status code 502",
      "status code 503",
      "status code 504",
      "status 502",
      "status 503",
      "status 504",
    ],
  },
  {
    reason_code: "infra_network_transient",
    markers: [
      "econnreset",
      "etimedout",
      "enotfound",
      "eai_again",
      "tls handshake timeout",
      "connection reset by peer",
      "could not resolve host",
      "temporary failure in name resolution",
      "network is unreachable",
    ],
  },
  {
    reason_code: "infra_action_download",
    markers: [
      "failed to download action",
      "unable to download action",
      "action download timeout",
      "failed to resolve action download",
    ],
  },
];

const ENV_RULES: readonly PatternRule[] = [
  {
    reason_code: "env_missing_tool",
    markers: [
      "command not found",
      "executable file not found",
      "is not recognized as an internal or external command",
      "no such binary",
      "missing tool",
    ],
  },
  {
    reason_code: "env_version_mismatch",
    markers: [
      "unsupported node",
      "requires node",
      "wrong node version",
      "node version mismatch",
      "python version",
      "ruff version",
      "version mismatch",
      "unsupported engine",
      "incompatible node version",
    ],
  },
  {
    reason_code: "env_auth_failed",
    markers: [
      "missing secret",
      "secret is not set",
      "token is missing",
      "invalid token",
      "bad credentials",
      "authentication failed",
      "resource not accessible by integration",
      "http 401",
      "http 403",
      "unauthorized",
    ],
  },
  {
    reason_code: "env_runner_os_mismatch",
    markers: [
      "unsupported platform",
      "runner os mismatch",
      "incompatible architecture",
      "bad cpu type",
      "exec format error",
    ],
  },
];

const INTERMITTENT_RULES: readonly PatternRule[] = [
  {
    reason_code: "intermittent_port_in_use",
    markers: ["eaddrinuse", "address already in use", "port already in use", "port in use"],
  },
  {
    reason_code: "intermittent_deadlock",
    markers: ["deadlock", "lock timeout", "database is locked", "resource busy"],
  },
  {
    reason_code: "intermittent_timeout",
    markers: ["timed out", "operation timeout", "wait timeout", "test timeout"],
  },
  {
    reason_code: "intermittent_transport_reset",
    markers: ["broken pipe", "socket hang up", "transport reset", "stream reset", "epipe"],
  },
];

const DEFECT_RULES: readonly PatternRule[] = [
  {
    reason_code: "defect_assertion_failure",
    markers: ["assertionerror", "assertion failed", "assert.equal", "assert.deep"],
  },
  {
    reason_code: "defect_compile_or_type_error",
    markers: [
      "typeerror:",
      "syntaxerror:",
      "referenceerror:",
      "error ts",
      "failed to compile",
      "compilation failed",
      "build failed",
    ],
  },
  {
    reason_code: "defect_lint_failure",
    markers: ["oxlint", "eslint", "ruff check", "lint error", "formatting check failed"],
  },
  {
    reason_code: "defect_test_failure",
    markers: ["test failed", "failing tests", "tests failed"],
  },
];

const META_CHARS = new Set(".*+?^${}()|[]\\");

type CompiledTier = {
  readonly regex: RegExp;
  readonly rules: readonly PatternRule[];
  readonly reasonByMarker: ReadonlyMap<string, string>;
};

function escapeRegexLiteral(literal: string): string {
  let out = "";
  for (const ch of literal) out += META_CHARS.has(ch) ? "\\" + ch : ch;
  return out;
}

function compileTier(rules: readonly PatternRule[]): CompiledTier {
  const reasonByMarker = new Map<string, string>();
  const alternatives: string[] = [];
  for (const rule of rules) {
    for (const marker of rule.markers) {
      reasonByMarker.set(marker, rule.reason_code);
      alternatives.push(escapeRegexLiteral(marker));
    }
  }
  return {
    regex: pythonRegex(`(?:${alternatives.join("|")})`, "i"),
    rules,
    reasonByMarker,
  };
}

const INFRA_TIER = compileTier(INFRA_RULES);
const ENV_TIER = compileTier(ENV_RULES);
const INTERMITTENT_TIER = compileTier(INTERMITTENT_RULES);
const DEFECT_TIER = compileTier(DEFECT_RULES);

function firstMatch(text: string, tier: CompiledTier): string | undefined {
  const match = tier.regex.exec(text);
  if (match === null) return undefined;
  const hit = match[0].toLowerCase();
  const direct = tier.reasonByMarker.get(hit);
  if (direct !== undefined) return direct;
  for (const rule of tier.rules) {
    for (const marker of rule.markers) {
      if (text.toLowerCase().includes(marker)) return rule.reason_code;
    }
  }
  return undefined;
}

function matchFlakeSignature(text: string, signatures: readonly string[] | undefined): boolean {
  if (signatures === undefined || signatures.length === 0) return false;
  const lower = text.toLowerCase();
  for (const raw of signatures) {
    const signature = raw.trim().toLowerCase();
    if (signature !== "" && lower.includes(signature)) return true;
  }
  return false;
}

function classifyInfraStatus(statusCode: number | undefined): string | undefined {
  if (statusCode === 429) return "infra_rate_limit";
  if (statusCode === 500 || statusCode === 502 || statusCode === 503 || statusCode === 504) {
    return "infra_http_5xx";
  }
  return undefined;
}

/**
 * Deterministically classify a CI check or job failure using strict precedence:
 * infra > env > intermittent > defect.
 *
 * Returns only closed category fields and static reason codes; raw log text,
 * secrets, and file paths are never echoed in the result.
 *
 * For `infra` failures, `retryable` stays `true` and `action` stays `"retry"`
 * even when `rerunsAttempted >= max_reruns`; callers are responsible for
 * enforcing `max_reruns` (e.g. stopping retries once `rerunsAttempted >= max_reruns`).
 */
export function classifyCiFailure(input: CiFailureInput): CiFailureClassification {
  const text = input.summary;
  const rerunsAttempted = input.rerunsAttempted ?? 0;

  const infraReason = classifyInfraStatus(input.statusCode) ?? firstMatch(text, INFRA_TIER);
  if (infraReason !== undefined) {
    return {
      category: "infra",
      retryable: true,
      max_reruns: 2,
      action: "retry",
      reason_code: infraReason,
    };
  }

  const envReason =
    input.statusCode === 401 || input.statusCode === 403
      ? "env_auth_failed"
      : firstMatch(text, ENV_TIER);
  if (envReason !== undefined) {
    return {
      category: "env",
      retryable: false,
      max_reruns: 0,
      action: "fix_environment",
      reason_code: envReason,
    };
  }

  const intermittentReason = matchFlakeSignature(text, input.flakeSignatures)
    ? "intermittent_flake_signature"
    : firstMatch(text, INTERMITTENT_TIER);
  if (intermittentReason !== undefined) {
    const exhausted = rerunsAttempted >= 1;
    return {
      category: "intermittent",
      retryable: !exhausted,
      max_reruns: 1,
      action: exhausted ? "fix_defect" : "retry_once",
      reason_code: intermittentReason,
    };
  }

  return {
    category: "defect",
    retryable: false,
    max_reruns: 0,
    action: "fix_defect",
    reason_code: firstMatch(text, DEFECT_TIER) ?? "defect_unclassified",
  };
}
