// The coordinator a `select` stop names comes from the plans Python can open, however odd they are.
import { compare, plain, type Case } from "./select-sandbox.process.test.ts";

const work = (offers: string, level = "hard/medium", ...more: string[]): string[] => {
  const [complexity = "", risk = ""] = level.split("/");
  return ["--available", offers, "--complexity", complexity, "--risk", risk, ...more];
};
const plan = (owner: string, target: string) =>
  `# Garden\n\n## Current state\n\n- Owner thread: ${owner}\n- Reports to: ${target}\n`;
const thread = {
  env: { T3CODE_THREAD_ID: "thread-1", AGENT_ORCHESTRATION_HARNESS: "t3" },
};
const MISS = "action: no tier match: ask the user";
const ranked: Case[] = [];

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
// Python opens a plan by the bytes of its name, whatever they spell.
const other = plan("thread-1", "other");
const named: [string, Partial<Case>, string][] = [
  ["the only plan", { rawPlans: { "caf\u00e9.md": parent } }, "ask coordinator parent:"],
  [
    "a second plan of the thread",
    { home: { "plans/a.md": parent }, rawPlans: { "caf\u00e9.md": other } },
    "action: no tier match: ",
  ],
  [
    "names that decode alike",
    { rawPlans: { "\u00e9.md": parent, "\u00ea.md": plan("thread-2", "other") } },
    "ask coordinator parent:",
  ],
  [
    "a name the shell could expand",
    { rawPlans: { "-n $(x) `y` 'q' \"%s\\\n\u00e9*.md": parent } },
    "ask coordinator parent:",
  ],
  [
    "a log",
    { home: { "plans/a.md": parent }, rawPlans: { "caf\u00e9.log.md": other } },
    "ask coordinator parent:",
  ],
  [
    "an unreadable one beside the owned plan",
    {
      home: { "plans/a.md": parent },
      rawPlans: { "caf\u00e9.md": other },
      locked: ["../home/plans/caf\u00e9.md"],
    },
    "ask coordinator parent:",
  ],
];
if (process.platform === "linux")
  for (const [name, more, python] of named)
    for (const [form, ...flags] of [
      ["stacked", "--surface-rule", "stacked"],
      ["UI", "--ui", "--prefer-family", "anthropic"],
    ] as const)
      ranked.push({
        name: `${form} stop, a plan name that is not UTF-8, ${name}`,
        args: work("x:nope", "hard/medium", ...flags),
        assets: plain,
        ...thread,
        ...more,
        python,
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
  "a thread newer than Unicode 16": {
    home: { "plans/a.md": plan("thr\u088fad", "parent") },
    env: { ...thread.env, T3CODE_THREAD_ID: "thr\u088fad" },
  },
  "a coordinator newer than Unicode 16": {
    home: { "plans/a.md": plan("thread-1", "par\u088fent") },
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

// Python strips every Unicode space after a closing fence, so what follows is plan data again.
const body = "## Current state\n\n- Owner thread: thread-1\n- Reports to: parent\n";
const coordination = ["--role", "orchestrator", "--coordination", "1"];
const launch = ["--available", "claude:claude-opus-5-5,codex:gpt-6-2-sol", ...coordination];
const deferred: Case[] = [];
for (const space of ["\u00a0", "\u3000", "\u2003", "\u0085", "\u001c"])
  for (const [name, text, python] of [
    ["a closed fence", "```\nexample\n```" + space + "\n\n" + body, "ask coordinator parent"],
    ["an example", "```\nexample\n```" + space + "\n```\n" + body + "```\n", "user"],
  ] as const) {
    const shared = {
      assets: plain,
      home: { "plans/a.md": "# Garden\n\n" + text },
      ...thread,
      python,
    };
    const ending = `${name} ended by U+${space.charCodeAt(0).toString(16)}`;
    const stop = ["--available", "x:nope", ...coordination];
    ranked.push({ ...shared, name: `orchestrator stop, ${ending}`, args: stop });
    ranked.push({ ...shared, name: `stacked stop, ${ending}`, args: stackedMiss });
    // A ladder can write a receipt, so it reads only the plans the journal can recheck.
    (space === "\u001c" ? ranked : deferred).push({
      ...shared,
      name: `ladder, ${ending}`,
      args: launch,
    });
  }

// Python's Unicode version decides whether these ids print.
const newer = (target: string) => ({
  assets: plain,
  ...thread,
  home: { "plans/a.md": plan("thread-1", target) },
});
ranked.push({
  ...newer("\u{1f600}".repeat(100) + "\u{1faea}"),
  name: "ladder, a long coordinator newer than Unicode 16",
  args: launch,
  python: "ask the user first",
});
const unsettled = "coordinator thread needs Python";
for (const [form, args] of [
  ["stacked", work("claude:claude-sonnet-5-5", "hard/low", "--surface-rule", "stacked")],
  ["plain", work("claude:claude-sonnet-5-5", "hard/low")],
  ["orchestrator", ["--available", "x:nope", ...coordination]],
] as const)
  for (const target of ["parent\u{1fae0}", "\u{1f600}".repeat(100) + "\u{1faea}"])
    deferred.push({
      ...newer(target),
      name: `${form} stop, a coordinator ending in U+${target.codePointAt(target.length - 2)?.toString(16)}`,
      args: [...args],
      reason: unsettled,
    });

await compare(ranked, deferred);
