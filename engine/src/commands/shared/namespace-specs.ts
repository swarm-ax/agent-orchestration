type Kind = "store" | "store_true" | "append" | "extend" | "append_opt" | "store_opt";
type Extra = {
  readonly choices?: readonly string[];
  readonly int?: true;
  readonly path?: true;
  readonly required?: true;
  readonly suppress?: true;
  /** An `append` whose default is None. */
  readonly nullable?: true;
};
export type Action = Extra & {
  readonly flags: readonly string[];
  readonly dest: string;
  readonly kind: Kind;
};
export type CommandSpec = {
  readonly command: "scope" | "review-round" | "land-check" | "select" | "dispatch-check";
  readonly usageTail: string;
  readonly hasCheckoutAlias: boolean;
  readonly actions: readonly Action[];
  readonly exclusive: readonly (readonly string[])[];
  /** The `exclusive` group argparse also requires one of. */
  readonly oneOf?: readonly string[];
  /** Flags registered with `help=argparse.SUPPRESS` (excluded from `_flag_hints`). */
  readonly hidden?: readonly string[];
};

const ROLES: readonly string[] = ["implementer", "reviewer", "orchestrator"];
const RISKS: readonly string[] = ["low", "medium", "high"];
const MERGE_METHODS: readonly string[] = ["squash", "merge", "rebase"];
const REVIEW_RESULTS: readonly string[] = ["clean", "findings", "regression", "design-gap"];
const SURFACE_RULES: readonly string[] =
  "owner-steers other-repo stacked phases children hours bounded-work harness".split(" ");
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
  hidden: ["--now", "--ledger", "--idempotency-key", "--repo-dir"],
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
  hidden: [
    "--full",
    "--assets",
    "--now",
    "--catalog",
    "--available",
    "--selection",
    "--adjudicate",
    "--brief",
    "--cap",
    "--close-and-redesign",
    "--land",
    "--adapter",
    "--target",
    "--risk",
    "--wait-checks",
    "--merge-method",
    "--attestation",
    "--ledger",
    "--idempotency-key",
  ],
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
  hidden: [
    "--now",
    "--wait-checks",
    "--retry-removed",
    "--queue-confirmation",
    "--ledger",
    "--clear-followup",
    "--entry",
    "--idempotency-key",
    "--repo-dir",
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
    s("--plan-ref", "plan_ref"),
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

const RANGE: readonly Action[] = [
  s("--base", "base"),
  s("--head", "head"),
  b("--final-review", "final_review"),
  s("--repo-dir", "repo_dir", PATH),
];
const WORK: readonly Action[] = [
  s("--role", "role", { choices: ROLES }),
  s("--complexity", "complexity", { choices: ["trivial", "standard", "hard", "frontier"] }),
  s("--risk", "risk", RISK),
];

export const SELECT_SPEC: CommandSpec = {
  command: "select",
  usageTail: " [--repo-dir DIR]",
  hasCheckoutAlias: false,
  exclusive: [],
  hidden: [
    "--now",
    "--base",
    "--head",
    "--final-review",
    "--repo-dir",
    "--repo",
    "--plan",
    "--plans-dir",
    "--ledger",
    "--ui",
    "--prefer-family",
    "--exclude-provider",
    "--idempotency-key",
  ],
  actions: [
    ...COMMON,
    s("--surface-rule", "surface_rule", { choices: SURFACE_RULES }),
    ...RANGE,
    s("--run-id", "run_id"),
    s("--rubric", "rubric"),
    s("--repo", "repo"),
    s("--plan", "plan", PATH),
    s("--plans-dir", "plans_dir", PATH),
    s("--ledger", "ledger", PATH),
    ...WORK,
    s("--coordination", "coordination", { int: true, choices: ["0", "1", "2"] }),
    s("--available", "available", REQ),
    s("--override", "override"),
    s("--reason", "reason"),
    b("--ui", "ui"),
    s("--prefer-family", "prefer_family"),
    s("--fallback", "fallback", { choices: ["proceed", "defer", "ask"] }),
    s("--below-tier", "below_tier", { choices: ["stage", "wait", "proceed"] }),
    s("--ref", "ref"),
    b("--fail-on-low", "fail_on_low"),
    s("--implementer", "implementer"),
    s("--phase", "phase", { choices: ["plan", "review", "supervise"] }),
    s("--current", "current"),
    { flags: ["--paths"], dest: "paths", kind: "extend", path: true },
    { flags: ["--exclude-provider"], dest: "exclude_provider", kind: "append", nullable: true },
    IDEM,
  ],
};

export const DISPATCH_CHECK_SPEC: CommandSpec = {
  command: "dispatch-check",
  usageTail: " [--repo-dir DIR]",
  hasCheckoutAlias: false,
  exclusive: [["selection", "expected"]],
  oneOf: ["selection", "expected"],
  hidden: ["--base", "--head", "--final-review", "--repo-dir", "--repo-name", "--idempotency-key"],
  actions: [
    ...COMMON,
    ...RANGE,
    s("--repo-name", "repo"),
    s("--ref", "ref", REQ),
    s("--harness", "current_harness", SUPPRESS),
    b("--resumed", "resumed"),
    s("--selection", "selection"),
    s("--worker-run", "worker_run"),
    s("--expected", "expected"),
    s("--observed", "observed"),
    s("--ledger", "ledger", PATH),
    b("--pay-per-use-approved", "pay_per_use_approved"),
    ...WORK,
    s("--provider", "provider"),
    s("--model", "model"),
    s("--effort", "effort"),
    s("--service-tier", "service_tier"),
    s("--executed-model", "executed_model"),
    IDEM,
  ],
};
