// `select` when no offer meets the tier and none is waiting on quota.
// Answered: the exit 2 and exit 3 stops of a worker or orchestrator query with no item.
// Deferred unchanged: a below-tier stage, an orchestrator quota hold and every tracked item.
// Never: a lock, a ledger row, a follow-up or a gate.
import { assets, compare, plain, pool, type Case } from "./select-sandbox.process.test.ts";

const OPUS = "claude:claude-opus-5-5";
const SONNET = "claude:claude-sonnet-5-5";
const SOL = "codex:gpt-6-2-sol";
const work = (offers: string, level = "hard/medium", ...more: string[]): string[] => {
  const [complexity = "", risk = ""] = level.split("/");
  return ["--available", offers, "--complexity", complexity, "--risk", risk, ...more];
};
const ladder = (offers: string, coordination = "2", ...more: string[]): string[] => [
  "--available",
  offers,
  "--role",
  "orchestrator",
  "--coordination",
  coordination,
  ...more,
];
const prefs = (...lines: string[]): string =>
  ["preferences:", ...lines.map((line) => "  " + line), ""].join("\n");
const model = (id: string, scores: string, ...more: string[]): string =>
  [
    `  - id: ${id}`,
    `    name: ${id}`,
    `    family: ${id}`,
    ...(more.some((line) => line.startsWith("cost")) ? [] : ["    cost: normal"]),
    ...(more.some((line) => line.startsWith("rating")) ? [] : ["    rating: rated"]),
    `    scores: {${scores}}`,
    ...more.map((line) => "    " + line),
  ].join("\n");
const local = (...models: string[]) => ({
  "catalog.local.yaml": ["models:", ...models, ""].join("\n"),
});
const low = local(
  model("low-a", "low: 11.5, high: 21.5"),
  model("low-b", "low: 12.5, medium: 20.5"),
  model("low-c", "high: 21.5", "strengths: [ui-ux-review]"),
);
const spent = (id: string, ...more: string[]): string =>
  [`  - id: ${id}`, "    status: exhausted", ...more.map((line) => "    " + line)].join("\n");
const reset = "2099-01-01T00:00:00+00:00";
const NONE = "action: no usable model: report to the user";
const ASK = "action: ask the user once (only emergency or pay-per-use models remain";
const RESEARCH = "action: no tier match: run references/research-unrated.md";
const MISS = "action: no tier match: ask the user";
const metered = assets(pool("claude", "pay_per_use: true"));

