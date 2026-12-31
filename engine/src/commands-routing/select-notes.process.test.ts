// Each marker must actually appear in the Python answer, even when native defers.
import { assets, compare, plain, pool, type Case } from "./select-sandbox.process.test.ts";

const sol = "codex:gpt-6-2-sol";
const opus = "claude:claude-opus-5-5";
const both = [opus, sol].join(",");
const weak = "claude:claude-haiku-5-5";
const review = ["--role", "reviewer", "--implementer", "claude-opus-5-5"];
const item = ["--role", "implementer", "--ref", "seed"];
const high = ["--risk", "high"];
const exhausted = assets(pool("claude"), "  - id: codex", "    status: exhausted");
const fast = assets(pool("codex", "service_tier: fast-when-approved"));
const prefer = (key: string, entry: string, base = plain) =>
  base + "preferences:\n  approved_" + key + ":\n    - " + entry + "\n";
const skip = (when: string, base = plain) =>
  prefer("emergency", "{target: gpt-6-2-sol, when: {" + when + "}}", base);
const grant = "note: grant for gpt-6-2-sol skipped: ";

function row(name: string, python: string, flags: string[], offers = both, config = plain): Case {
  const args = ["--available", offers, "--complexity", "standard", "--risk", "low", ...flags];
  return { name, python, args, assets: config };
}

const evidence = (event: string) =>
  ledger(
    Array.from({ length: 20 }, (_, i) => ({
      ts: "2026-01-01T01:00:00Z",
      repo: "demo",
      ref: "item-" + String(i),
      event,
      provider: "codex",
      harness: "lab",
      capability_field: "effort",
      failure_class: "tool",
    })),
  );
const quarantine = (event: string, flags: string[]) => ({
  ...row("quarantine " + event + " " + flags.join(" "), "effort quarantined", flags),
  home: evidence(event),
  env: { AGENT_ORCHESTRATION_HARNESS: "lab", AO_LEDGER_CACHE: "0" },
});

const measured = ["claude", "codex"].flatMap((provider) =>
  Array.from({ length: 5 }, (_, i) => {
    const base = { ts: "2026-01-01T01:00:00Z", repo: "demo", ref: provider + String(i) };
    return [
      {
        ...base,
        event: "select",
        provider,
        model: "gpt-6-2-sol",
        effort: "low",
        complexity: "standard",
      },
      ...Array.from({ length: provider === "codex" ? 1 : 2 }, (_round, j) => ({
        ...base,
        event: "review-round",
        role: "reviewer",
        run_id: provider + String(i) + String(j),
      })),
      { ...base, event: "complete", outcome: "ok" },
    ];
  }).flat(),
);
const ledger = (rows: unknown[]) => ({
  "ledger.jsonl": rows.map((r) => JSON.stringify(r) + "\n").join(""),
});
const fixed = ["--now", "2026-01-01T02:00:00Z"];

const header = [
  "## Current state",
  "| ID | Item | State | Needs owner | PR / issue | Decisions |",
  "|---|---|---|---|---|---|",
  "",
].join("\n");
const question = "| seed | Seed | pending | yes: When? | acme/demo#12 | |\n";
const owner = (id: string, marker: string): Case => ({
  ...row("decision " + id, marker, [...item, "--plan", "sample"]),
  home: {
    "plans/sample.md": header + question,
    "plans/answered.md":
      header +
      "| " +
      id +
      ' | Task | pending | no | acme/demo#12 | [{"at":"2026-01-01T00:00:00Z","text":"Later","source":null,"question":"When?"}] |\n',
  },
});
const skipped = Array.from({ length: 11 }, (_, i) => "pool" + String(i) + ":unknown").join(",");

