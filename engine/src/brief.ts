import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import { type BriefLedger, recentPathAntibodies } from "./brief-ledger.ts";
import { briefMatchPaths, launchBriefPaths } from "./brief-paths.ts";
import { Deferral } from "./commands/shared/result.ts";
import { pythonRegex } from "./parity/regex.ts";
import { receiptFields, receiptInstructions } from "./receipt.ts";
import { type PathAntibody, selectPathAntibodies } from "./review-pack/antibodies.ts";

const fencePattern = pythonRegex("^ {0,3}(`{3,}|~{3,})(.*)$");
const fieldPattern = pythonRegex(
  String.raw`^(?:#{1,6}\s+)?(?:\*\*)?([A-Z][A-Z_ /]+?)(?: \(short, required\))?(?:\*\*)?:(?:\*\*)?\s*(.*)$`,
);
const tablePipe = pythonRegex(String.raw`(?<!\\)\|`);
const docPath = pythonRegex(
  String.raw`(^|/)(?:(?:AGENTS\.md|CLAUDE\.md|SKILL\.md|catalog\.yaml)$|(?:\.agents/skills|references)(?:/|$))|^skills(?:/[^/]+)?(?:/\*\*)?/?$`,
);

const authored: readonly string[] = ["GOAL", "CONTEXT / KNOWN FACTS", "VERIFICATION"];
const reviewFields = [
  "REVIEWED HEAD",
  "PRIOR FINDINGS",
  "REVIEWED RANGES",
  "REVIEW VERIFICATION",
  "REVIEW FINDINGS",
  "DELTA BLOCKING CLASSES",
  "VERDICT",
];
const authorFields = [...authored, "WORKSPACE"];
const mechanical: readonly string[] = [
  "OWNER_LANGUAGE",
  "ACKS",
  "SELECTION",
  "SERVICE_TIER",
  "CONSTRAINTS",
  "WAITING",
  "REPORT",
  "IF BLOCKED",
];
const generatedFields = [
  ...mechanical,
  ...reviewFields,
  "ROLE",
  "PUBLISH_MODE",
  "LANDING",
  "WORKER_SELF_REVIEW",
  "SELF_REVIEW_CAP",
  "PHASE",
  "REPOSITORY GUIDE",
  "PATHS",
  "PATH ANTIBODIES",
  "EVIDENCE",
  "CHECKPOINTS",
  "DOC REVIEW",
  "REVIEWER ONLY",
  "COORDINATOR",
];

type Role = "implementer" | "reviewer" | "orchestrator";
type Section = { name: string; text: string };
type ReviewRound = {
  base?: string;
  head?: string;
  result?: string | null;
  finding_classes?: Record<string, number>;
};
type Review = {
  head: string;
  checks: string[];
  rerun: boolean;
  rounds: ReviewRound[];
  command: string;
  blocking: string[];
};
type BriefRequest = {
  mode: "compile";
  text: string;
  role: Role;
  header: string[];
  selection: string;
  waitTable: string;
  harness: string;
  acks: boolean;
  parent?: string | null;
  textPayload?: boolean;
  ref: string;
  paths: string[];
  docs?: boolean;
  phase?: "prepare" | "implement";
  selfReview?: "none" | "cheap" | "full";
  reviewRequired: boolean;
  policy: Partial<
    Record<
      "Implement" | "Review" | "PR" | "Land" | "Evidence" | "Checkpoints" | "Verification",
      string
    >
  >;
  publishMode?: "draft+hold" | "ready+hold" | "queue-on-publish";
  review?: Review | null;
  adjudicated?: string[];
  antibodies?: readonly PathAntibody[];
  nowMs?: number;
};

// Kept outside the JSON request so the brief stream cannot choose a ledger.
type LaunchSource = { paths: readonly string[]; ledger?: BriefLedger };

type CheckRequest = { mode: "check"; text: string; role?: Role };

