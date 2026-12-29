import { runCases, tick } from "./harness.process.test.ts";

const threadId = "018f1234-1234-7123-8123-123456789abc";
const meta = `{"type":"session_meta","payload":{"id":"${threadId}"}}\n`;
const completed =
  meta +
  '{"timestamp":"2026-12-01T10:00:00Z","type":"event_msg","payload":{"type":"task_started","turn_id":"a"}}\n' +
  '{"type":"event_msg","payload":{"type":"task_complete","turn_id":"a"}}\n';
const activePlan = [
  "# Plan",
  "",
  "## Current state",
  "",
  "- Owner thread: t-1",
  "",
  "| ID | Item | State | PR / issue | Needs owner | Threads | After | Updated |",
  "| --- | --- | --- | --- | --- | --- | --- | --- |",
  `| item-1 | Active | running | #1 | no | ${threadId} | | |`,
  "",
].join("\n");
const rollout = `rollout-2026-12-01T10-00-00-${threadId}_run.jsonl`;

await runCases([
  tick("Codex missing plans first", ["--from", "codex", "missing"]),
  tick("Codex missing input", ["--plans-dir", "p", "--from", "codex", "missing"], { dirs: ["p"] }),
  tick("Codex malformed rollout", ["--plans-dir", "p", "--from", "codex", "bad.jsonl"], {
    files: { "bad.jsonl": "not JSON\n" },
    dirs: ["p"],
  }),
  tick("Codex empty sessions directory", ["--plans-dir", "p", "--from", "codex", "sessions"], {
    dirs: ["sessions", "p"],
    clock: true,
    mutates: true,
  }),
  tick("Codex rollout with metadata", ["--plans-dir", "p", "--from", "codex", "rollout.jsonl"], {
    files: { "rollout.jsonl": meta },
    dirs: ["p"],
    clock: true,
    mutates: true,
  }),
  tick("Codex events", ["--plans-dir", "p", "--from", "codex", "events.jsonl"], {
    dirs: ["p"],
    files: {
      "events.jsonl": completed,
    },
    clock: true,
    mutates: true,
  }),
  tick("Codex error event", ["--plans-dir", "p", "--from", "codex", "events.jsonl"], {
    dirs: ["p"],
    files: { "events.jsonl": meta + '{"type":"event_msg","payload":{"type":"error"}}\n' },
    clock: true,
    mutates: true,
  }),
  tick(
    "Codex running quota error with explicit reset_at",
    ["--plans-dir", "p", "--from", "codex", "events.jsonl"],
    {
      files: {
        "p/plan.md": activePlan,
        "events.jsonl":
          meta +
          '{"timestamp":"2026-12-01T10:00:00Z","type":"event_msg","payload":{"type":"task_started","turn_id":"a"}}\n' +
          '{"timestamp":"2026-12-01T10:01:00Z","type":"event_msg","payload":{"type":"error","turn_id":"a","codex_error_info":"usage_limit_exceeded","reset_at":"2026-12-02T10:00:00Z"}}\n',
      },
      clock: true,
      mutates: true,
    },
  ),
  tick(
    "Codex running quota error with relative reset",
    ["--plans-dir", "p", "--from", "codex", "events.jsonl"],
    {
      files: {
        "p/plan.md": activePlan,
        "events.jsonl":
          meta +
          '{"timestamp":"2026-12-01T10:00:00Z","type":"event_msg","payload":{"type":"task_started","turn_id":"a"}}\n' +
          '{"timestamp":"2026-12-01T10:01:00Z","type":"event_msg","payload":{"type":"error","turn_id":"a","message":"Usage limit reached. Resets in 15m"}}\n',
      },
      clock: true,
      mutates: true,
    },
  ),
  tick(
    "Codex running non-quota error reports failed",
    ["--plans-dir", "p", "--from", "codex", "events.jsonl"],
    {
      files: {
        "p/plan.md": activePlan,
        "events.jsonl":
          meta +
          '{"timestamp":"2026-12-01T10:00:00Z","type":"event_msg","payload":{"type":"task_started","turn_id":"a"}}\n' +
          '{"timestamp":"2026-12-01T10:01:00Z","type":"event_msg","payload":{"type":"error","turn_id":"a","message":"unexpected crash"}}\n',
      },
      clock: true,
      mutates: true,
    },
  ),
  tick(
    "Codex completion error replaces earlier failure",
    ["--plans-dir", "p", "--from", "codex", "events.jsonl"],
    {
      files: {
        "p/plan.md": activePlan,
        "events.jsonl":
          meta +
          '{"timestamp":"2026-12-01T10:00:00Z","type":"event_msg","payload":{"type":"task_started","turn_id":"a"}}\n' +
          '{"timestamp":"2026-12-01T10:01:00Z","type":"event_msg","payload":{"type":"error","turn_id":"a","message":"Oops"}}\n' +
          '{"timestamp":"2026-12-01T10:02:00Z","type":"event_msg","payload":{"type":"task_complete","turn_id":"a","error":{"codex_error_info":"usage_limit_exceeded","reset_at":"2026-12-02T10:00:00Z"}}}\n',
      },
      clock: true,
      mutates: true,
    },
  ),
  tick(
    "Codex non-string abort reason reports interrupted",
    ["--plans-dir", "p", "--from", "codex", "events.jsonl"],
    {
      files: {
        "p/plan.md": activePlan,
        "events.jsonl":
          meta +
          '{"timestamp":"2026-12-01T10:00:00Z","type":"event_msg","payload":{"type":"task_started","turn_id":"a"}}\n' +
          '{"timestamp":"2026-12-01T10:01:00Z","type":"event_msg","payload":{"type":"turn_aborted","turn_id":"a","reason":123}}\n',
      },
      clock: true,
      mutates: true,
    },
  ),
  tick("Codex UTF-8 non-ASCII rollout", ["--plans-dir", "p", "--from", "codex", "events.jsonl"], {
    files: {
      "p/plan.md": activePlan,
      "events.jsonl":
        meta +
        '{"timestamp":"2026-12-01T10:00:00Z","type":"event_msg","payload":{"type":"task_started","turn_id":"a"}}\n' +
        '{"timestamp":"2026-12-01T10:01:00Z","type":"event_msg","payload":{"type":"error","turn_id":"a","message":"áéíóúñ—«» Quota reached. Try again in 5m."}}\n',
    },
    clock: true,
    mutates: true,
  }),
  tick(
    "Codex sessions with invalid rollout skips it and emits note",
    ["--plans-dir", "p", "--from", "codex", "sessions"],
    {
      files: {
        "p/plan.md": activePlan,
        [`sessions/${rollout}`]: completed,
        [`sessions/rollout-2026-12-01T10-00-00-${threadId}_bad.jsonl`]: "not JSON\n",
      },
      clock: true,
      mutates: true,
    },
  ),
  tick(
    "Codex skipped rollout clears open coverage for absent planned thread",
    ["--plans-dir", "p", "--from", "codex", "sessions"],
    {
      files: {
        "p/plan.md": [
          "# Plan",
          "",
          "## Current state",
          "",
          "- Owner thread: t-1",
          "",
          "### Items",
          "| ID | Item | State | Needs owner | Threads | Thread harnesses |",
          "| --- | --- | --- | --- | --- | --- |",
          `| item-1 | Active | running | no | ${threadId} | {} |`,
          '| item-2 | Absent | running | no | 018f2222-2222-7222-8222-222222222222 | {"018f2222-2222-7222-8222-222222222222": "codex"} |',
          "",
        ].join("\n"),
        [`sessions/${rollout}`]: completed,
        [`sessions/rollout-2026-12-01T10-00-00-${threadId}_bad.jsonl`]: "not JSON\n",
      },
      clock: true,
      mutates: true,
    },
  ),
  tick(
    "Codex skipped rollout note precedes duplicate-ID validation note",
    ["--plans-dir", "p", "--from", "codex", "sessions"],
    {
      files: {
        "p/plan.md": activePlan,
        [`sessions/${rollout}`]: completed,
        [`sessions/rollout-2026-12-01T10-00-00-${threadId}_dup.jsonl`]: completed,
        [`sessions/rollout-2026-12-01T10-00-00-${threadId}_bad.jsonl`]: "not JSON\n",
      },
      clock: true,
      mutates: true,
    },
  ),
  tick(
    "Codex UTF-16LE rollout without BOM defers",
    ["--plans-dir", "p", "--from", "codex", "sessions"],
    {
      files: {
        "p/plan.md": activePlan,
        [`sessions/${rollout}`]: Buffer.from(
          `{"type":"session_meta","payload":{"id":"${threadId}"}}`,
          "utf16le",
        ).toString("latin1"),
      },
      defers: true,
      reason: "Codex rollout encoding needs Python",
    },
  ),
  tick(
    "Codex UTF-16LE line after UTF-8 lines defers",
    ["--plans-dir", "p", "--from", "codex", "sessions"],
    {
      files: {
        "p/plan.md": activePlan,
        [`sessions/${rollout}`]:
          meta +
          '{"timestamp":"2026-12-01T10:00:00Z","type":"event_msg","payload":{"type":"task_started","turn_id":"a"}}\n' +
          Buffer.from(
            '{"timestamp":"2026-12-01T10:05:00Z","type":"event_msg","payload":{"type":"task_complete","turn_id":"a"}}',
            "utf16le",
          ).toString("latin1"),
      },
      defers: true,
      reason: "Codex rollout encoding needs Python",
    },
  ),
  tick(
    "Codex nonempty sessions directory filters rollouts",
    ["--plans-dir", "p", "--from", "codex", "sessions"],
    {
      dirs: ["p"],
      files: { "sessions/rollout-a.jsonl": meta },
      clock: true,
      mutates: true,
    },
  ),
  tick(
    "Codex plan selection filters active workers",
    ["--plans-dir", "p", "--from", "codex", "sessions"],
    {
      dirs: ["sessions"],
      files: { "p/plan.md": "# Plan\n" },
      clock: true,
      mutates: true,
    },
  ),
  tick(
    "Codex nested sessions match active worker thread IDs",
    ["--plans-dir", "p", "--from", "codex", "sessions"],
    {
      files: {
        "p/plan.md": activePlan,
        [`sessions/2026/${rollout}`]: completed,
        "sessions/2026/rollout-2026-12-01T10-00-00-018f9999-9999-7999-8999-999999999999.jsonl":
          "not JSON\n",
        "sessions/rollout.jsonl": "not JSON\n",
      },
      clock: true,
      mutates: true,
    },
  ),
  tick(
    "Codex sessions and an explicit alias report a worker completion once",
    ["--plans-dir", "p", "--from", "codex", "sessions", `alias/${rollout}`, "--mine", "t-1"],
    {
      files: { "p/plan.md": activePlan, [`sessions/${rollout}`]: completed },
      links: { alias: "sessions" },
      clock: true,
      mutates: true,
    },
  ),
  tick(
    "Codex extracts the active worker ID after a supplementary code point",
    ["--plans-dir", "p", "--from", "codex", "sessions"],
    {
      files: {
        "p/plan.md": activePlan,
        [`sessions/rollout-😀026-12-01T10-00-00-${threadId}_run.jsonl`]: completed,
      },
      clock: true,
      mutates: true,
    },
  ),
  tick(
    "Codex slices the rollout filename before removing its suffix",
    ["--plans-dir", "p", "--from", "codex", "sessions"],
    {
      files: {
        "p/plan.md": activePlan.replace(threadId, "jsonl"),
        "sessions/rollout-1234567890123456789.jsonl": completed.replace(threadId, "jsonl"),
      },
    },
  ),
  tick(
    "Codex symlinked rollout in sessions defers",
    ["--plans-dir", "p", "--from", "codex", "sessions"],
    {
      dirs: ["p"],
      files: { "target.jsonl": meta },
      links: {
        "sessions/rollout-2026-12-01T10-00-00-018f1234-1234-7123-8123-123456789abc.jsonl":
          "../target.jsonl",
      },
      defers: true,
      reason: "Codex input link needs Python",
    },
  ),
]);