await compare(
  [
    row(
      "reserve pacing",
      "note: pace unavailable",
      item,
      both,
      assets(pool("claude", "policy: preserve"), pool("codex", "policy: preserve")),
    ),
    row(
      "manual reset alias",
      grant,
      item,
      "route:gpt-6-2-sol," + opus,
      skip(
        "risk: [high]",
        plain + "    aliases: [route]\n    manual_reset: true\n    policy: avoid\n",
      ),
    ),
    row(
      "high risk reviewer preview",
      grant,
      [...item, ...high],
      "claude:claude-opus-5-5," + sol,
      skip("risk: [low]", exhausted.replace("id: claude", "id: claude\n    efforts: [high]")),
    ),
    row(
      "reset before exclusion",
      grant,
      item,
      both,
      skip("risk: [high]", plain + "    manual_reset: true\n    policy: avoid\n"),
    ),
    row(
      "stale after grants",
      "stale follow-up",
      item,
      both,
      skip("risk: [high]") +
        "followups:\n  - {kind: resume, ref: older, needs: T2, recorded_at: 2001-01-01T00:00:00Z}\n",
    ),
    ...["2026-01-01T01:00:00Z", "2025-12-01T00:00:00Z"].map((recorded) =>
      row(
        `numeric follow-up need recorded at ${recorded}`,
        recorded.startsWith("2025") ? "note: 1 stale follow-up(s)" : "action: dispatch",
        ["--role", "implementer", ...fixed],
        sol,
        assets(pool("codex")) +
          `followups:\n  - {kind: resume, ref: r1, needs: 123, recorded_at: "${recorded}"}\n`,
      ),
    ),
    row("phase", "note: phase effort is off", [
      "--role",
      "orchestrator",
      "--coordination",
      "1",
      "--phase",
      "plan",
      "--current",
      sol + "@low",
    ]),
    { ...row("unreadable discovery", "error: --available file", [], "@missing"), assets: null },
    row("bad offer", "note: --available entries", [], "invalid"),
    row("candidate skip", "not in catalog", [], sol + ",other:unknown"),
    {
      ...row("candidate cap", "… 1 more (rerun with --full)", item, sol + "," + skipped),
      git: true,
      files: { "AGENTS.md": "## Orchestration\n\n- Repo-name: demo\n" },
    },
    row("surface", "surface: conversation", ["--surface-rule", "stacked"]),
    quarantine("failure", []),
    quarantine("friction", ["--surface-rule", "stacked"]),
    row("family preference", "[note] preferred option unavailable", [
      "--ui",
      "--prefer-family",
      "missing",
    ]),
    row("report contract", "REVIEWER ONLY:", review),
    row("ladder", "note: ignored for --role orchestrator", [
      "--role",
      "orchestrator",
      "--coordination",
      "1",
    ]),
    row(
      "spare quota",
      "advisory: quota pacing projects spare",
      fixed,
      sol,
      assets(
        pool(
          "codex",
          "window: 7d",
          "used_percent: 12",
          "observed_at: 2026-01-01T01:59:00Z",
          "resets_at: 2026-01-01T03:00:00Z",
        ),
      ),
    ),
  ],
  [
    {
      ...row(
        "instance counting",
        "warning: instance capacity could not be counted",
        [],
        both,
        plain + "    max_concurrent: 1\n",
      ),
      home: { "ledger.jsonl/blocked": "" },
    },
    { ...row("no assets detail", "[note] no assets file", ["--full"]), assets: null },
    row(
      "approval cap",
      "… 1 more",
      item,
      sol,
      plain +
        "preferences:\n  approved_emergency:\n" +
        Array.from(
          { length: 11 },
          (_, i) => "    - {target: gpt-6-2-sol, when: {min_headroom: " + String(i + 1) + "}}\n",
        ).join(""),
    ),
    row(
      "below-tier exhausted pass",
      grant,
      item,
      weak + "," + sol,
      skip("risk: [high]", exhausted),
    ),
    row(
      "reviewer reset after no pick",
      grant,
      [...review, "--ref", "seed"],
      sol,
      skip("risk: [high]", exhausted),
    ),
    row(
      "due grant lookup",
      grant,
      item,
      both,
      skip("risk: [high]", plain + "    policy: avoid\n") +
        "followups:\n  - {kind: resume, ref: other, needs: T2}\n",
    ),
    {
      reason: "all excluded item may write a gate",
      ...row(
        "all offers excluded",
        "action: all candidates refused seed",
        [...item, "--exclude-provider", "codex"],
        sol,
      ),
    },
    {
      ...row(
        "pause before discovery",
        "action: hold ref sample/seed until the owner resumes it",
        item,
        "@missing",
      ),
      home: { "plans/sample.md": header + '<!-- orch:paused {"ref seed":"Later"} -->\n' },
    },
    {
      ...row(
        "unreadable implicit pause",
        "note: unreadable pause state in ~/plans/sample.md",
        item,
        "@missing",
      ),
      home: { "plans/sample.md": new Uint8Array([255]) },
    },
    {
      ...row(
        "invalid explicit pause",
        "error: cannot check owner pause scope",
        [...item, "--plan", "sample"],
        "@missing",
      ),
      home: { "plans/sample.md": new Uint8Array([255]) },
    },
    {
      ...row(
        "due pause scan without a ref",
        "note: unreadable pause state in ~/plans/sample.md",
        [],
        both,
        plain + "followups:\n  - {kind: resume, ref: earlier, needs: T2}\n",
      ),
      home: { "plans/sample.md": new Uint8Array([255]) },
    },
    owner("seed", "owner answer: Later"),
    owner("other", "note: earlier decision"),
    {
      ...row(
        "independent plan item",
        "independent: other",
        [...item, "--plan", "sample"],
        sol,
        exhausted,
      ),
      home: {
        "plans/sample.md":
          header + question.replace("yes: When?", "no") + "| other | Other | pending | no | | |\n",
      },
    },
    row(
      "schedule",
      "SCHEDULE_RESUME: all usable T2 candidates exhausted",
      [...item, "--full"],
      sol,
      exhausted,
    ),
    row("stage details", "phase 2 (risky change", [...item, "--full"], weak + "," + sol, exhausted),
    row(
      "same family",
      "[note] same-family review:",
      [...review, "--full"],
      "claude:claude-sonnet-5-5,codex:gpt-oss-120b",
    ),
    row("same model", "[note] same-family review (same-model", [...review, "--full"], opus),
    {
      ...row(
        "measured cost",
        "measured ranking decided",
        [...fixed, "--full"],
        "claude:gpt-6-2-sol," + sol,
      ),
      home: ledger(measured),
    },
    ...["ask", "defer", "proceed"].map((mode) =>
      row(
        "preferred " + mode,
        mode === "proceed" ? "[provisional] preferred" : mode.toUpperCase() + ": preferred",
        [...item, "--prefer-family", "openai", "--fallback", mode, "--full"],
        both,
        exhausted,
      ),
    ),
    {
      ...row("invalid gate index", "note: invalid gate index entries ignored", item),
      home: { "ledger.jsonl.gates.json": "[]" },
    },
    {
      ...row("early handbacks", "note: demoted", [...item, "--now", "2026-01-01T02:00:00Z"]),
      home: ledger(
        [1, 2].map((i) => ({
          event: "complete",
          ts: "2026-01-01T01:00:00Z",
          repo: "demo",
          ref: "item-" + String(i),
          run_id: "run-" + String(i),
          outcome: "incomplete",
          effective: sol + "@low",
        })),
      ),
    },
    row("ignored options", "note: ignored for --role reviewer", [...review, "--coordination", "1"]),
    row("full reviewer", "implementer (given)", [...review, "--full"]),
    row("full implementer", "reviewer (T2", ["--full"]),
    row("no candidate", "NO CANDIDATE:", ["--full"], "other:unknown"),
    row(
      "no reviewer",
      "NO REVIEWER: no non-excluded model remains",
      [...review, "--full"],
      "other:unknown",
    ),
    row(
      "degraded reviewer",
      "[note] reviewer degraded",
      [...review, ...high],
      weak + ",codex:gpt-oss-120b",
    ),
    row("stage", "action: stage: dispatch Phase 1", item, weak + "," + sol, exhausted),
    row(
      "proceed",
      "[provisional] (below_tier=proceed)",
      [...item, "--below-tier", "proceed", "--full"],
      weak + "," + sol,
      exhausted,
    ),
    row(
      "manual recovery",
      "apply the manual reset",
      item,
      sol,
      exhausted + "    manual_reset: true\n",
    ),
    row("override", "advisory: override recorded", [
      "--override",
      sol + "@high",
      "--reason",
      "workload",
    ]),
    row("role mismatch", grant + "role", item, both, skip("role: [reviewer]")),
    row(
      "unknown usage",
      grant + "min_headroom 20% requires known quota usage",
      item,
      both,
      skip("min_headroom: 20"),
    ),
    row(
      "known usage",
      grant + "min_headroom 10%",
      item,
      both,
      skip("min_headroom: 20", plain + "    used_percent: 90\n"),
    ),
    row(
      "fast mismatch",
      "note: grant for codex skipped",
      item,
      sol,
      prefer("fast", "{target: codex, when: {risk: [high]}}", fast),
    ),
    row(
      "service tier",
      "does not expose ultrafast",
      item,
      sol,
      prefer("fast", "{target: codex, tier: ultrafast}", fast),
    ),
    row(
      "pending approval",
      "is pending; run probe",
      ["--complexity", "frontier"],
      sol,
      prefer("emergency", '{target: "codex:*", until: reset}'),
    ),
    row(
      "unmet preference scan",
      grant,
      [...item, "--prefer-family", "missing"],
      both,
      skip("risk: [high]", exhausted),
    ),
    row(
      "due follow-up",
      "followup due:",
      item,
      both,
      plain + "followups:\n  - {kind: resume, ref: earlier, needs: T2}\n",
    ),
    row(
      "floor reminder",
      "advisory: earliest T4 quota reset",
      [...item, "--complexity", "frontier", "--fail-on-low"],
      opus,
      assets(
        "  - id: claude",
        "    status: low",
        "    window: 7d",
        "    used_percent: 90",
        "    resets_at: 2099-01-01T00:00:00Z",
      ),
    ),
    row("wait", "action: hold until the earliest reset", item, sol, exhausted),
    row(
      "reviewer wait",
      "NO REVIEWER: high-risk work under below_tier=stage takes a reviewer meeting T3",
      [...review, "--ref", "seed", ...high, "--complexity", "trivial", "--full"],
      sol,
      exhausted,
    ),
    row(
      "reviewer any-tier reset",
      "followup recorded: [resume] seed (needs any)",
      [...review, "--ref", "seed", ...high],
      sol,
      exhausted,
    ),
    // The exhausted current rung skips normal grant reads. Only phase effort reads it.
    row(
      "phase approval",
      "phase effort: plan -> codex/gpt-6-2-sol @ low\n" + grant,
      [
        "--role",
        "orchestrator",
        "--coordination",
        "1",
        "--phase",
        "plan",
        "--current",
        sol + "@low",
      ],
      both,
      skip("risk: [high]", exhausted).replace(
        "preferences:",
        "preferences:\n  orchestrator: {phase_effort: on}",
      ),
    ),
  ],
);

