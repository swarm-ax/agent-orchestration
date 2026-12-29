// Quota pacing, the notes and the advisories a rung search carries, compared with Python.
import { ledgerRow, pref, replace, runCases, type Edit } from "./escalate-harness.process.test.ts";

const sol = "codex:gpt-6-2-sol";
const sonnet = "claude:claude-sonnet-5-5";
const opus = "claude:claude-opus-5-5";
const neon = "antigravity:gemini-4-neon";
const flags = (current: string, ...offers: string[]) => ({
  "--current": current,
  "--available": offers.join(","),
});

const day = 86400000;
// One base instant, so that the engine run and the Python run read the same file.
const base = Date.now();
const at = (offset: number): string => new Date(base + offset).toISOString();

/** A weekly window on the claude pool: `used` percent with `left` days to its reset. */
const claudeWindow =
  (used: number, left: number): Edit =>
  (config) =>
    replace(
      "assets.yaml",
      "resets: weekly",
      `resets: weekly
    used_percent: ${used}
    window: 7d
    observed_at: "${at(-3600000)}"
    resets_at: "${at(left * day)}"`,
    )(config);

// The pool is measured as a whole: its group's own window would make it a separate pool.
const codexWindow =
  (used: number, left: number): Edit =>
  (config) => {
    replace(
      "assets.yaml",
      `
        used_percent: 10
        window: 7d
        resets_at: 2027-01-02T00:00:00+00:00`,
      "",
    )(config);
    replace(
      "assets.yaml",
      "policy: spend-first",
      `policy: spend-first
    used_percent: ${used}
    window: 7d
    observed_at: "${at(-3600000)}"
    resets_at: "${at(left * day)}"`,
    )(config);
  };

const both =
  (...edits: Edit[]): Edit =>
  (config) => {
    for (const edit of edits) edit(config);
  };

const lock = (until: string): Edit =>
  replace(
    "assets.yaml",
    "resets: weekly",
    `resets: weekly
    groups:
      - name: Orchard
        models: [claude-opus-5-5]
        status: ok
        exhausted_models: {claude-opus-5-5: "${until}"}`,
  );

runCases([
  {
    name: "no surplus advisory for an unapproved premium pool",
    flags: flags(`${neon}@xhigh`, neon, opus, sol),
    edit: both(
      claudeWindow(5, 0.5),
      replace(
        "assets.yaml",
        "resets: weekly",
        "resets: weekly\n    service_tier: fast-when-approved",
      ),
    ),
    code: 2,
    quiet: true,
  },
  {
    name: "an over-pace pool is downshifted to a lower effort that meets the floor",
    flags: flags(`${sol}@xhigh`, sol, opus),
    edit: claudeWindow(90, 6),
    says: "-> claude/claude-opus-5-5 @",
  },
  {
    name: "pacing applied to the order, with spare quota near a reset",
    flags: flags(`${sol}@xhigh`, sol, neon, opus),
    edit: both(claudeWindow(5, 0.5), pref("quota: {pacing: on}")),
    says: "-> claude/claude-opus-5-5 @",
  },
  {
    name: "a reserve penalty applied to the order",
    flags: flags(`${sol}@xhigh`, sol, neon, opus),
    edit: both(claudeWindow(80, 1), pref("quota: {pacing: on}")),
    says: "escalate:",
  },
  {
    name: "a reviewer ranks an over-pace pool",
    flags: {
      ...flags(`${sonnet}@xhigh`, sonnet, opus, sol),
      "--role": "reviewer",
      "--implementer": "claude-haiku-5-5",
    },
    edit: codexWindow(90, 6),
    says: "escalate:",
  },
  {
    name: "a rung search with no higher rung notes the over-pace pool",
    flags: { ...flags(`${neon}@xhigh`, neon, opus), "--complexity": "hard" },
    edit: claudeWindow(90, 6),
    code: 2,
    quiet: true,
    says: "over pace: 90% used",
  },
  {
    name: "a rung search with no higher rung reports spare quota",
    flags: flags(`${neon}@xhigh`, neon, opus, sol),
    edit: claudeWindow(5, 0.5),
    code: 2,
    quiet: true,
    says: "projects spare quota",
  },
  {
    name: "an over-pace pool proposes no emergency while another is in pace",
    flags: flags(`${sol}@xhigh`, sol, sonnet),
    edit: both(codexWindow(90, 6), claudeWindow(5, 4)),
    code: 2,
    quiet: true,
    says: "skipped emergency proposal on over-pace pool codex",
  },
  {
    name: "an over-pace pool still proposes the emergency when nothing is in pace",
    flags: flags(`${sol}@xhigh`, sol),
    edit: codexWindow(90, 6),
    code: 3,
    quiet: true,
    says: "only emergency models or efforts are higher",
  },
  {
    name: "a locked model is noted with its reset",
    flags: flags(`${sol}@xhigh`, sol, opus),
    edit: lock("2099-01-01T00:00:00+00:00"),
    code: 3,
    quiet: true,
    says: "model individually exhausted",
  },
  {
    name: "a lock at another offset needs Python",
    flags: flags(`${sol}@xhigh`, sol, opus),
    edit: lock("2099-01-01T00:00:00+02:00"),
    reason: "a model lock ends at another offset",
  },
  {
    name: "a status advisory precedes a rung search that ends the call",
    flags: { ...flags(`${neon}@xhigh`, neon, sol), "--cause": "status" },
    edit(config) {
      for (const [ref, run] of [
        ["item-1", "r1"],
        ["item-2", "r2"],
      ])
        ledgerRow({
          event: "complete",
          ts: at(-3600000),
          ref,
          run_id: run,
          role: "implementer",
          outcome: "incomplete",
          effective: `${neon}@xhigh`,
        })(config);
    },
    code: 2,
    quiet: true,
    says: "advisory: select would demote",
  },
  {
    name: "an orchestrator ladder ranks an over-pace pool",
    flags: {
      ...flags(`${sol}@xhigh`, sol, opus, neon),
      "--role": "orchestrator",
      "--coordination": "1",
      "--complexity": null,
      "--risk": null,
    },
    edit: claudeWindow(90, 6),
    code: 3,
    quiet: true,
    says: "provider",
  },
]);
