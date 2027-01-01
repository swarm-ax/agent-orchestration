import type { TwinCase } from "../case-runner.ts";

const codex = "codex:gpt-6-2-sol";
const claude = "claude:claude-opus-5-5";
const now = "2026-01-01T02:00:00+00:00";
const future = "2026-01-01T05:00:00+00:00";
const past = "2026-01-01T01:00:00+00:00";

function select(
  name: string,
  providers: string[],
  expected: TwinCase["expected"] = "answer",
  available = `${codex},${claude}`,
): TwinCase {
  return {
    name,
    argv: [
      "select",
      "--available",
      available,
      "--complexity",
      "standard",
      "--risk",
      "low",
      "--now",
      now,
    ],
    expected,
    git: true,
    files: {
      "home/.config/agent-orchestration/assets.yaml": [
        "version: 1",
        "providers:",
        ...providers,
        "",
      ].join("\n"),
    },
  };
}

function account(fields: string, group: boolean): string[] {
  return [
    "  - id: claude",
    "    status: ok",
    ...(group
      ? [
          "  - id: codex",
          "    status: ok",
          "    groups:",
          `      - {name: primary, models: [gpt-6-2-sol], ${fields}}`,
        ]
      : [`  - {id: codex, ${fields}}`]),
  ];
}

const states = [
  ["ok", "status: ok"],
  ["low", "status: low"],
  ["active exhaustion", `status: exhausted, exhausted_until: "${future}"`],
  ["expired exhaustion", `status: exhausted, exhausted_until: "${past}"`],
  ["undated exhaustion", "status: exhausted"],
] as const;

export const cases = [
  ...[false, true].flatMap((group) => {
    const scope = group ? "group-only" : "provider";
    return [
      ...states.map(([name, fields]) => select(`${scope} ${name}`, account(fields, group))),
      ...[false, true].flatMap((unparsed) =>
        states
          .slice(2)
          .map(([name, fields]) =>
            select(
              `${scope} ${name}, unparsed ${unparsed}`,
              account(`${fields}, unparsed: ${unparsed}, status_note: "fixture"`, group),
            ),
          ),
      ),
      select(
        `${scope} non-boolean unparsed`,
        account('status: exhausted, unparsed: "fixture"', group),
        { exit: 1, reason: "assets shape" },
      ),
    ];
  }),
  select(
    "unparsed reserve reset leaves the follow-up to Python",
    [
      "  - {id: claude, status: ok, policy: preserve}",
      '  - {id: other, status: exhausted, exhausted_until: "2026-01-01T03:00:00+00:00", unparsed: true}',
    ],
    { exit: 1, reason: "a short reset may queue this step" },
    `${claude},other:claude-sonnet-5-5`,
  ),
] satisfies readonly TwinCase[];