const measureEnv = { AO_ALLOW_PYTHON: "0", AO_OFFLINE: "1" };
const measureNow = ["--now", "2026-11-20T21:00:00Z"];
const claudeOffer = "claudeAgent:claude-opus-5-5";
const tierAssets = (provider: string, approval = "") =>
  `preferences:\n  ledger: {usage_enabled: true}\n${approval}providers:\n${provider}\n`;
const grantRoles = ["implementer", "reviewer", "orchestrator"];
const flagsFor = (role: string) => [
  "--role",
  role,
  ...(role === "reviewer" ? ["--implementer", "codex:gpt-6.2-sol"] : []),
  ...(role === "orchestrator" ? ["--coordination", "0"] : []),
];

await compare(
  [
    ...[
      "groups: 5",
      "groups: [5]",
      "groups: {a: 1}",
      "groups: [{name: g, models: 5}]",
      "groups: [{name: g, models: [5]}]",
      "policy: []",
      "policy: {a: 1}",
      "policy: null",
      "groups: [{name: g, models: [{id: gpt-6.2-sol}], policy: avoid}]",
      "groups: [null]",
      "groups: [[{name: g, models: [gpt-6.2-sol], policy: avoid}]]",
    ].flatMap((field) =>
      ["implementer", "reviewer"].map((role) => ({
        ...row(
          `unreadable ${role} pool with ${field}`,
          `unreadable ${field.split(":")[0]}`,
          [...flagsFor(role), ...measureNow],
          "example:gpt-6.2-sol",
          `providers:\n  - id: example\n    ${field}\n`,
        ),
        env: measureEnv,
      })),
    ),
    {
      ...row(
        "malformed pool alongside a healthy offer",
        "dispatch codex/",
        [],
        "example:gpt-6.2-sol,codex:gpt-6-2-sol",
        assets(pool("example", "groups: [5]"), pool("codex")),
      ),
      env: measureEnv,
    },
    ...grantRoles.flatMap((role) =>
      (role === "orchestrator" ? [true] : [true, false]).map((allowed) => {
        const grantRole = !allowed && role === "reviewer" ? "implementer" : role;
        const risk = !allowed && role === "implementer" ? "high" : "low";
        return {
          ...row(
            `conditional fast tier for ${role}, approved=${allowed}`,
            `service_tier=${allowed ? "fast" : "default"}`,
            [...flagsFor(role), ...measureNow],
            claudeOffer,
            tierAssets(
              "  - {id: claudeAgent, service_tier: fast-when-approved}",
              `  approved_fast: [{target: claudeAgent, when: {role: [${grantRole}], complexity: [standard], risk: [${risk}]}}]\n`,
            ),
          ),
          env: measureEnv,
        };
      }),
    ),
    ...["complexity", "risk"].map((missing) => ({
      name: `orchestrator fast approval with missing ${missing}`,
      args: [
        "--available",
        claudeOffer,
        ...flagsFor("orchestrator"),
        ...measureNow,
        ...(missing === "risk" ? ["--complexity", "standard"] : ["--risk", "low"]),
      ],
      assets: tierAssets(
        "  - {id: claudeAgent, service_tier: fast-when-approved}",
        "  approved_fast: [{target: claudeAgent, when: {complexity: [standard], risk: [low]}}]\n",
      ),
      python: `note: grant for claudeAgent skipped: ${missing} unknown`,
      env: measureEnv,
    })),
    ...[
      ["fast", "", "fast, quota_multiplier=2.5"],
      ["fast-when-approved", "", "default"],
      [
        "fast-when-approved",
        "  approved_fast: [{target: pool-a, until: 2026-11-20T21:00:00Z}]\n",
        "default",
      ],
    ].map(([policy, approval, tier]) => ({
      ...row(
        `codex pool tier ${policy} with ${approval === "" ? "no approval" : approval}`,
        `service_tier=${tier}`,
        measureNow,
        "pool-a:gpt-6-2-sol",
        tierAssets(
          `  - id: pool-a\n    service_tier: ${policy}\n    probe: {kind: codex}`,
          approval,
        ),
      ),
      env: measureEnv,
    })),
  ],
  [],
);
