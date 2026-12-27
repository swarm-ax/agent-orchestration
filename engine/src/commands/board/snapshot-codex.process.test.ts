import { runCases, snap } from "./harness.process.test.ts";

const stamp = "2026-12-01T10:00:00.123456Z";
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const meta = (n: number, timestamp: unknown = stamp) =>
  JSON.stringify({
    timestamp,
    type: "session_meta",
    payload: {
      id: id(n),
      cwd: "/workspace/project",
      originator: "codex_cli_rs",
      cli_version: "0.100.0",
    },
  }) + "\n";
const event = (type: string, extra = {}, timestamp: unknown = stamp) =>
  JSON.stringify({ timestamp, type: "event_msg", payload: { type, turn_id: "a", ...extra } }) +
  "\n";
const start = event("task_started", { model_context_window: 272000 });
const end = event("task_complete", { last_agent_message: "Done." });
const quota = { codex_error_info: { usage_limit_exceeded: {} } };
const file = ["--from", "codex", "rollout.jsonl"];
const single = (name: string, text: string) =>
  snap(`Codex ${name}`, file, { files: { "rollout.jsonl": text } });
const unsupported = (name: string, text: string, reason: string) =>
  snap(`Codex defers ${name}`, [...file, "--out", "out.json"], {
    files: { "rollout.jsonl": text, "out.json": "unchanged" },
    defers: true,
    reason,
  });

const messages = [
  "You've hit your usage limit. Try again in 1 hour, 20 min and 3 seconds.",
  "Rate limit exceeded. Resets in 20m 2m",
  "Quota reached. Try again at 2026-12-01 6:40-0500",
  "Usage limit reached. Resets in 0m. Try again at 2026-12-01T11:25:00Z",
  "exceeded your usage limit. Reset in 1hr, 2 MINS & 4secs",
  "quota reached. Try again at 4:30 PM",
  "quota reached. Try again at 2026-02-30 4:30Z",
  "quota reached but 2026-12-01T25:00Z is invalid",
  "Unrelated failure. Try again in 2 min",
  "usage limit reached. No reset given.",
];
const codes = [
  "usage_limit_exceeded",
  "rate_limit_exceeded",
  "api_key_spend_limit_exceeded",
  "project_spend_limit_exceeded",
  "organization_spend_limit_exceeded",
  "thread_rollback_failed",
  "active_turn_not_steerable",
  "other",
];
const generated = messages
  .map((message, i) =>
    single(`generated message ${i}`, meta(i) + start + event("error", { message }) + end),
  )
  .concat(
    codes.flatMap((code, i) =>
      [false, true].map((nested) =>
        single(
          `generated code ${code} ${nested ? "in completion" : "in event"}`,
          meta(i) +
            start +
            (nested
              ? event("turn_aborted", {
                  reason: "interrupted",
                  error: {
                    codex_error_info: { [code]: {} },
                    reset_at: "2026-12-02T12:00:00.040-05:00",
                  },
                })
              : event("error", {
                  codex_error_info: code,
                  reset_at: "2026-12-02T12:00:00.040-05:00",
                })) +
            end,
        ),
      ),
    ),
  );

const sessions = {
  "sessions/rollout-first.jsonl":
    meta(1) + start + event("error", { ...quota, message: "Resets in 12m" }) + end,
  "sessions/2026/12/01/rollout-z.jsonl":
    meta(2) + start + event("turn_aborted", { reason: "interrupted" }) + end,
  "sessions/2026/12/01/rollout-a.jsonl": meta(3) + start + end + '{"type":',
  "sessions/2026/01/01/rollout-b.jsonl": meta(4) + event("turn_started"),
  "sessions/2026/01/01/status.jsonl": meta(5),
};