type Shape = Omit<Case, "args" | "name"> & { offers: string; level?: string };
// The stacked surface reads the assets and the local catalog through stricter guards of its own.
const STRICT = [
  "metered pool",
  "metered pool under ask",
  "avoided metered pool under ask",
  "emergency model",
  "unreadable and avoided pools",
  "models below the tier",
  "below the tier beside a gate",
  "exhausted and below the tier",
  "past exhaustion, now below the tier",
];
const shapes: Record<string, Shape> = {
  "avoided pool": { offers: OPUS, assets: assets(pool("claude", "policy: avoid")), python: NONE },
  "avoided pool in another case": {
    offers: "Claude:claude-opus-5-5",
    assets: "providers:\n  - id: claude\n    policy: avoid\n",
    python: NONE,
  },
  "avoided group": {
    offers: OPUS,
    assets: assets(
      pool("claude", "groups: [{name: big, models: [claude-opus-5-5], policy: avoid}]"),
    ),
    python: NONE,
  },
  "avoided model on two pools": {
    offers: `${OPUS},codex:claude-opus-5-5`,
    assets: plain + prefs("models:", "  avoid: [claude-opus-5-5]"),
    python: NONE,
  },
  "metered pool": { offers: OPUS, assets: metered, python: NONE },
  "metered pool under ask": {
    offers: OPUS,
    assets: metered + prefs("pay_per_use: ask"),
    python: ASK,
  },
  "avoided metered pool under ask": {
    offers: OPUS,
    assets:
      assets(pool("claude", "pay_per_use: true", "policy: avoid")) + prefs("pay_per_use: ask"),
    python: NONE,
  },
  "emergency model": {
    offers: "claude:last-resort",
    assets: plain,
    home: local(model("last-resort", "high: 90.5", "cost: emergency")),
    python: ASK,
  },
  "unknown model": { offers: "x:nope", assets: plain, python: RESEARCH },
  "unrated model": {
    offers: "x:raw",
    assets: plain,
    home: local(model("raw", "high: 90.5", "rating: unrated")),
    python: RESEARCH,
  },
  "gated and unknown": {
    offers: `${OPUS},x:nope`,
    assets: assets(pool("claude", "policy: avoid")),
    python: RESEARCH,
  },
  "unreadable and avoided pools": {
    offers: `${OPUS},${SOL}`,
    assets: assets(pool("claude", "groups: 5"), pool("codex", "policy: avoid")),
    python: NONE,
  },
  "offered effort below the tier": {
    offers: OPUS,
    level: "hard/low",
    assets: assets(pool("claude", "model_efforts: {claude-opus-5-5: [low]}")),
    python: MISS,
  },
  "models below the tier": { offers: "a:low-a,b:low-b", assets: plain, home: low, python: MISS },
  "below the tier beside a gate": {
    offers: `a:low-a,${OPUS}`,
    assets: assets(pool("claude", "policy: avoid")),
    home: low,
    python: MISS,
  },
  "exhausted and below the tier": {
    offers: "a:low-a,b:low-b",
    assets: assets(spent("a", `exhausted_until: ${reset}`), pool("b")),
    home: low,
    python: MISS,
  },
  "exhausted and unknown": {
    offers: "x:nope",
    assets: assets(spent("x", `resets_at: ${reset}`)),
    python: MISS,
  },
  "exhausted and avoided": {
    offers: `x:nope,${OPUS}`,
    assets: assets(spent("x"), pool("claude", "policy: avoid")),
    python: MISS,
  },
  "past exhaustion, now below the tier": {
    offers: "a:low-a",
    assets: assets(spent("a", "exhausted_until: 2001-01-01T00:00:00+00:00")),
    home: low,
    python: MISS,
  },
  "an avoided pool whose exhaustion passed": {
    offers: OPUS,
    assets: assets(spent("claude", "exhausted_until: 2001-01-01T00:00:00+00:00", "policy: avoid")),
    python: NONE,
  },
  "a stale follow-up": {
    offers: "x:nope",
    assets:
      plain +
      "followups:\n  - kind: resume\n    ref: old\n    needs: T3\n    after: 2001-01-01T00:00:00+00:00\n",
    python: RESEARCH,
  },
  "a research note past the note cap": {
    offers: [...Array.from({ length: 11 }, (_, i) => `p${i}:m${i}`), "x:nope"].join(","),
    assets: assets(
      ...Array.from({ length: 11 }, (_, i) =>
        pool(`p${i}`, "groups:", `  - {name: g${i}, models: [m${i}], status: exhausted}`),
      ),
    ),
    python: RESEARCH,
  },
};

const plan = (owner: string, target: string) =>
  `# Garden\n\n## Current state\n\n- Owner thread: ${owner}\n- Reports to: ${target}\n`;
const thread = {
  env: { T3CODE_THREAD_ID: "thread-1", AGENT_ORCHESTRATION_HARNESS: "t3" },
};
const ranked: Case[] = [];
for (const [name, { offers, level, ...rest }] of Object.entries(shapes)) {
  ranked.push({ ...rest, name: `worker, ${name}`, args: work(offers, level) });
  ranked.push({
    ...rest,
    name: `explicit worker, ${name}`,
    args: work(offers, level, "--role", "implementer"),
  });
  if (!STRICT.includes(name))
    ranked.push({
      ...rest,
      name: `stacked worker, ${name}`,
      args: work(offers, level, "--surface-rule", "stacked"),
    });
  // Exhausted orchestrator offers can also wait on a coordinator or an effort cap.
  ranked.push({ ...rest, name: `orchestrator, ${name}`, args: ladder(offers) });
  ranked.push({
    ...rest,
    name: `orchestrator with ignored flags, ${name}`,
    args: ladder(offers, "2", "--risk", "low", "--complexity", "hard"),
  });
}

const owned: [string, Record<string, string>][] = [
  ["parent", { "plans/one.md": plan("thread-1", "parent") }],
  ["nobody", { "plans/one.md": plan("thread-2", "parent") }],
];
for (const [target, home] of owned)
  for (const [name, args, text] of [
    ["tier mismatch", work("x:nope"), plain],
    ["stacked tier mismatch", work("x:nope", "hard/medium", "--surface-rule", "stacked"), plain],
    ["orchestrator tier mismatch", ladder("x:nope"), plain],
    ["spend", work(OPUS), metered + prefs("pay_per_use: ask")],
    ["excluded", work(OPUS), metered],
  ] as const)
    ranked.push({
      name: `${name} asks ${target}`,
      args,
      assets: text,
      home,
      ...thread,
      ...(target === "parent" && name !== "excluded" ? { python: "ask coordinator parent:" } : {}),
    });

