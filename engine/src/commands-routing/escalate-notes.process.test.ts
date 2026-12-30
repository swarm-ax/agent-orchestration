import { ledgerRow, pref, runCases } from "./escalate-harness.process.test.ts";

const ignored = { "--coordination": "1" };
const sol = "codex:gpt-6-2-sol";
const neon = "antigravity:gemini-4-neon";
const opus = "claude:claude-opus-5-5";

runCases([
  {
    name: "ignored role input precedes an effort step",
    flags: ignored,
    append: ["--dry-run"],
    says: "-> codex/gpt-6-2-sol @ high",
  },
  {
    name: "ignored role input precedes a model step",
    flags: { ...ignored, "--current": `${sol}@xhigh`, "--available": `${sol},${neon}` },
    append: ["--dry-run"],
    says: "-> antigravity/gemini-4-neon @ high",
  },
  {
    name: "ignored role input precedes no non-emergency escalation",
    flags: { ...ignored, "--current": `${neon}@xhigh`, "--available": `${neon},${opus},${sol}` },
    code: 2,
    quiet: true,
    says: "action: no non-emergency escalation",
  },
  {
    name: "ignored role input precedes capacity wait",
    flags: { ...ignored, "--available": sol },
    edit: ledgerRow({
      event: "capacity",
      provider: "codex",
      model: "gpt-6-2-sol",
      step: 0,
      until: "2099-01-01T00:00:00+00:00",
    }),
    code: 3,
    quiet: true,
    says: "action: wait for capacity backoff",
  },
  {
    name: "ignored role input precedes the escalation cap",
    flags: ignored,
    edit: pref("escalation: {max: 0}"),
    append: ["--dry-run"],
    code: 3,
    says: "escalation cap reached",
  },
  {
    name: "ignored role input precedes findings below threshold",
    flags: { ...ignored, "--cause": "findings", "--findings": "1" },
    quiet: true,
    says: "findings below threshold: 1 < 3",
  },
]);
