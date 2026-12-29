// Run against both supported endpoints. A single oracle flags a clean deferral when the
// base happens to agree with that interpreter. Compare that phase with the other oracle.
import type { TwinCase } from "../case-runner.ts";

const now = "2026-06-01T12:00:00Z";
const dates = {
  compact: "20260601T120001Z",
  hour: "2026-06-01T12:00:01+00",
  basic: "2026-06-01T12:00:01+0000",
  comma: "2026-06-01T12:00:01,123Z",
  short: "2026-06-01T12:00:01.1Z",
  long: "2026-06-01T12:00:01.1234567Z",
  noSeconds: "2026-06-01T12:00.123Z",
  week: "2026-W23-1T12:00:01Z",
  midnight: "2026-06-01T24:00:00Z",
};
const shared = {
  before: "2026-06-01T11:59:59.999999Z",
  equal: "2026-06-01T12:00:00Z",
  after: "2026-06-01T12:00:00.000001Z",
  millis: "2026-06-01T14:00:00.001+02:00",
  seconds: "2026-06-01X12:00:02+00:00:01",
  space: "2026-06-01 12:00:01 +00:00",
  lower: "2026-06-01t12:00:01Z",
  unicode: "2026-06-01é12:00:01Z",
  unpadded: "2026-6-1T12:00:01Z",
  offsetRange: "2026-06-01T12:00:01+24:00",
  fractionalOffset: "2026-06-01T17:30:16+05:30:15.123456",
  subsecondOffset: "2026-06-01T12:00:01+00:00:00.000001",
  invalid: "2026-02-30T12:00:00Z",
};

function row(command: string, name: string, date: string, fast = false, field = "until"): TwinCase {
  const target = fast ? "codex" : field === "until" ? "claude-fable-5-2" : "codex:*";
  const reset = field === "resets_at" ? `resets_at: "${date}"` : "used_percent: 80";
  const bound = `bound: [{scope: "('codex', None, '')", ${reset}}]`;
  const limit =
    field === "until"
      ? `until: "${date}"`
      : `until: next-reset, ${bound}` + (field === "backstop" ? `, backstop: "${date}"` : "");
  const key = fast ? "approved_fast" : "approved_emergency";
  const args =
    command === "check"
      ? []
      : [
          "--available",
          "claude:claude-fable-5-2,codex:gpt-6-2-sol",
          "--complexity",
          "standard",
          "--risk",
          "low",
        ];
  return {
    name: [command, key, field, name].join("-"),
    argv: [command, ...args, "--now", now],
    expected: Object.hasOwn(dates, name)
      ? { exit: 1, reason: "approval deadline needs Python" }
      : "answer",
    // A fresh home has no ledger. An empty file would cache copy-specific inode metadata.
    files: {
      "home/.config/agent-orchestration/assets.yaml": `version: 1
providers:
  - id: claude
    status: ok
  - id: codex
    status: ok${fast && command === "select" ? "\n    service_tier: fast-when-approved" : ""}
preferences:
  ${key}:
    - {target: "${target}", ${limit}}
`,
    },
  };
}

export const cases = ["select", "check"].flatMap((command) =>
  Object.entries({ ...dates, ...shared }).map(([name, date]) => row(command, name, date)),
);

for (const fast of [false, true]) {
  for (const field of ["backstop", "resets_at"]) {
    for (const name of ["short", "equal", "after"] as const)
      cases.push(row("check", name, { ...shared, ...dates }[name], fast, field));
  }
}
for (const command of ["select", "check"])
  for (const name of ["short", "equal", "after"] as const)
    cases.push(row(command, name, { ...shared, ...dates }[name], true));