// Python skips a plan it cannot open, replaces bytes that are not UTF-8 and ignores a plans folder
// it cannot list. None of them hides the coordinator another plan names.
const parent = plan("thread-1", "parent");
const latin = Buffer.from("caf\u00e9 \u0080\n", "latin1");
const oddPlans: Record<string, Partial<Case> & { files?: Record<string, string> }> = {
  "an unreadable plan": {
    home: { "plans/a.md": parent },
    locked: ["../home/plans/a.md"],
  },
  "a plan that is not UTF-8": {
    home: { "plans/a.md": Buffer.concat([Buffer.from(plan("thread-2", "other")), latin]) },
  },
  "a dangling plan": { home: { "plans/z.txt": "" }, links: { "plans/a.md": "gone.md" } },
  "a plan that links to itself": { home: { "plans/z.txt": "" }, links: { "plans/a.md": "a.md" } },
  "a linked plan": {
    home: { "plans/z.txt": plan("thread-2", "x") },
    links: { "plans/a.md": "z.txt" },
  },
  "a folder named like a plan": { home: { "plans/a.md/in.txt": "" } },
  "a plan with text newer Unicode reads otherwise": {
    home: {
      "plans/a.md": plan("thread-2", "other") + "\u{1fae9} \u0378 \u0001\u001c\u0085\ufeff\n",
    },
  },
  "an empty plan": { home: { "plans/a.md": "" } },
};
for (const [name, { home, ...rest }] of Object.entries(oddPlans))
  for (const [other, more, said] of [
    ["alone", {}, MISS],
    ["beside the owned plan", { "plans/b.md": parent }, "ask coordinator parent:"],
  ] as const)
    for (const [form, args, text, python] of [
      ["stacked", work("x:nope", "hard/medium", "--surface-rule", "stacked"), plain, said],
      ["UI", work("x:nope", "hard/medium", "--ui", "--prefer-family", "anthropic"), plain, said],
    ] as const)
      ranked.push({
        name: `${form} stop, ${name} ${other}`,
        args,
        assets: text,
        ...rest,
        home: { ...home, ...more },
        ...thread,
        python: python === MISS ? "action: no tier match: " : python,
      });
const stackedMiss = work("x:nope", "hard/medium", "--surface-rule", "stacked");
const coordinators: Record<string, Partial<Case>> = {
  "a plans folder that is a file": { home: { plans: "" } },
  "a dangling plans folder": { links: { plans: "gone" } },
  "a coordinator outside ASCII": { home: { "plans/a.md": plan("thread-1", "p\u00e4rent") } },
  "a coordinator that does not print": { home: { "plans/a.md": plan("thread-1", "pa\u200brent") } },
  "a coordinator with a replaced byte": {
    home: { "plans/a.md": Buffer.from(plan("thread-1", "p\u00e4rent"), "latin1") },
  },
  "a thread outside ASCII": {
    home: { "plans/a.md": plan("thr\u00e9ad", "parent") },
    env: { ...thread.env, T3CODE_THREAD_ID: "thr\u00e9ad" },
  },
  "a thread with a comma": {
    home: { "plans/a.md": plan("a,b", "parent") },
    env: { ...thread.env, T3CODE_THREAD_ID: "a,b" },
  },
  "a thread past the length limit": {
    home: { "plans/a.md": plan("t".repeat(201), "parent") },
    env: { ...thread.env, T3CODE_THREAD_ID: "t".repeat(201) },
  },
};
for (const [name, more] of Object.entries(coordinators))
  ranked.push({
    name: `stacked stop, ${name}`,
    args: stackedMiss,
    assets: plain,
    ...thread,
    ...more,
  });

// Python ranks the offers below the tier too, and keeps the lines that ranking takes from the ledger.
const ago = (hours: number): string =>
  new Date(Date.now() - hours * 3_600_000).toISOString().slice(0, 19) + "+00:00";