function sections(text: string, known: readonly string[], requireHeader = false): Section[] {
  const found: Section[] = [];
  let fence = "";
  for (const raw of text.split("\n")) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    const [, marker = "", tail = ""] = fencePattern.exec(line) ?? [];
    if (marker && (!fence || (marker.startsWith(fence) && !tail.trim()))) {
      fence = fence ? "" : marker;
    }
    const [, name = "", body = ""] = (fence ? null : fieldPattern.exec(line)) ?? [];
    const previous = found.at(-1);
    if (known.includes(name)) found.push({ name, text: body });
    else if (previous) previous.text += "\n" + line;
    else if (requireHeader && line.trim()) {
      throw new Error(
        "move text before the first field into CONTEXT / KNOWN FACTS: and rerun launch",
      );
    }
  }
  return found;
}

function missing(fields: Section[], required: readonly string[]): string[] {
  return required.filter(
    (name) => !fields.some((field) => field.name === name && field.text.trim().length > 0),
  );
}

function lintReport(report: string | undefined, exempt: boolean): string[] {
  if (exempt || report === undefined || report.trim() === "") return [];
  const hasFields = receiptFields.every((field) =>
    pythonRegex(String.raw`(?:^|[,\n{]|JSON object:)\s*"?${field}"?\s*(?:[:(,}\n]|\Z)`).test(
      report,
    ),
  );
  return report.includes("orch-receipt") && hasFields ? [] : ["REPORT (orch-receipt schema)"];
}

function checkBrief(text: string, role?: Role): string[] {
  const fields = sections(text, [...authorFields, ...generatedFields]);
  const name =
    role ??
    fields
      .find((field) => field.name === "ROLE")
      ?.text.trim()
      .toLowerCase();
  const legacyReview = fields.filter(
    (field) => field.name === "REVIEWER ONLY" && field.text.trim().length > 0,
  );
  const legacyReport =
    fields.some((field) => field.name === "REPORT") &&
    text.split("\n").some((line) => line.startsWith("REPORT (short, required):"));
  const reviewer =
    name === "reviewer" ||
    (name === undefined &&
      (legacyReview.length > 0 || fields.some((field) => reviewFields.includes(field.name))));
  const selfMode = fields.find((field) => field.name === "WORKER_SELF_REVIEW")?.text.trim();
  const absent = missing(fields, [
    ...authored,
    ...mechanical,
    ...(!reviewer ? ["PUBLISH_MODE", ...(legacyReport ? [] : ["LANDING"])] : []),
    ...(reviewer && legacyReview.length < 4 ? reviewFields : []),
    ...(name === "implementer" ? ["WORKER_SELF_REVIEW"] : []),
    ...(selfMode?.startsWith("cheap") === true || selfMode?.startsWith("full") === true
      ? ["SELF_REVIEW_CAP"]
      : []),
  ]);
  return [
    ...absent,
    ...lintReport(fields.find((field) => field.name === "REPORT")?.text, legacyReport || reviewer),
  ];
}

function authoredSections(req: BriefRequest, verification: string | undefined): Section[] {
  const fields = sections(req.text, [...authorFields, ...generatedFields], true);
  const invalid = fields.filter((field) => !authorFields.includes(field.name));
  const duplicates = authorFields.filter(
    (name) => fields.filter((field) => field.name === name).length > 1,
  );
  const problems = [
    ...missing(
      fields,
      verification === undefined ? authored : authored.filter((name) => name !== "VERIFICATION"),
    ).map((name) => `add a non-empty ${name}: block`),
    ...invalid.map(
      ({ name }) =>
        `indent or quote a literal ${name}: line inside CONTEXT / KNOWN FACTS:, or remove the generated field`,
    ),
    ...duplicates.map((name) => `keep one ${name}: block`),
  ];
  if (problems.length) throw new Error(problems.join("; "));
  if (verification === undefined || !missing(fields, ["VERIFICATION"]).length) return fields;
  return [
    ...fields.filter((field) => field.name !== "VERIFICATION"),
    { name: "VERIFICATION", text: verification },
  ];
}

function waiting(matrix: string, harness: string): string {
  const rows = matrix.split("\n").filter((line) => line.startsWith("| "));
  const cells = (line: string): string[] => line.split(tablePipe).map((cell) => cell.trim());
  const waitIndex =
    rows
      .map(cells)
      .find((row) => row[1] === "Harness")
      ?.indexOf("Wait (over 1 min)") ?? -1;
  const key = harness.toLowerCase();
  const row = rows.map(cells).find((entry) => {
    const name = entry[1]?.toLowerCase() ?? "";
    return name === key || name.startsWith(key + " ");
  });
  return row?.[waitIndex] ?? "One blocking command with a long timeout";
}

