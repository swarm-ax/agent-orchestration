import { ledgerRow, pref, replace, runCases } from "./escalate-harness.process.test.ts";

const sol = "codex:gpt-6-2-sol";
const terra = "codex:gpt-6-1-terra";
const sonnet = "claude:claude-sonnet-5-5";
const opus = "claude:claude-opus-5-5";
const neon = "antigravity:gemini-4-neon";
// Fixed instants, so that the engine run and the Python run read the same file.
const seen = new Date(Date.now() - 3600000).toISOString();
const renews = new Date(Date.now() + 6 * 86400000).toISOString();
const flags = (current: string, ...offers: string[]) => ({
  "--current": current,
  "--available": offers.join(","),
});

const backoff = (provider: string, model: string, until: string) =>
  ledgerRow({ event: "capacity", provider, model, step: 0, until });

const oneCoordinator = (config: string) => {
  for (const file of ["plans/pruning.md", "plans/compost.md", "../../notes/shared-plan.md"])
    replace(file, "Owner thread: t-1", "Owner thread: t-other")(config);
};

runCases([
  {
    name: "reviewer family order takes precedence over pool policy",
    flags: {
      ...flags(`${sonnet}@xhigh`, sonnet, opus, sol),
      "--role": "reviewer",
      "--implementer": "claude-haiku-5-5",
    },
    edit: replace("assets.yaml", "policy: spend-first", "policy: preserve"),
    says: "-> codex/gpt-6-2-sol @ medium",
  },
  {
    name: "a successor outranks an earlier tied predecessor",
    flags: flags(`${sonnet}@xhigh`, sonnet, "codex:fixture-quartz", "codex:fixture-beryl"),
    edit: replace(
      "catalog.local.yaml",
      "scores: {low: 20, medium: 30, high: 40}",
      `scores: {low: 20, medium: 45, high: 55}
  - id: fixture-beryl
    name: Fixture Beryl
    family: fixture
    context_window: 100000
    cost: cheap
    rating: estimated
    replaces: fixture-quartz
    scores: {low: 20, medium: 45, high: 55}`,
    ),
    says: "-> codex/fixture-beryl @ high",
  },
  {
    name: "an over-pace competing pool is ranked behind the one in pace",
    flags: flags(`${sol}@xhigh`, sol, neon, opus),
    edit(config) {
      replace(
        "assets.yaml",
        "resets: weekly",
        `resets: weekly
    used_percent: 90
    window: 7d
    observed_at: "${seen}"
    resets_at: "${renews}"`,
      )(config);
    },
    says: "-> antigravity/gemini-4-neon @ high",
  },
  {
    name: "capacity wait picks the earliest of two live backoffs",
    flags: flags(`${sol}@medium`, sol, opus),
    edit(config) {
      backoff("codex", "gpt-6-2-sol", "2099-01-02T00:00:00+00:00")(config);
      backoff("claude", "claude-opus-5-5", "2099-01-01T00:00:00+00:00")(config);
    },
    code: 3,
    quiet: true,
    says: "action: wait for capacity backoff until 2099-01-01T00:00:00+00:00",
  },
  ...["2099-01-01T00:00:00", "2099-01-01"].map((until) => ({
    name: `a cooldown without an explicit offset defers (${until})`,
    flags: flags(`${sol}@medium`, sol),
    edit: backoff("codex", "gpt-6-2-sol", until),
    reason: "a cooldown has no explicit offset",
  })),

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
    name: "a stronger gated effort asks for approval without writing",
    flags: flags(`${sol}@xhigh`, sol),
    code: 3,
    quiet: true,
    says: "only emergency models or efforts are higher",
  },
  {
    name: "an emergency offer asks the owning coordinator",
    flags: flags(`${sol}@xhigh`, sol),
    edit: oneCoordinator,
    code: 3,
    quiet: true,
    says: "ask coordinator t-coordinator: approve emergency codex:gpt-6-2-sol@max",
  },
  {
    name: "an unrated rung asks the owning coordinator",
    flags: flags(`${sol}@none`, sol),
    edit(config) {
      oneCoordinator(config);
      pref("tier_floors: {T2: 100}")(config);
    },
    code: 3,
    quiet: true,
    says: "ask coordinator t-coordinator: resolve unrated rung",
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