const complete = (n: number, effective: string, outcome = "incomplete") => ({
  event: "complete",
  ts: ago(1),
  repo: "orchard",
  ref: `done-${n}`,
  run_id: `run-${n}`,
  outcome,
  effective,
});
const back = (rung: string) => [complete(1, rung), complete(2, rung)];
function reviewed(n: number, provider: string, id: string, effort: string, result: string) {
  const about = { repo: "orchard", ref: `item-${n}`, run_id: `r${n}`, role: "implementer" };
  const task = { complexity: "standard", risk: "low" };
  const rung = { provider, model: id, effort, ...task };
  return [
    { event: "select", ts: ago(48), ...about, ...rung },
    {
      event: "review-round",
      ts: ago(47),
      ...about,
      implementer: id,
      implementer_run: `r${n}`,
      implementer_effort: effort,
      ...task,
      result,
      head: `h${n}`,
      finding_classes: result === "clean" ? {} : { security: 2 },
    },
    { event: "complete", ts: ago(46), ...about, ...rung, outcome: "ok" },
  ];
}
const judged = (bad: string): object[] =>
  ["claude-opus-5-5", "claude-sonnet-5-5"].flatMap((id, at) =>
    Array.from({ length: 6 }, (_, n) =>
      reviewed(at * 10 + n, "claude", id, "xhigh", id === bad ? "findings" : "clean"),
    ).flat(),
  );
const checks = (instance: string) =>
  Array.from({ length: 7 }, (_, n) => ({
    event: "dispatch-check",
    ts: ago(7 - n),
    harness: "t3",
    provider_instance: instance,
    result: "mismatch",
    verified: false,
    mismatches: ["effort"],
  }));
const high = (...lines: string[]) => plain + prefs("tier_floors: {T2: 99}", ...lines);
const three = `${SONNET},${OPUS},${SOL}`;
const history: Record<string, { rows: object[]; text?: string; python?: string }> = {
  "early handbacks": { rows: [...back("claude:claude-opus-5-5@xhigh"), ...back(`${SOL}@xhigh`)] },
  "five finished items": {
    rows: [1, 2, 3, 4, 5].map((n) => complete(n, `${SOL}@xhigh`, "ok")),
  },
  "a quarantined capability": { rows: checks("claude"), python: "quarantined until" },
  "a cooling model": {
    rows: [
      {
        event: "capacity",
        ts: ago(0.01),
        until: ago(-0.5),
        provider: "claude",
        model: "claude-sonnet-5-5",
        run_id: "c1",
      },
    ],
    python: "capacity backoff",
  },
  "uncovered calibration": {
    rows: reviewed(1, "claude", "claude-opus-5-5", "xhigh", "clean").map((row) => ({
      ...row,
      complexity: undefined,
      risk: undefined,
    })),
  },
};
for (const id of ["claude-opus-5-5", "claude-sonnet-5-5"])
  for (const mode of ["advisory", "auto", "on"])
    history[`${mode} calibration against ${id}`] = {
      rows: judged(id),
      text: high(`selection: {calibration: "${mode}"}`),
      python: "note: calibration",
    };
for (const [name, { rows, text = high(), python }] of Object.entries(history))
  for (const [form, ...more] of [["worker"], ["stacked worker", "--surface-rule", "stacked"]]) {
    if (more.length > 0 && text !== high()) continue;
    ranked.push({
      name: `${form} below the tier over ${name}`,
      args: work(three, "standard/low", ...more),
      assets: text,
      home: { "ledger.jsonl": rows.map((row) => JSON.stringify(row) + "\n").join("") },
      env: { AO_LEDGER_CACHE: "0", T3CODE_THREAD_ID: "t-1", AGENT_ORCHESTRATION_HARNESS: "t3" },
      ...(python === undefined ? {} : { python }),
    });
  }

const ui = ["--ui", "--prefer-family", "anthropic"];
const old = { "ledger.jsonl": JSON.stringify(complete(1, `${SOL}@low`)) + "\n" };
const uncached = { AO_LEDGER_CACHE: "0" };
const skip = (text: string, when: string) =>
  text +
  prefs(
    "approved_emergency:",
    `  - {target: claude-opus-5-5@max, until: "${reset}", when: {${when}}}`,
  );
