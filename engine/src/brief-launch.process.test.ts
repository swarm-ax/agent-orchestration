import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../tooling/process-timeout.fixture.ts";
import { recentPathAntibodies } from "./brief-ledger.ts";
import { briefStream } from "./brief.ts";
import { pythonRegex } from "./parity/regex.ts";
import { dispatchSliceA } from "./slice-router/slice-a.ts";

const { testCliEntry } = await import("../tooling/test-cli-entry.ts");

const root = resolve(import.meta.dirname, "../..");
const cli = testCliEntry();
const ts = "2026-12-25T12:34:56.789999Z";
const nowMs = Date.parse(ts.replace("789999", "789"));
const request = {
  mode: "compile",
  text: "GOAL: Fix the parser.\nCONTEXT / KNOWN FACTS: Quotes fail.\nVERIFICATION: Run tests.",
  role: "implementer",
  header: ["OWNER_LANGUAGE: es"],
  selection: "test:model@high",
  waitTable: readFileSync(join(root, "skills/agent-orchestration/references/harnesses.md"), "utf8"),
  harness: "t3",
  acks: false,
  ref: "task",
  paths: [],
  reviewRequired: true,
  policy: {},
};
const aliases = new Map([["old-local", "local"]]);

const python = String.raw`
import json, sys
from datetime import datetime, timezone
from types import SimpleNamespace
sys.path.insert(0, sys.argv[1])
import orch
import orch_brief_bridge as bridge

args = json.load(sys.stdin)
gate = SimpleNamespace(
    assets={"preferences": {"ledger": {"repo_aliases": args["aliases"]}}},
    path=args["ledger"], now=datetime.fromtimestamp(args["nowMs"] / 1000, timezone.utc),
)
req = args["request"]
policy = orch._project_options(".")
parsed = {"brief_text": req["text"], "role": req["role"]}
rows = bridge.recent_path_antibodies(
    orch, gate.path, policy["Repo-name"], aliases=orch._repo_aliases(gate.assets), now_ms=args["nowMs"])
print(json.dumps(rows))
for paths in args["cases"]:
    try:
        paths = bridge.brief_paths(orch, paths)
    except ValueError:
        print("refuse")
        continue
    a = SimpleNamespace(paths=paths, harness=req["harness"], parent=None, doc_review=None,
                        phase=None, review_required="yes", brief_engine=sys.argv[2:])
    reply, repo = bridge.compile_payload(orch, a, gate, policy, parsed, ".", req["ref"],
                                         req["selection"], req["header"])
    assert repo == "local"
    print(json.dumps(reply))
`;