function reviewSections(review: Review): string[] {
  const ranges = new Set(
    review.rounds.flatMap(({ base, head }) =>
      base !== undefined && head !== undefined ? [`${base}..${head}`] : [],
    ),
  );
  const priorFindings = review.rounds.flatMap(({ finding_classes, head, result }) => {
    const counts = Object.entries(finding_classes ?? {})
      .map(([kind, count]) => `${kind}=${count}`)
      .join(", ");
    if (!counts && (result === null || result === undefined || result === "clean")) return [];
    return [`${head ?? "unrecorded head"}: ${counts || result}`];
  });
  return [
    `REVIEWED HEAD: ${review.head}`,
    `PRIOR FINDINGS: ${priorFindings.join("; ") || "none recorded"}`,
    `REVIEWED RANGES: ${[...ranges].join(", ") || "none recorded"}`,
    `REVIEW VERIFICATION: ${review.command}\nPassed CI checks at this head: ${review.checks.join(", ") || "none verified"}. Rerun CI suites: ${review.rerun}. When reruns are false, do NOT rerun a full suite only when a verified passed check above at this exact head unambiguously covers it; run focused tests, finding reproductions, and any suite in VERIFICATION not unambiguously listed as passed above. Otherwise run the suites in VERIFICATION. Use property or fuzz checks only for grant/reject logic and size them to the change.`,
    "REVIEW FINDINGS: Report every finding on the first pass. On a delta, preserve the class of unresolved blocking findings and classify additional findings as follow-up or accepted-risk with a reason. A fallback to a slower or older path is follow-up only when that path keeps every observable effect (exit code, output, required writes and no others, external calls) and every security and integrity guarantee, and the change's stated coverage does not require that input. A defect already in the first commit is never a regression verdict (use findings, or design-gap). Give reach contrived only to follow-up or accepted-risk.",
    `DELTA BLOCKING CLASSES: ${review.blocking.join(", ") || "none"}. Check user-visible copy for the surface, trigger, and limits of the behavior. Flag wording that could imply blocking, navigation, or a forced action the behavior does not perform.`,
    `VERDICT: ${ranges.size === 0 ? "clean|findings|design-gap" : "clean|findings|regression|design-gap"} (use findings + regression-vs-base on round 1 or vs base; regression only after a prior fix). Include FINDINGS: CLASS=COUNT for findings using the classes from orch.py review-round --help. When VERDICT is not clean, also include ITEMS: <id>:<class>:<real|ci|contrived> (e.g., ITEMS: F1:security:real F2:accepted-risk:contrived) without changing VERDICT: or FINDINGS: CLASS=COUNT. A clean verdict permits only follow-up and accepted-risk counts. Read CI state once for the reviewed head before a clean verdict and list skipped lanes.`,
  ];
}

function publication(req: BriefRequest): string[] {
  if (req.role === "reviewer") return [];
  const hold = "ready+hold";
  const configured = req.publishMode ?? (req.reviewRequired ? hold : "queue-on-publish");
  const mode = req.reviewRequired && configured === "queue-on-publish" ? hold : configured;
  return [
    `PUBLISH_MODE: ${mode}. ${mode === "queue-on-publish" ? "Use the repository landing process when authorized." : "Publish in the specified state and leave landing to the coordinator."}`,
    ...(req.policy.PR !== undefined ? [`PR: ${req.policy.PR}`] : []),
    `LANDING: ${req.policy.Land ?? "Read the repository landing policy and follow the land-check action."} Publication mode and existing authorization still apply.`,
  ];
}