await runCases([
  ...generated,
  snap(
    "Codex sessions are walked in sorted Python order and file arguments deduplicate",
    ["--from", "codex", "sessions", "sessions/rollout-first.jsonl", "--out", "out.json"],
    {
      files: { ...sessions, "out.json": "old" },
      mutates: true,
    },
  ),
  snap(
    "Codex skipped invalid rollouts and duplicate IDs invalidate open coverage",
    ["--from", "codex", "sessions", "extra.jsonl"],
    {
      files: {
        ...sessions,
        "sessions/rollout-bad.jsonl": meta(8) + "{\n",
        "sessions/rollout-uuid.jsonl": meta(7).replace(id(7), "NOT-A-UUID"),
        "extra.jsonl": meta(4),
      },
    },
  ),
  snap("Codex empty directory supplies open coverage", ["--from", "codex", "sessions"], {
    dirs: ["sessions"],
  }),
  single("missing input", ""),
  snap("Codex missing input takes precedence over invalid rollout records", [...file, "missing"], {
    files: { "rollout.jsonl": "{\n" },
  }),
  single("rejects a complete malformed line", meta(0) + "{\n"),
  single("ignores a partial last record", meta(0) + start + "{"),
  single("accepts a valid last record without a newline", meta(0) + start + end.trimEnd()),
  single(
    "requires a lowercase canonical UUID",
    meta(0).replace(id(0), "00000000-0000-4000-8000-00000000000A"),
  ),
  single(
    "uses first non-null metadata",
    '{"type":"session_meta","payload":{"id":null}}\n' + meta(2) + meta(3),
  ),
  single(
    "keeps the latest activity by instant and the first offset in a tie",
    meta(0, "2026-12-01T11:00:00.123456+01:00") +
      start +
      event("turn_complete", {}, "2026-12-01T10:00:00.123455Z"),
  ),
  single(
    "skips detached and idle errors and keeps the prior abort",
    meta(0) +
      event("error", quota) +
      start +
      event("error", { ...quota, turn_id: "b" }) +
      event("turn_aborted") +
      end,
  ),
  single(
    "treats replaced and review-ended aborts as completions",
    meta(0) +
      start +
      event("turn_aborted", { reason: "replaced" }) +
      start +
      event("turn_aborted", { reason: "review_ended" }),
  ),
  single(
    "preserves the former reset during a subsequent running turn",
    meta(0) + start + event("error", { ...quota, reset_at: "2026-12-02T10:00:00Z" }) + start,
  ),
  single(
    "completion error can replace an earlier failure",
    meta(0) +
      start +
      event("error", { message: "Oops" }) +
      event("task_complete", { error: { ...quota, reset_at: "2026-12-02T10:00:00Z" } }),
  ),
  single(
    "uses zoned reset in message when explicit reset is not valid",
    meta(0) +
      start +
      event("error", {
        ...quota,
        reset_at: "2026-02-30T00:00:00Z",
        message: "Try again at 2026-12-02 8:30+0530",
      }),
  ),
  single(
    "explicit reset beats relative and zoned message",
    meta(0) +
      start +
      event("error", {
        ...quota,
        reset_at: "2026-12-02T10:00:00Z",
        message: "Resets in 1h or 2026-12-01T12:00:00Z",
      }),
  ),
  single(
    "relative reset keeps the event offset and rolls over midnight",
    meta(0) +
      start +
      event(
        "error",
        { ...quota, message: "Reset in 1 DAY and 90m" },
        "2026-12-01T23:59:59.999999-05:00",
      ),
  ),
  single(
    "a missing event stamp blocks fallback but not explicit reset",
    meta(0) + start + event("error", { ...quota, message: "Resets in 1h" }, null),
  ),
  snap("Codex output write failure is reported", [...file, "--out", "missing/out.json"], {
    files: { "rollout.jsonl": meta(0) },
  }),
  single(
    "admits raw Unicode in quota errors",
    meta(0) +
      start +
      event("error", { message: "áéíóúñ—«» Quota reached. Try again in 5m. OK" }) +
      end,
  ),
  snap("Codex writes escaped Unicode quota input", [...file, "--out", "out.json"], {
    files: {
      "rollout.jsonl":
        meta(0) +
        start +
        `{"timestamp":"${stamp}","type":"event_msg","payload":{"type":"error","turn_id":"a","message":"\\u00e1\\u00e9\\u00ed\\u00f3\\u00fa\\u00f1\\u2014\\u00ab\\u00bb quota reached. Try again in 5m."}}\n`,
      "out.json": "keep\n",
    },
    vars: { LC_ALL: "C", PYTHONUTF8: "0" },
    mutates: true,
  }),
  single("admits casefold letters in ignored fields", meta(0) + event("other", { text: "İıſKK" })),
  single(
    "ignores casefold letters when a known quota has an explicit reset",
    meta(0) + start + event("error", { ...quota, message: "İıſKK", reset_at: stamp }),
  ),
  unsupported(
    "casefold-sensitive quota message",
    meta(0) + start + event("error", { message: "Usage lİmit reached" }),
    "casefold needs Python",
  ),
  unsupported(
    "opaque Unicode outside the supported ranges",
    meta(0) + '"🫠"\n',
    "Codex rollout encoding needs Python",
  ),
  unsupported(
    "escaped Unicode outside the supported ranges",
    meta(0) + '"\\ud83e\\udee0"\n',
    "a value holds text Python may read differently",
  ),
  unsupported(
    "timestamp forms outside the supported range",
    meta(0, "0000-12-01T10:00:00Z"),
    "Codex timestamp needs Python",
  ),
  unsupported(
    "24-hour rollover varies by Python version",
    meta(0, "2026-12-01T24:00:00Z"),
    "Codex timestamp needs Python",
  ),
  unsupported(
    "noncanonical timestamp forms",
    meta(0, "2026-W48-2T10:00:00Z"),
    "Codex timestamp needs Python",
  ),
  unsupported(
    "non-string turn IDs",
    meta(0) + event("turn_complete", { turn_id: 1 }),
    "Codex turn ID needs Python",
  ),
  unsupported(
    "non-string error code",
    meta(0) + start + event("error", { codex_error_info: ["usage_limit_exceeded"] }),
    "Codex error code needs Python",
  ),
  unsupported(
    "numeric keys in error code map",
    meta(0) + start + event("error", { codex_error_info: { "0": {}, usage_limit_exceeded: {} } }),
    "Codex error code needs Python",
  ),
  unsupported(
    "oversize relative reset",
    meta(0) + start + event("error", { ...quota, message: "Resets in 99999999999999 days" }),
    "Codex relative reset range needs Python",
  ),
  unsupported(
    "nonstandard JSON numbers",
    meta(0) + '{"payload":NaN}\n',
    "Codex JSON number needs Python",
  ),
  unsupported(
    "deeply nested JSON",
    meta(0) + "[".repeat(101) + "0" + "]".repeat(101) + "\n",
    "input is nested too deeply",
  ),
  snap("Codex follows rollout symlinks", file, {
    links: { "rollout.jsonl": "actual.jsonl" },
    files: { "actual.jsonl": meta(0) },
  }),
  snap("Codex defers unusual paths", ["--from", "codex", "./rollout.jsonl"], {
    defers: true,
    reason: "path form needs Python",
  }),
  snap("Codex defers unusual session names", ["--from", "codex", "sessions"], {
    files: { "sessions/rollout-é.jsonl": meta(0) },
    defers: true,
    reason: "Codex path needs Python",
  }),
  snap("Codex defers unreadable session directories", ["--from", "codex", "sessions"], {
    dirs: ["sessions/nested"],
    chmods: { "sessions/nested": 0 },
    defers: true,
    reason: "Codex sessions access needs Python",
  }),
]);
