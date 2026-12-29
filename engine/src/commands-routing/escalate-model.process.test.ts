import { ledgerRow, pref, runCases } from "./escalate-harness.process.test.ts";

const sol = "codex:gpt-6-2-sol";
const terra = "codex:gpt-6-1-terra";
const sonnet = "claude:claude-sonnet-5-5";
const opus = "claude:claude-opus-5-5";
const neon = "antigravity:gemini-4-neon";
const flags = (current: string, ...offers: string[]) => ({
  "--current": current,
  "--available": offers.join(","),
});

runCases([
  {
    name: "model step prefers a same-provider offer above a better-ranked cross-provider offer",
    flags: flags(`${sonnet}@xhigh`, neon, opus, sonnet),
    says: "-> claude/claude-opus-5-5 @ high",
  },
  {
    name: "model step crosses providers when the local offers cannot climb",
    flags: flags(`${sol}@xhigh`, terra, sol, neon),
    says: "-> antigravity/gemini-4-neon @ high",
  },
  {
    name: "model step ranks two eligible off-provider offers by precedence",
    flags: flags(`${sonnet}@low`, terra, sol, sonnet),
    edit: pref("models: {avoid: [claude-sonnet-5-5]}"),
    says: "-> codex/gpt-6-2-sol @ low",
  },
  {
    name: "reviewer model step prefers independence over the current provider",
    flags: {
      ...flags(`${sonnet}@xhigh`, sonnet, opus, sol),
      "--role": "reviewer",
      "--implementer": "claude-haiku-5-5",
    },
    says: "-> codex/gpt-6-2-sol @ medium",
  },
  {
    name: "an unrated current effort can climb to a rated effort on the current model",
    flags: flags(`${sol}@none`, sol),
    says: "-> codex/gpt-6-2-sol @ low",
  },
  {
    name: "below the floor, reviewers try the same model’s higher effort first",
    flags: {
      ...flags(`${sol}@medium`, sol, terra),
      "--role": "reviewer",
      "--implementer": "claude-opus-5-5",
      "--complexity": "hard",
      "--risk": "high",
    },
    says: "-> codex/gpt-6-2-sol @ high",
  },
  {
    name: "below the floor, reviewers rank models by their best available score",
    flags: {
      ...flags(`${sonnet}@xhigh`, sonnet, sol, neon),
      "--role": "reviewer",
      "--implementer": "claude-sonnet-5-5",
      "--complexity": "hard",
      "--risk": "high",
    },
    edit: pref("tier_floors: {T4: 70}"),
    says: "-> antigravity/gemini-4-neon @ medium",
  },
  {
    name: "a stronger gated effort still defers without writing",
    flags: flags(`${sol}@xhigh`, sol),
    reason: "emergency escalation",
  },
  {
    name: "a fully rated higher rung is required to leave the current route",
    flags: flags(`${neon}@xhigh`, neon, opus, sol),
    code: 2,
    quiet: true,
    says: "action: no non-emergency escalation; keep antigravity/gemini-4-neon @ xhigh",
  },
  {
    name: "a capacity-only escalation waits without writing a receipt",
    flags: flags(`${sol}@medium`, sol),
    edit: ledgerRow({
      event: "capacity",
      provider: "codex",
      model: "gpt-6-2-sol",
      step: 0,
      until: "2099-01-01T00:00:00+00:00",
    }),
    code: 3,
    quiet: true,
    says: "action: wait for capacity backoff until 2099-01-01T00:00:00+00:00",
  },
]);
