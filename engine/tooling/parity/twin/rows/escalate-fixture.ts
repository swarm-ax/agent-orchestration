// The host, histories and call the `escalate` tables share (#3623). A new row has a random key, so
// every call is a dry run; the `escalate-*.process.test.ts` suites compare the rows.
import type { TwinCase } from "../case-runner.ts";

export const CONFIG = "home/.config/agent-orchestration";
export const ASSETS = `version: 1
updated: 2026-12-01T00:00:00+00:00
preferences: {}
providers:
  - id: codex
    policy: normal
  - id: claude
    policy: normal
`;
export type Fields = Readonly<Record<string, unknown>>;
export const row = (fields: Fields): string =>
  JSON.stringify({ ts: "2026-12-01T10:14:00+00:00", repo: "fixture", ...fields }) + "\n";
export const rounds = (fields: Fields): string =>
  ["1", "2", "3"]
    .map((run) =>
      row({
        event: "review-round",
        run_id: `review-${run}`,
        result: "findings",
        implementer: "gpt-6-2-sol",
        reviewer: "claude-opus-5-5",
        finding_classes: { "regression-vs-base": 2 },
        ...fields,
      }),
    )
    .join("");
export const spent = (fields: Fields): string =>
  ["2026-12-02T10:14:00+00:00", "2026-12-03T10:14:00+00:00"]
    .map((ts) =>
      row({
        event: "escalate",
        role: "implementer",
        from: "codex:gpt-6-2-sol@low",
        to: "codex:gpt-6-2-sol@medium",
        cause: "rework",
        ...fields,
        ts,
      }),
    )
    .join("");
export const local = (id: string, namespace = "fixture"): Fields => ({
  ref: id,
  ref_identity: { version: 1, kind: "local", namespace, local_id: id },
});
export const PULL = "github.com/example/fixture#41";
export const pull: Fields = {
  ref: "github.com-example-fixture#41",
  ref_identity: {
    version: 1,
    authority: "github.com",
    repo_path: "example/fixture",
    kind: "pr",
    item_id: "41",
    proof: { fetch: "github.com/example/fixture" },
  },
};
export type Spec = {
  name: string;
  repo?: readonly string[];
  ref?: string;
  ledger?: string;
  orchestrator?: true;
  /** A reviewer call, with the model of the work it reviews. */
  reviewer?: true;
  cause?: string;
  links?: TwinCase["links"];
  cwd?: string;
  home?: string | null;
  /** The call names no ledger, so it reads the one beside its assets. */
  noLedger?: true;
  /** A file given as `undefined` is left out. */
  files?: Readonly<Record<string, string | undefined>>;
  git?: false;
  expected?: TwinCase["expected"];
  extra?: readonly string[];
};
const SIZE = ["--complexity", "standard", "--risk", "low"];
export function build(spec: Spec): TwinCase {
  const role =
    spec.orchestrator === true
      ? ["--role", "orchestrator", "--coordination", "1"]
      : spec.reviewer === true
        ? ["--role", "reviewer", "--implementer", "claude:claude-opus-5-5", ...SIZE]
        : ["--role", "implementer", ...SIZE];
  const call = ["--ref", spec.ref ?? "item-70", "--current", "codex:gpt-6-2-sol@medium"];
  const offers = ["--available", "claude:claude-opus-5-5,codex:gpt-6-2-sol"];
  const cause = ["--cause", spec.cause ?? "rework"];
  const run = ["--run-id", "escalation-case", "--now", "2026-12-10T12:00:00+00:00", "--dry-run"];
  const ledger = spec.noLedger === true ? [] : ["--ledger", "{config}/ledger.jsonl"];
  const extra = [...(spec.extra ?? []), ...(spec.repo ?? [])];
  const files: Record<string, string | undefined> = {
    [`${CONFIG}/assets.yaml`]: ASSETS,
    [`${CONFIG}/ledger.jsonl`]: spec.ledger ?? "",
    ...spec.files,
  };
  return {
    name: spec.name,
    argv: ["escalate", ...role, ...call, ...cause, ...offers, ...run, ...ledger, ...extra],
    expected: spec.expected ?? "answer",
    git: spec.git !== false,
    ...(spec.links === undefined ? {} : { links: spec.links }),
    ...(spec.cwd === undefined ? {} : { cwd: spec.cwd }),
    ...(spec.home === undefined ? {} : { home: spec.home }),
    ledgerLocks: true,
    // Python also refreshes its selection cache here (#618).
    ledgerCache: false,
    files: Object.fromEntries(
      Object.entries(files).flatMap(([path, contents]) =>
        contents === undefined ? [] : [[path, contents]],
      ),
    ),
  };
}
