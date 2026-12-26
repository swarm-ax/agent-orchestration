import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { runSnapshot, type BoardEnv } from "./entry.ts";
import { board, runCases, snap, tick } from "./harness.process.test.ts";

const listingArgs = ["--from", "t3", "listing.json"];
const outArgs = [...listingArgs, "--out", "out.json"];
const row = (threadId: string, updatedAt: string | null = null, status = "running") => ({
  threadId,
  updatedAt,
  status,
});
const page = (...threads: ReturnType<typeof row>[]) =>
  JSON.stringify({ threads, nextCursor: null, total: threads.length });

const unicode = page(
  row("café"),
  row("cafe\u0301"),
  row("日本語🧪", "2026-12-01☀10:00:00.000001Z", "failed"),
  row("日本語🧪", "2026-12-01🧪11:00:00.000002+01:00"),
  row("⛄".repeat(200)),
  row("🧪".repeat(200)),
  row("🧪".repeat(201)),
  row("a\u00a0b"),
  row("a\u200db"),
  row("café|x"),
  row('quote"backslash\\', "2026-12-01\n10:00:00Z"),
  row("line", "2026-12-01\u202810:00:00Z"),
);
const host = {
  home: {
    "plans/example.md": "# Example\n",
    "ledger.jsonl": '{"event":"example"}\n',
    ".worktrees-example.json": "{}\n",
  },
  files: { "AGENTS.md": "# Example\n" },
};

const root = new URL("../../../../", import.meta.url).pathname;
async function byteParity(
  title: string,
  args: string[],
  data: string,
  existingAssets: boolean,
): Promise<void> {
  await test(title, () => {
    const box = mkdtempSync(join(tmpdir(), "snapshot-t3-"));
    try {
      const home = join(box, "home");
      const cwd = join(box, "work");
      const assetsPath = join(home, "assets.yaml");
      const output = join(cwd, "out.json");
      mkdirSync(cwd);
      mkdirSync(join(home, "plans"), { recursive: true });
      assert.equal(
        spawnSync("git", ["init", "-q", cwd], { env: { HOME: home, PATH: process.env.PATH } })
          .status,
        0,
      );
      for (const [name, content] of Object.entries(host.home))
        writeFileSync(join(home, name), content);
      for (const [name, content] of Object.entries(host.files))
        writeFileSync(join(cwd, name), content);
      if (existingAssets) writeFileSync(assetsPath, "providers: []\n");
      writeFileSync(join(cwd, "listing.json"), data);
      const env = {
        PATH: process.env.PATH,
        HOME: home,
        LANG: "C.UTF-8",
        AGENT_ORCHESTRATION_ASSETS: assetsPath,
        PYTHONDONTWRITEBYTECODE: "1",
        _AO_LAUNCHER_PID: String(process.pid),
      };
      const portEnv: BoardEnv = { cwd, home, assetsPath, env };
      const result = runSnapshot(args, portEnv);
      assert.equal(result.status, "handled", JSON.stringify(result));
      const actualFile = args.includes("--out") ? readFileSync(output) : undefined;
      if (actualFile !== undefined) rmSync(output);
      const oracle = spawnSync(
        "python3",
        [join(root, "skills/agent-orchestration/scripts/orch.py"), "snapshot", ...args],
        { cwd, env, timeout: 20_000 },
      );
      assert.equal(oracle.error, undefined);
      assert.equal(oracle.status, 0);
      assert.equal(result.exitCode, oracle.status);
      assert.deepEqual(Buffer.from(result.stdout, "utf8"), oracle.stdout);
      assert.deepEqual(Buffer.from(result.stderr, "utf8"), oracle.stderr);
      if (actualFile !== undefined) assert.deepEqual(actualFile, readFileSync(output));
    } finally {
      rmSync(box, { force: true, recursive: true });
    }
  });
}

await byteParity("T3 Unicode stdout byte parity with assets", listingArgs, unicode, true);
await byteParity("T3 Unicode output file byte parity with assets", outArgs, unicode, true);
await byteParity(
  "T3 stdout byte parity on a checkout without assets",
  listingArgs,
  page(row("plain")),
  false,
);
await byteParity(
  "T3 output file byte parity on a checkout without assets",
  outArgs,
  unicode,
  false,
);

await test("T3 defers invalid UTF-8 without touching an existing output", () => {
  const cwd = mkdtempSync(join(tmpdir(), "snapshot-utf8-"));
  try {
    const listing = Buffer.concat([
      Buffer.from('{"threads":[{"threadId":"'),
      Buffer.of(0xff),
      Buffer.from('"}]}'),
    ]);
    writeFileSync(join(cwd, "listing.json"), listing);
    const output = join(cwd, "out.json");
    writeFileSync(output, "keep\n");
    const env = { PATH: process.env.PATH, HOME: cwd, LANG: "C.UTF-8" };
    const result = runSnapshot(outArgs, {
      cwd,
      home: cwd,
      assetsPath: join(cwd, "assets.yaml"),
      env,
    });
    assert.deepEqual(result, { status: "defer", reason: "input is not readable UTF-8" });
    assert.deepEqual(readFileSync(output), Buffer.from("keep\n"));
  } finally {
    rmSync(cwd, { force: true, recursive: true });
  }
});