function constraints(req: BriefRequest, paths: readonly string[]): string[] {
  const guide = req.role === "reviewer" ? req.policy.Review : req.policy.Implement;
  const docs = req.docs ?? (paths.length === 0 || paths.some((path) => docPath.test(path)));
  const docTrigger =
    req.docs !== true && paths.length === 0
      ? "If editing or reviewing agent-facing docs, apply"
      : "Apply";
  return [
    "CONSTRAINTS: Read target repo AGENTS.md / CLAUDE.md. Follow the brief scope and size budget. File unrelated findings separately and link them from the PR. Use the repo's rules and obtain approval for new tooling dependencies unless the task allows them.",
    ...(guide !== undefined ? [`REPOSITORY GUIDE: ${guide}`] : []),
    ...(req.policy.Evidence !== undefined ? [`EVIDENCE: ${req.policy.Evidence}`] : []),
    ...(req.policy.Checkpoints !== undefined ? [`CHECKPOINTS: ${req.policy.Checkpoints}`] : []),
    ...(docs
      ? [
          `DOC REVIEW: ${docTrigger} the repository writing guide (or writing-for-agents) in a review → fix → re-review loop of at most three passes. Report each pass.`,
        ]
      : []),
  ];
}

function selfReview(req: BriefRequest): { worker: string[]; cap: string[] } {
  if (req.role !== "implementer") return { worker: [], cap: [] };
  const top = `WORKER_SELF_REVIEW: ${req.selfReview ?? "cheap"}`;
  const hold =
    "The coordinator owns independent review. If a repository requires reviewer delegation before publishing and you cannot delegate, publish with a hold and record the skipped step.";
  if (req.selfReview === "none")
    return { worker: [`${top}. Follow VERIFICATION. ${hold}`], cap: [] };
  const depth =
    req.selfReview === "full"
      ? "Run full self-review in-session if reviewer delegation is unavailable."
      : "Run tests and read the diff yourself.";
  return {
    worker: [`${top}. ${depth} ${hold}`],
    cap: [
      `SELF_REVIEW_CAP: Record each pass with orch.py review-round --self --ref ${req.ref} --run-id <pass-id> and follow its action.`,
    ],
  };
}

const zoneAHeaderPrefixes: readonly string[] = [
  "OWNER_LANGUAGE:",
  "SERVICE_TIER:",
  "supervision:",
  "verify:",
  "escalate on (",
  "escalation cap:",
  "ORCHESTRATOR —",
];

function partitionHeader(header: readonly string[], role: Role) {
  const zoneA: string[] = [];
  const zoneB: string[] = [];
  const zoneC: string[] = [];
  for (const raw of header) {
    if (
      raw.startsWith("model: ") ||
      (role !== "orchestrator" && raw.startsWith(role.toUpperCase() + " —"))
    ) {
      continue;
    }
    const line = raw.startsWith("OWNER_LANGUAGE:")
      ? raw +
        ". Use this language for all owner-facing updates, questions, and reports, including after compaction and handoff."
      : raw;
    if (zoneAHeaderPrefixes.some((prefix) => raw.startsWith(prefix))) zoneA.push(line);
    else if (raw.startsWith("workspace:")) zoneB.push(line);
    else zoneC.push(line);
  }
  return { zoneA, zoneB, zoneC };
}

const reachabilityRule =
  "REACHABILITY BAR: Block only on defects reachable in real operation, untrusted external boundaries, or CI checks (real|ci). Classify synthetic fault-injection, physically impossible inputs, or minor style edges as follow-up or accepted-risk (contrived).";

function adjudicatedBlock(items?: readonly string[]): string[] {
  const clean = items?.map((item) => item.trim()).filter(Boolean) ?? [];
  return clean.length
    ? [`ADJUDICATED (DO NOT RE-LITIGATE):\n${clean.map((item) => `- ${item}`).join("\n")}`]
    : [];
}

function pathAntibodies(
  req: BriefRequest,
  matchPaths: readonly string[],
  source?: LaunchSource,
): string {
  if (matchPaths.length === 0) return "";
  if (source === undefined) {
    const records = req.antibodies ?? [];
    if (records.length === 0) return "";
    if (req.nowMs !== undefined && !Number.isFinite(req.nowMs)) {
      throw new Error("pass a finite launch reference time");
    }
    return selectPathAntibodies(records, matchPaths, req.nowMs ?? Date.now());
  }
  const ledger = source.ledger;
  if (ledger === undefined) return "";
  if (!Number.isFinite(ledger.nowMs)) throw new Error("pass a finite launch reference time");
  return selectPathAntibodies(recentPathAntibodies(ledger), matchPaths, ledger.nowMs);
}

