type Kind = "store" | "store_true" | "append" | "extend" | "append_opt" | "store_opt";
type Extra = {
  readonly choices?: readonly string[];
  readonly int?: true;
  readonly path?: true;
  readonly required?: true;
  readonly suppress?: true;
};
export type Action = Extra & {
  readonly flags: readonly string[];
  readonly dest: string;
  readonly kind: Kind;
};
export type CommandSpec = {
  readonly command: "scope" | "review-round" | "land-check" | "select" | "escalate" | "launch";
  readonly usageTail: string;
  readonly hasCheckoutAlias: boolean;
  readonly optionalPositional?: true;
  readonly actions: readonly Action[];
  readonly exclusive: readonly (readonly string[])[];
};

const ROLES: readonly string[] = ["implementer", "reviewer", "orchestrator"];
const TIERS: readonly string[] = ["trivial", "standard", "hard", "frontier"];
const RISKS: readonly string[] = ["low", "medium", "high"];
const COORD: readonly string[] = ["0", "1", "2"];
const CAUSES: readonly string[] = ["rework", "findings", "status"];
const MERGE_METHODS: readonly string[] = ["squash", "merge", "rebase"];
const REVIEW_RESULTS: readonly string[] = ["clean", "findings", "regression", "design-gap"];
const SURFACE_RULES: readonly string[] = [
  "owner-steers",
  "other-repo",
  "stacked",
  "phases",
  "children",
  "hours",
  "bounded-work",
  "harness",
];
const PATH: Extra = { path: true };
const REQ: Extra = { required: true };
const INT: Extra = { int: true };
const SUPPRESS: Extra = { suppress: true };
const RISK: Extra = { choices: RISKS };
const METHOD: Extra = { choices: MERGE_METHODS };

const s = (flag: string, dest: string, extra: Extra = {}): Action => ({
  flags: [flag],
  dest,
  kind: "store",
  ...extra,
});
const b = (flag: string, dest: string): Action => ({ flags: [flag], dest, kind: "store_true" });
const ap = (flag: string, dest: string): Action => ({ flags: [flag], dest, kind: "append" });
const al = (flags: readonly string[], dest: string, extra: Extra = {}): Action => ({
  flags,
  dest,
  kind: "store",
  ...extra,
});

// Action order mirrors build_parser(core) in orch_cli.py + orch_cli_options.py.
const COMMON: readonly Action[] = [
  b("--full", "full"),
  s("--assets", "assets", PATH),
  s("--now", "now"),
  s("--catalog", "catalog", PATH),
];
const IDEM = s("--idempotency-key", "idempotency_key", SUPPRESS);

export const SCOPE_SPEC: CommandSpec = {
  command: "scope",
  usageTail: "",
  hasCheckoutAlias: true,
  exclusive: [],
  actions: [
    ...COMMON,
    s("--base", "base", REQ),
    s("--head", "head"),
    s("--max-files", "max_files", INT),
    s("--max-lines", "max_lines", INT),
    { flags: ["--expect"], dest: "expect", kind: "extend", path: true },
    al(["--repo", "--repo-dir"], "repo", PATH),
    s("--role", "role", { choices: ROLES }),
    s("--task", "task", { choices: ["implementation", "confirmation"] }),
    s("--risk", "risk", RISK),
    s("--outcome", "outcome"),
    s("--stop", "stop"),
    s("--ref", "ref"),
    s("--author", "author"),
    s("--author-role", "author_role", { choices: ["implementer", "orchestrator"] }),
    s("--ledger", "ledger", PATH),
    IDEM,
  ],
};

export const REVIEW_ROUND_SPEC: CommandSpec = {
  command: "review-round",
  usageTail: " [--assets FILE]",
  hasCheckoutAlias: false,
  exclusive: [],
  actions: [
    ...COMMON,
    s("--available", "available"),
    s("--selection", "selection"),
    al(["--repo", "--repo-name"], "repo"),
    s("--repo-dir", "repo_dir", PATH),
    s("--ref", "ref", REQ),
    s("--run-id", "run_id"),
    s("--forge-state", "forge_state", PATH),
    s("--result", "result", { choices: REVIEW_RESULTS }),
    ap("--finding-class", "finding_class"),
    { flags: ["--adjudicate"], dest: "adjudicate", kind: "append_opt" },
    s("--from-report", "from_report", PATH),
    b("--self", "self_review"),
    b("--text-only", "text_only"),
    b("--brief", "brief"),
    b("--cap", "cap"),
    b("--close-and-redesign", "close_and_redesign"),
    s("--base", "base"),
    s("--head", "head"),
    s("--delta-from", "delta_from"),
    s("--rebase-from", "rebase_from"),
    s("--merge-from", "merge_from"),
    ap("--resolves", "resolves"),
    ap("--evidence", "evidence"),
    b("--dirty", "dirty"),
    s("--reviewer", "reviewer"),
    s("--implementer", "implementer"),
    s("--report", "report"),
    b("--land", "land"),
    s("--adapter", "adapter"),
    s("--target", "target"),
    s("--risk", "risk", RISK),
    b("--wait-checks", "wait_checks"),
    s("--merge-method", "merge_method", METHOD),
    s("--attestation", "attestation", PATH),
    s("--ledger", "ledger", PATH),
    IDEM,
  ],
};

