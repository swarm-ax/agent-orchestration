import { emptyPage, runCases, snap } from "./harness.process.test.ts";

const t3 = ["--from", "t3", "page.json"];
const codex = ["--from", "codex", "rollout.jsonl"];
const rollout =
  JSON.stringify({
    type: "session_meta",
    payload: { id: "00000000-0000-4000-8000-000000000001" },
  }) + "\n";
const page = JSON.stringify({ threads: [{ threadId: "sample", status: "running" }] });
const files = { "page.json": page, "rollout.jsonl": rollout, "out.json": "keep\n" };
const limit = (max: number) => `preferences: {board: {thread_id_max_chars: ${max}}}\n`;
const policy = (max: number) => `- Board: {"thread_id_max_chars": ${max}}\n`;
const out = ["--out", "out.json"];

await runCases([
  snap(
    "multiple T3 pages with now preserve ordering",
    ["--from", "t3", "page.json", "second.json", "--now", "2026-12-05T06:00:00Z"],
    {
      files: {
        "page.json": page,
        "second.json": JSON.stringify({ threads: [{ threadId: "next", status: "running" }] }),
      },
    },
  ),
  snap("T3 full", [...t3, "--full"], { files }),
  snap(
    "T3 now with missing second page",
    [...t3, "missing.json", "--now", "2026-12-05T06:00:00Z"],
    { files },
  ),
  snap("T3 full with invalid page", [...t3, "--full"], { files: { "page.json": "{" } }),
  snap(
    "T3 unsupported option with now matches Python",
    [...t3, "--now", "2026-12-05T06:00:00Z", "--unexpected"],
    {
      files,
    },
  ),
  ...[
    ["--now", "2026-12-05T06:00:00Z"],
    ["--now", "2026-12-05T06:00:00+05:30"],
    ["--now", "2026-12-05"],
    ["--now", "2026-12-05T06:00:00"],
    ["--now", "not-a-timestamp"],
    ["--now="],
    ["--now", ""],
    ["--now", "   "],
    ["--now", "2026-12-05T06:00:00Z", "--now", ""],
    ["--now=2026-12-05T06:00:00Z"],
    ["--now", "2026-12-05T06:00:00Z", "--now", "2026-12-06T06:00:00Z"],
    ["--now", "bad", "--now", "2026-12-06T06:00:00Z"],
    ["--now", "-1"],
    ["--now"],
    ["--now", "--help"],
    ["--now", "--full"],
    ["--unexpected", "--now", "2026-12-05T06:00:00Z"],
    ["--now=", "--unexpected"],
  ].map((flags) => snap(`T3 now edge ${flags.join(" ")}`, [...t3, ...flags], { files })),
  snap(
    "T3 now with missing listing and unknown flag",
    ["--from", "t3", "--now", "2026-12-05T06:00:00Z", "--unexpected"],
    {
      files,
    },
  ),
  snap("T3 empty now with missing listing", ["--from", "t3", "--now="], { files }),
  ...[t3, codex].flatMap((args) => [
    snap(`${args[1]} repo takes precedence`, [...args, "--repo", "project", ...out], {
      files: {
        ...files,
        ".agents/orchestration.md": policy(2),
        "project/.agents/orchestration.md": policy(40),
      },
      home: { "assets.yaml": limit(3) },
      mutates: true,
    }),
    snap(`${args[1]} assets take precedence`, [...args, "--assets=selected.yaml", ...out], {
      files: { ...files, "selected.yaml": limit(3) },
      home: { "assets.yaml": "adapters: {snapshot: t3}\n" },
      mutates: true,
    }),
  ]),
  snap("selected checkout falls back to its Git root policy", [...t3, "--repo-dir=project/sub"], {
    files: {
      ...files,
      "project/.git/HEAD": "ref: refs/heads/main\n",
      "project/.agents/orchestration.md": policy(3),
    },
    dirs: ["project/.git/objects", "project/.git/refs", "project/sub"],
  }),
  snap("invalid assets limit uses the Python default", [...t3, "--assets", "selected.yaml"], {
    files: { ...files, "selected.yaml": limit(3).replace("3", "3.0") },
  }),
  snap("absent assets override the environment", [...t3, "--assets", "absent.yaml"], {
    files,
    home: { "assets.yaml": limit(3) },
  }),
  snap("malformed T3 page precedes missing input", [...t3, "absent", ...out], {
    files: { ...files, "page.json": "{\r\n" },
  }),
  snap("T3 accepts Python JSON extensions only through fallback", [...t3, ...out], {
    files: { ...files, "page.json": '{"threads":[],"ignored":NaN}' },
    defers: true,
    reason: "input is not plain JSON",
  }),
  snap("Codex deduplicates a chained link", [...codex, "alias.jsonl", ...out], {
    files: { ...files, "rollout.jsonl": rollout },
    links: { "alias.jsonl": "links/chain", "links/chain": "../rollout.jsonl" },
    mutates: true,
  }),
  snap("Codex follows a link before its parent step", [...codex, ...out], {
    files: { "target/actual.jsonl": rollout, "actual.jsonl": "invalid\n" },
    dirs: ["target/child"],
    links: { child: "target/child", "rollout.jsonl": "child/../actual.jsonl" },
    mutates: true,
  }),
  snap("Codex refuses an explicitly named dangling rollout link", [...codex, ...out], {
    files: { "out.json": "keep\n" },
    links: { "rollout.jsonl": "missing.jsonl" },
  }),
  snap("Codex defers a looping link before output", [...codex, ...out], {
    files: { "out.json": "keep\n" },
    links: { "rollout.jsonl": "rollout.jsonl" },
    defers: true,
    reason: "Codex input access needs Python",
  }),
  ...[
    ["--from", "invalid", "page.json", ...out],
    ["--from", "code", "page.json"],
    [...t3, "--out"],
    [...t3, "--out="],
    [...t3, "--assets", "--help"],
    [...t3, "--unknown-long-option"],
    [...t3, "--outs=x"],
    ["--unknown-long-option"],
    ["--help"],
    ["-h"],
  ].map((args) => snap(`CLI ${args.join(" ")}`, args, { files })),
  ...["-draft file.json", "-1e2"].map((value) =>
    snap(`CLI defers hyphen-led output ${value}`, [...t3, "--out", value], {
      files: { ...files, [value]: "keep\n" },
      defers: true,
      reason: "flag value needs argparse",
    }),
  ),
  snap("CLI defers an ambiguous abbreviation even after help", ["--help", "--f"], {
    defers: true,
    reason: "flag needs argparse",
  }),
  ...[["--full"], ["--now", "2026-12-01T00:00:00Z"]].map((flags) =>
    snap(`accepts ${flags[0]} with output`, [...t3, ...flags, ...out], {
      files: { ...files, "page.json": emptyPage },
      mutates: true,
    }),
  ),
]);
