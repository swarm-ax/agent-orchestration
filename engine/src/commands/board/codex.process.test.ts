import { runCases, tick } from "./harness.process.test.ts";

const meta = '{"type":"session_meta","payload":{"id":"018f1234-1234-7123-8123-123456789abc"}}\n';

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
      "events.jsonl":
        meta +
        '{"timestamp":"2026-12-01T10:00:00Z","type":"event_msg","payload":{"type":"task_started","turn_id":"a"}}\n' +
        '{"type":"event_msg","payload":{"type":"task_complete","turn_id":"a"}}\n',
    },
    clock: true,
    mutates: true,
  }),
  tick("Codex error event defers", ["--plans-dir", "p", "--from", "codex", "events.jsonl"], {
    dirs: ["p"],
    files: { "events.jsonl": meta + '{"type":"event_msg","payload":{"type":"error"}}\n' },
    defers: true,
    reason: "Codex errors need Python",
  }),
  tick(
    "Codex nonempty sessions directory defers",
    ["--plans-dir", "p", "--from", "codex", "sessions"],
    {
      dirs: ["p"],
      files: { "sessions/rollout-a.jsonl": meta },
      defers: true,
      reason: "Codex sessions traversal needs Python",
    },
  ),
  tick("Codex plan selection defers", ["--plans-dir", "p", "--from", "codex", "sessions"], {
    dirs: ["sessions"],
    files: { "p/plan.md": "# Plan\n" },
    defers: true,
    reason: "Codex active plan selection needs Python",
  }),
]);