const unsupported = (name: string, data: string, reason: string) =>
  snap(name, outArgs, {
    files: { "listing.json": data, "out.json": "keep\n" },
    defers: true,
    reason,
  });

await runCases([
  unsupported("defers a lone surrogate in an ID", page(row("a\ud800")), "lone surrogate"),
  unsupported(
    "defers a lone surrogate in a separator",
    page(row("a", "2026-12-01\ud80010:00:00Z")),
    "lone surrogate",
  ),
  unsupported("defers a version-dependent ID", page(row("\u{1FAE8}")), "non-ASCII conversation ID"),
  unsupported(
    "defers a Unicode week date",
    page(row("a", "2026-W49-2🧪10:00:00Z")),
    "timestamp form needs Python",
  ),
  unsupported(
    "defers a Unicode separator with unproven zone syntax",
    page(row("a", "2026-12-01🧪10:00:00+01:00:02")),
    "timestamp form needs Python",
  ),
  unsupported(
    "defers a Unicode separator with pre-zone whitespace",
    page(row("a", "2026-12-01🧪10:00:00 Z")),
    "timestamp form needs Python",
  ),
  unsupported(
    "defers a week date even with an ASCII separator",
    page(row("a", "2026-W49-2T10:00:00Z")),
    "timestamp form needs Python",
  ),
  unsupported(
    "defers ASCII whitespace before the zone",
    page(row("a", "2026-12-01T10:00:00 Z")),
    "timestamp form needs Python",
  ),
  unsupported(
    "defers version-dependent midnight syntax",
    page(row("a", "2026-12-01T24:00:00Z")),
    "timestamp form needs Python",
  ),
  unsupported(
    "defers an ASCII offset with fractional seconds",
    page(row("a", "2026-12-01T10:00:00+00:00:00.5")),
    "timestamp form needs Python",
  ),
  unsupported(
    "defers precision beyond the safe microsecond range",
    page(row("a", "2500-12-01🧪10:00:00.000001Z")),
    "timestamp out of range",
  ),
  {
    ...unsupported("defers a different output encoding", unicode, "Python output is not UTF-8"),
    vars: { PYTHONIOENCODING: "utf-16" },
  },
  snap("defers a non-UTF-8 locale for Unicode stdout", listingArgs, {
    files: { "listing.json": unicode },
    vars: { LC_ALL: "C", PYTHONUTF8: "0" },
    defers: true,
    reason: "non-ASCII output outside a UTF-8 locale",
  }),
  snap("defers a Unicode path", [...listingArgs, "--out", "ó.json"], {
    files: { "listing.json": unicode, "ó.json": "keep\n" },
    defers: true,
    reason: "path form needs Python",
  }),
  snap(
    "defers a non-ASCII blank output argument before a missing listing",
    ["--from", "t3", "missing.json", "--out", "\u0085"],
    {
      defers: true,
      reason: "path form needs Python",
    },
  ),
  snap("keeps a dangling listing link deferred", outArgs, {
    links: { "listing.json": "missing" },
    files: { "out.json": "keep\n" },
    defers: true,
    reason: "input cannot be opened",
  }),
  snap("defers overridden Board options without assets", outArgs, {
    files: {
      "listing.json": unicode,
      "out.json": "keep\n",
      ".agents/orchestration.md": "- Board: {thread_id_max_chars: 120}\n",
    },
    defers: true,
    reason: "repository policy overrides Board options",
  }),
  snap("keeps implicit adapter detection on Python without assets", ["listing.json"], {
    ...host,
    defers: true,
    reason: "assets, plans or ledger present or unreadable",
  }),
  snap("keeps Codex host admission without assets", ["--from", "codex", "listing.json"], {
    ...host,
    defers: true,
    reason: "assets, plans or ledger present or unreadable",
  }),
  board("keeps the quiet-host guard", [], {
    ...host,
    defers: true,
    reason: "assets, plans or ledger present or unreadable",
  }),
  board("keeps ASCII owner IDs", ["--mine", "café"], {
    defers: true,
    reason: "non-ASCII conversation ID",
  }),
  tick("keeps its T3 stamp guard", listingArgs, {
    files: { "listing.json": unicode },
    homeDirs: ["plans"],
    defers: true,
    reason: "timestamp form needs Python",
  }),
]);
