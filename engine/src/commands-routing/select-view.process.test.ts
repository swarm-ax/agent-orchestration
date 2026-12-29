import { assets, compare, pool, type Case } from "./select-sandbox.process.test.ts";
const alias = "host.one/route";
const config = assets(pool("first", `aliases: [${alias}]`), pool("second"));
const stamp = (minutes: number) =>
  new Date(Date.now() + minutes * 60000).toISOString().slice(0, 19) + "+00:00";
const events =
  ["failure", "capacity"]
    .map((event) =>
      JSON.stringify({
        event,
        ts: stamp(-2),
        provider: alias,
        model: "claude-opus-5-5",
        until: stamp(31),
        failure_class: "timeout",
      }),
    )
    .join("\n") + "\n";
const ranked: Case[] = [];
for (const [harness, provider] of [
  ["test", "active"],
  ["other", "inactive"],
] as const) {
  ranked.push({
    name: `scoped aliases for ${harness}`,
    args: [
      "--available",
      `${provider}:claude-opus-5-5,second:gpt-6-2-sol`,
      "--complexity",
      "standard",
      "--risk",
      "low",
    ],
    assets: assets(
      pool("first", "aliases: {test: [active], other: [inactive]}", "policy: spend-first"),
      pool("second"),
    ),
    env: { AGENT_ORCHESTRATION_HARNESS: harness },
    python: `dispatch ${provider}/claude-opus-5-5`,
  });
}
ranked.push({
  name: "an alias from an inactive scope does not inherit the pool policy",
  args: ["--available", "alt:claude-opus-5-5", "--complexity", "standard", "--risk", "low"],
  assets: assets(pool("first", "aliases: {other: [alt]}", "policy: avoid")),
  env: { AGENT_ORCHESTRATION_HARNESS: "test" },
  python: "dispatch alt/claude-opus-5-5",
});
for (const role of ["implementer", "reviewer", "orchestrator"]) {
  for (const provider of ["first", alias]) {
    const args = [
      "--available",
      provider + ":claude-opus-5-5,second:claude-sonnet-5-5",
      "--role",
      role,
      ...(role === "orchestrator"
        ? ["--coordination", "1"]
        : ["--complexity", "standard", "--risk", "low"]),
      ...(role === "reviewer" ? ["--implementer", "gpt-6-2-sol"] : []),
    ];
    const name = role + " via " + provider;
    ranked.push(
      { name, args, assets: config },
      {
        name: name + " after failure",
        args,
        assets: config,
        env: { AO_LEDGER_CACHE: "0" },
        home: { "ledger.jsonl": events.slice(0, events.indexOf("\n") + 1) },
      },
      {
        name: name + " during cooldown",
        args,
        assets: config,
        env: { AO_LEDGER_CACHE: "0" },
        home: { "ledger.jsonl": events },
      },
    );
  }
}
for (const target of ["first", alias])
  for (const provider of ["first", alias])
    ranked.push({
      name: `emergency ${target}:* via ${provider}`,
      args: [
        "--available",
        provider + ":gpt-6-3-astra",
        "--role",
        "orchestrator",
        "--coordination",
        "1",
      ],
      assets: config + `preferences: {approved_emergency: ["${target}:*"]}\n`,
      python: "launch the orchestrator on",
    });
ranked.push({
  name: "repeated spellings of one pool alias",
  args: ["--available", "first:claude-opus-5-5", "--complexity", "standard", "--risk", "low"],
  assets: assets(pool("first", "aliases: [alt, ALT]")),
  python: "dispatch first/claude-opus-5-5",
});
ranked.push({
  name: "unoffered ambiguous alias matches Python",
  args: ["--available", "first:claude-opus-5-5", "--complexity", "standard", "--risk", "low"],
  assets: assets(pool("first", "aliases: [alt]"), pool("second", "aliases: [alt]")),
  python: "dispatch first/claude-opus-5-5",
});
ranked.push({
  name: "unoffered colliding alias matches Python",
  args: ["--available", "first:claude-opus-5-5", "--complexity", "standard", "--risk", "low"],
  assets: assets(pool("first", "aliases: [second]"), pool("second")),
  python: "dispatch first/claude-opus-5-5",
});
const invalid = [
  ["harnesses", config + "harnesses: {}\n", "per-harness settings"],
  ["scoped", assets(pool("first", "aliases: {test: [alt]}")), "assets shape"],
  ["invalid", assets(pool("first", "aliases: [bad@alias]")), "assets shape"],
] as const;
await compare(
  ranked,
  invalid.map(([name, source, reason]) => ({
    name,
    args: ["--available", "first:claude-opus-5-5", "--complexity", "standard", "--risk", "low"],
    assets: source,
    reason,
  })),
);