export const LAND_CHECK_SPEC: CommandSpec = {
  command: "land-check",
  usageTail: "",
  hasCheckoutAlias: true,
  exclusive: [
    ["adapter", "forge_state"],
    ["write_receipt", "receipt"],
  ],
  actions: [
    ...COMMON,
    b("--plan", "plan"),
    s("--repo-name", "repo_name"),
    s("--ref", "ref", REQ),
    s("--risk", "risk", { required: true, choices: RISKS }),
    s("--available", "available"),
    al(["--repo", "--repo-dir"], "repo", PATH),
    s("--base", "base"),
    s("--head", "head"),
    s("--attestation", "attestation", PATH),
    s("--adapter", "adapter"),
    s("--forge-state", "forge_state", PATH),
    s("--target", "target"),
    s("--write-receipt", "write_receipt", PATH),
    s("--receipt", "receipt", PATH),
    s("--operation", "operation", { choices: ["queue", "merge"] }),
    b("--wait-checks", "wait_checks"),
    { flags: ["--retry-removed"], dest: "retry_removed", kind: "store_opt" },
    s("--queue-confirmation", "queue_confirmation", { choices: ["pending", "not-admitted"] }),
    b("--status", "status"),
    s("--merge-method", "merge_method", METHOD),
    s("--ledger", "ledger", PATH),
    s("--clear-followup", "clear_followup"),
    s("--entry", "entry"),
    IDEM,
  ],
};

const ss = (flags: string, extra: Extra = {}): Action[] =>
  flags.split(" ").map((f) => s(f, f.slice(2).replaceAll("-", "_"), extra));
const bs = (flags: string): Action[] =>
  flags.split(" ").map((f) => b(f, f.slice(2).replaceAll("-", "_")));

export const SELECT_SPEC: CommandSpec = {
  command: "select",
  usageTail: " [--repo-dir DIR]",
  hasCheckoutAlias: false,
  exclusive: [],
  actions: [
    ...COMMON,
    ...ss(
      "--base --head --run-id --rubric --repo --available --override --reason --prefer-family --ref --implementer --current",
    ),
    ...ss("--repo-dir --plan --plans-dir --ledger", PATH),
    ...bs("--final-review --ui --fail-on-low"),
    s("--surface-rule", "surface_rule", { choices: SURFACE_RULES }),
    s("--role", "role", { choices: ROLES }),
    s("--complexity", "complexity", { choices: TIERS }),
    s("--risk", "risk", RISK),
    s("--coordination", "coordination", { int: true, choices: COORD }),
    s("--fallback", "fallback", { choices: ["proceed", "defer", "ask"] }),
    s("--below-tier", "below_tier", { choices: ["stage", "wait", "proceed"] }),
    s("--phase", "phase", { choices: ["plan", "review", "supervise"] }),
    { flags: ["--paths"], dest: "paths", kind: "extend", path: true },
    ap("--exclude-provider", "exclude_provider"),
    IDEM,
  ],
};

export const ESCALATE_SPEC: CommandSpec = {
  command: "escalate",
  usageTail: "",
  hasCheckoutAlias: false,
  exclusive: [],
  actions: [
    ...COMMON,
    ...ss("--repo-name --implementer --run-id --to"),
    ...ss("--ref --current --available", REQ),
    s("--ledger", "ledger", PATH),
    ...bs("--dry-run --approved"),
    s("--role", "role", { required: true, choices: ROLES }),
    s("--cause", "cause", { required: true, choices: CAUSES }),
    s("--findings", "findings", INT),
    s("--complexity", "complexity", { choices: TIERS }),
    s("--risk", "risk", RISK),
    s("--coordination", "coordination", { int: true, choices: COORD }),
    IDEM,
  ],
};

export const LAUNCH_SPEC: CommandSpec = {
  command: "launch",
  usageTail: "",
  hasCheckoutAlias: false,
  optionalPositional: true,
  exclusive: [["print_brief", "check_brief"]],
  actions: [
    ...COMMON,
    ...ss(
      "--parent --ref --run-id --head --available --conversation-language --harness --resume --codex-profile --run-resume",
    ),
    ...ss("--plans-dir --check-brief --ledger --out", PATH),
    ...bs("--print-brief --doc-review --no-doc-review --no-probe"),
    s("--brief-role", "brief_role", { choices: ROLES }),
    s("--phase", "phase", { choices: ["prepare", "implement"] }),
    s("--review-required", "review_required", { choices: ["yes", "no"] }),
    { flags: ["--paths"], dest: "paths", kind: "extend", path: true },
    ap("--exclude-provider", "exclude_provider"),
    IDEM,
  ],
};