function compileBrief(
  req: BriefRequest,
  source?: LaunchSource,
): { brief: string; brief_sha: string } {
  const paths = source === undefined ? req.paths : launchBriefPaths(source.paths);
  const matchPaths = briefMatchPaths(paths);
  const verification = req.policy.Verification?.trim() ?? "";
  const inputs = authoredSections(req, verification || undefined);
  const workspace = inputs.filter(({ name }) => name === "WORKSPACE");
  const dynamicInputs = inputs.filter(({ name }) => name !== "WORKSPACE");
  const headers = partitionHeader(req.header, req.role);
  const review = selfReview(req);
  const antibodies = pathAntibodies(req, matchPaths, source);
  const phase =
    req.phase === "prepare"
      ? ["PHASE: Preparation only. Read, plan, and write failing tests. Confirm red and hand back."]
      : req.phase === "implement"
        ? ["PHASE: Implementation and verification using the Phase 1 evidence."]
        : [];
  const brief =
    [
      ...(req.textPayload === true ? ["<!-- orch.py launch payload -->"] : []),
      // Zone A: static per (repo, role, harness, policy_hash)
      ...headers.zoneA,
      `ACKS: ${req.acks ? "Report acknowledgments when appropriate." : "Omit routine acknowledgments."} Handle "no reply needed" silently.`,
      ...publication(req),
      ...review.worker,
      ...constraints(req, paths),
      `WAITING: Follow the child harness guidance for waits over a minute.
${waiting(req.waitTable, req.harness)}
Read the output when the wait completes. Every poll is a full model turn that carries the whole conversation and spends quota. If a recheck is necessary, sleep at least 30 s between checks.`,
      req.role === "reviewer"
        ? "REPORT: Start with VERDICT. Report the reviewed head, findings, verification evidence, and review passes when applicable."
        : `REPORT: Put STATUS: DONE | BLOCKED | INCOMPLETE | ESCALATE on the first line. Report changes, exact verification evidence, doc-review passes when applicable, and commit/PR. Include ## Obstacles / not verified. ${receiptInstructions} Link the originating conversation when launched as a new conversation. On non-notifying surfaces, use the harness continuation tool to update the coordinator at PR open, landing or ejection, block, and completion when its conversation ID is available.`,
      ...(req.role === "reviewer" ? [reachabilityRule] : []),
      "IF BLOCKED: Stop before irreversible work with STATUS: BLOCKED. For a quota-blocked peer, tell the coordinator BLOCKED-ON-PEER <thread> <reset time or unknown> with the error and remaining work. If scope or risk exceeds the brief, stop with STATUS: ESCALATE and report ASSESSMENT (rubric rescore), Goal, Findings, and Attempts.",
      // Zone B: semi-static per item/batch
      ...workspace.map(({ name, text }) => `${name}: ${text.trim()}`),
      ...headers.zoneB,
      ...(paths.length ? [`PATHS: ${JSON.stringify(paths)}`] : []),
      ...(antibodies ? [`PATH ANTIBODIES: ${antibodies}`] : []),
      ...review.cap,
      ...(req.parent !== undefined && req.parent !== null ? [`COORDINATOR: ${req.parent}`] : []),
      // Zone C: dynamic per turn
      ...headers.zoneC,
      ...dynamicInputs.map(({ name, text }) => `${name}: ${text.trim()}`),
      `SELECTION: ${req.selection}`,
      ...phase,
      ...(req.review ? [...reviewSections(req.review), ...adjudicatedBlock(req.adjudicated)] : []),
    ].join("\n\n") + "\n";
  return { brief, brief_sha: createHash("sha256").update(brief).digest("hex") };
}

type BriefReply = { brief: string; brief_sha: string } | { missing: string[] } | { error: string };

export function briefStream(input = readFileSync(0, "utf8"), source?: LaunchSource): BriefReply {
  try {
    const req = JSON.parse(input) as BriefRequest | CheckRequest;
    return req.mode === "check"
      ? { missing: checkBrief(req.text, req.role) }
      : compileBrief(req, source);
  } catch (err) {
    if (source !== undefined && err instanceof Deferral) throw err;
    return { error: err instanceof Error ? err.message : "invalid brief input" };
  }
}