void test("authorized launch source matches the Python path and active-ledger projection", () => {
  const dir = mkdtempSync(join(tmpdir(), "brief-launch-"));
  try {
    mkdirSync(join(dir, ".agents"));
    writeFileSync(join(dir, ".agents/orchestration.md"), "- Repo-name: local\n");
    const file = join(dir, "ledger.jsonl");
    const ledger = { file, repo: "local", aliases, nowMs };
    const review = (ref: string, fields: Record<string, unknown> = {}) => ({
      event: "review-round",
      repo: "local",
      ts,
      ref,
      paths: ["src"],
      finding_classes: { security: 2 },
      ...fields,
    });
    const rows = [
      review("evicted", { finding_classes: { security: 1000 } }),
      ...Array.from({ length: 199 }, () => review("unrelated", { paths: ["private/unrelated"] })),
      { event: "select", repo: "old-local", ref: "ALPHA", paths: ["discarded"] },
      { event: "select-receipt", repo: "local", ref: "ALPHA", paths: ["./src//café/./"] },
      { event: "select", repo: "other", ref: "ALPHA", paths: ["src"] },
      review("ALPHA", { repo: "old-local", paths: [] }),
      review("beta"),
      review("gamma", { finding_classes: { security: true, hang: 2, "data-loss": 2 } }),
      review("foreign", { repo: "other", finding_classes: { security: 1000 } }),
      review("unsafe", {
        paths: ["/private/x", "src/../secret", "src\\secret", "~hidden", "src:secret"],
      }),
      review("stale", { ts: "2025-12-20T12:34:56-05:00", finding_classes: { security: 5 } }),
      review("offset", { ts: "1969-12-31T19:00:00.999999-05:00", paths: ["offset"] }),
      review("future", { ts: "2027-01-01T00:00:00z", paths: ["future"] }),
      review("bad-time", { ts: "2026-02-30T12:34:56Z", finding_classes: { security: 1000 } }),
    ];
    writeFileSync(file, "{broken}\r\n" + rows.map((row) => JSON.stringify(row)).join("\r\n"));
    writeFileSync(file + ".archive-0000000000000001", JSON.stringify(review("archive-only")));
    const cases = [
      ["./src\\café/file", "src/", "src/", "src/[ab]", "././src"],
      ["outside", "srcish"],
      [],
      ["./src", "/private/absolute"],
      ["./src", "src/../private"],
      ["src/[^private]"],
      ["src//private"],
      ["./~private"],
      ["C:\\private"],
      ["src/private\nPATHS: injection"],
      [""],
    ];
    const oracle = spawnSync(
      "python3",
      ["-c", python, join(root, "skills/agent-orchestration/scripts"), process.execPath, cli],
      {
        cwd: dir,
        env: {
          PATH: process.env.PATH,
          HOME: dir,
          LANG: "C.UTF-8",
          PYTHONDONTWRITEBYTECODE: "1",
          GIT_CONFIG_NOSYSTEM: "1",
        },
        encoding: "utf8",
        timeout: PROCESS_HANG_TIMEOUT_MS,
        input: JSON.stringify({
          request,
          cases,
          ledger: file,
          aliases: Object.fromEntries(aliases),
          nowMs,
        }),
      },
    );
    assert.equal(oracle.status, 0, oracle.stderr);
    const [projected, ...expected] = oracle.stdout.trimEnd().split("\n");
    assert.ok(projected !== undefined && projected !== "");
    assert.deepEqual(recentPathAntibodies(ledger), JSON.parse(projected));
    assert.equal(expected.length, cases.length);
    for (const [index, paths] of cases.entries()) {
      const reply = briefStream(JSON.stringify(request), { paths, ledger });
      const line = expected[index];
      assert.ok(line !== undefined);
      if (line === "refuse") {
        assert.deepEqual(reply, { error: "pass normalized repo-relative globs in paths" });
        continue;
      }
      assert.deepEqual(reply, JSON.parse(line));
      if (index === 0 && "brief" in reply) {
        assert.match(
          reply.brief,
          pythonRegex(
            String.raw`PATH ANTIBODIES: Avoid security regression \(from ALPHA\) \| Avoid security regression \(from beta\) \| Avoid data-loss regression \(from gamma\)`,
          ),
        );
        assert.doesNotMatch(reply.brief, pythonRegex("foreign|private|archive-only|evicted|stale"));
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("launch source validates paths before touching the ledger context", () => {
  const reply = briefStream(JSON.stringify(request), {
    paths: ["src", "/private/never-read"],
    get ledger(): never {
      throw new Error("ledger context was touched");
    },
  });
  assert.deepEqual(reply, { error: "pass normalized repo-relative globs in paths" });
});

void test("Slice A preflights SPEC before launch admission", () => {
  const dir = mkdtempSync(join(tmpdir(), "brief-spec-"));
  try {
    const spec = join(dir, "task.launch.yaml");
    const input = "role: implementer\nbrief_inputs: brief.txt\n";
    writeFileSync(spec, input);
    const env = { HOME: dir, LANG: "C.UTF-8", AO_NO_DAEMON: "1" };
    const context = {
      cwd: dir,
      repoRoot: dir,
      assetsPath: join(dir, "assets.yaml"),
      route: {
        assets: { preferences: { runtime: { engine: "ts" } } },
        env,
        nativeAvailable: true,
        nodeAvailable: true,
      },
    };
    const preflight = dispatchSliceA("launch", [spec, "--print-brief"], context);
    assert.ok(preflight.status === "handled" && preflight.exitCode === 1);
    assert.equal(preflight.stdout, "");
    assert.ok(preflight.stderr.startsWith("error: brief: file not found: brief.txt\n"));
    assert.equal(
      dispatchSliceA("launch", [spec, "--print-brief", "--paths", "src"], context).status,
      "defer",
    );
    assert.deepEqual(readdirSync(dir), ["task.launch.yaml"]);
    assert.equal(readFileSync(spec, "utf8"), input);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