ranked.push(
  {
    name: "UI over a ledger",
    args: work("x:nope", "hard/low", ...ui),
    assets: plain,
    home: old,
    env: uncached,
  },
  {
    name: "UI below the tier",
    args: work(`${SONNET},${SOL}`, "frontier/low", ...ui),
    assets: plain,
    python: MISS,
  },
  {
    name: "a skipped grant of an avoided offer",
    args: work(OPUS),
    assets: skip(assets(pool("claude", "policy: avoid")), "risk: [high]"),
    python: "note: grant for claude-opus-5-5@max skipped",
  },
  {
    name: "a skipped grant below the tier",
    args: work(`${SONNET},${OPUS}`, "standard/low"),
    assets: skip(plain, "risk: [high]").replace(
      "preferences:",
      "preferences:\n  tier_floors: {T2: 99}",
    ),
    python: "note: grant for claude-opus-5-5@max skipped",
  },
  {
    name: "the below-tier and fallback flags",
    args: work(SONNET, "hard/low", "--below-tier", "proceed", "--fallback", "ask"),
    assets: plain,
    python: MISS,
  },
);

// Two quarantined pools show which offer below the tier Python ranks first: only its line is printed.
const quarantined = {
  "ledger.jsonl": [...checks("alpha"), ...checks("zeta")]
    .map((row) => JSON.stringify(row) + "\n")
    .join(""),
};
const t3 = { AO_LEDGER_CACHE: "0", T3CODE_THREAD_ID: "t-1", AGENT_ORCHESTRATION_HARNESS: "t3" };
const window = (used: number, hours: number) =>
  `windows: [{window: 7d, used_percent: ${used}, resets_at: ${ago(-hours)}, observed_at: ${ago(0.1)}}]`;
const firsts: Omit<Case, "name" | "env">[] = [
  {
    args: work("alpha:costly,zeta:unsure"),
    assets: plain,
    home: {
      ...quarantined,
      ...local(
        model("costly", "high: 21.5", "cost: expensive", "confidence: high"),
        model("unsure", "high: 21.5", "confidence: low"),
      ),
    },
    python: "t3/zeta",
  },
  {
    args: work("alpha:older,zeta:newer"),
    assets: plain,
    home: {
      ...quarantined,
      ...local(model("older", "high: 21.5"), model("newer", "high: 21.5", "replaces: older")),
    },
    python: "t3/zeta",
  },
  {
    args: work("alpha:claude-sonnet-5-5,zeta:claude-sonnet-5-5"),
    assets:
      assets(
        pool("alpha", window(30, 20), `resets_at: ${ago(-9)}`),
        pool("zeta", window(20, 20), `resets_at: ${ago(-99)}`),
      ) + prefs("quota: {pacing: on}", "select: {tie_margin: 9}"),
    home: quarantined,
    python: "t3/alpha",
  },
  {
    args: work("alpha:claude-opus-5-5,zeta:claude-sonnet-5-5", "standard/low"),
    assets:
      assets(pool("alpha", "efforts: [high]"), pool("zeta")) +
      prefs(
        "tier_floors: {T2: 59}",
        "approved_emergency:",
        `  - {target: claude-opus-5-5@max, until: "${reset}"}`,
      ),
    home: quarantined,
    python: "t3/zeta",
  },
  {
    args: work("alpha:claude-sonnet-5-5"),
    assets:
      assets(pool("alpha", "service_tier: fast-when-approved")) +
      prefs("approved_fast:", `  - {target: alpha, until: "${reset}", when: {risk: [high]}}`),
    python: "note: grant for alpha skipped",
  },
];
for (const [at, spec] of firsts.entries())
  ranked.push({ ...spec, name: `the first offer below the tier, ${at}`, env: t3 });

const waiting = assets(pool("claude"), spent("codex", `resets_at: ${reset}`));
const stage = work(`${SONNET},codex:claude-opus-5-5`, "hard/high");
const reason = "no offer meets the tier";
const deferred: Case[] = [
  {
    name: "UI below the tier over a ledger",
    args: work(SONNET, "hard/low", ...ui),
    assets: plain,
    home: old,
    env: uncached,
    reason,
    python: MISS,
  },
  {
    name: "a below-tier stage",
    args: stage,
    assets: waiting,
    reason,
    python: "action: stage: dispatch Phase 1",
  },
  {
    name: "an orchestrator quota hold",
    args: ladder(SOL, "1"),
    assets: waiting,
    reason,
    python: "action: hold until",
  },
  {
    name: "a tracked item, whose stop records a gate",
    args: work("x:nope", "hard/medium", "--ref", "item-1", "--run-id", "run-1"),
    assets: plain,
    git: true,
    python: "no tier match",
  },
  {
    name: "a phase boundary",
    args: ladder("x:nope", "2", "--phase", "plan", "--current", "x:nope@high"),
    assets: plain,
    reason,
  },
];

await compare(ranked, deferred);
