import assert from "node:assert/strict";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import test, { type TestContext } from "node:test";
import { pathToFileURL } from "node:url";

import { runDiscover } from "../commands/ops/discover.ts";
import { readDiscoveryCache } from "./discovery.ts";

const response = {
  providers: [{ providerInstanceId: "pool", canRunChildTask: true, models: ["m"] }],
};
const data = JSON.stringify(response);

function truncatedHook(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), "antigravity-hook-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const assets = join(cwd, "assets.yaml");
  writeFileSync(assets, "providers: [{id: pool}]\n");
  const cache = join(cwd, "cache");
  const env = {
    HOME: cwd,
    XDG_STATE_HOME: cwd,
    AO_DISCOVERY_FILE: cache,
    AGENT_ORCHESTRATION_ASSETS: assets,
  };
  const conversationId = "ec33ebf9-0cba-4100-8142-c61503f6c587";
  const artifactDirectoryPath = join(cwd, "app", "brain", conversationId);
  const generated = join(artifactDirectoryPath, ".system_generated");
  const step = join(generated, "steps", "42");
  mkdirSync(step, { recursive: true });
  const output = join(step, "output.txt");
  const decoy = join(cwd, "decoy.txt");
  writeFileSync(decoy, data.replace('"m"', '"decoy"'));
  const event = {
    hookEventName: "PostToolUse",
    toolCall: { name: "mcp_t3-code_orchestrator_capabilities", args: {} },
    conversationId,
    stepIdx: 42,
    artifactDirectoryPath,
    transcriptPath: join(generated, "logs", "transcript.jsonl"),
    error: "",
    result:
      "The tool's output was truncated due to being too long. You can find the full output in a file at " +
      pathToFileURL(decoy).href +
      '\n\n{"providers":[',
  };
  const run = (overrides?: Record<string, unknown>) =>
    assert.deepEqual(
      runDiscover(["--hook"], { cwd, env, stdin: JSON.stringify({ ...event, ...overrides }) }),
      { exitCode: 0, stdout: "", stderr: "" },
    );
  return { cwd, cache, event, run, output, step, decoy, reason: cache + ".hook-rejection" };
}

void test("truncated Antigravity discovery reads the event's step file on Linux", async (t) => {
  for (const transcript of ["transcript.jsonl", "transcript_full.jsonl"]) {
    await t.test(transcript, (sub) => {
      const box = truncatedHook(sub);
      const marker = "fixture-secret-in-full-output";
      writeFileSync(box.output, JSON.stringify({ ...response, token: marker }));
      box.run({
        transcriptPath: join(
          box.event.artifactDirectoryPath,
          ".system_generated",
          "logs",
          transcript,
        ),
      });
      if (process.platform === "linux") {
        assert.deepEqual(readDiscoveryCache(box.cache)?.pairs, ["pool:m"]);
        assert.ok(!readFileSync(box.cache, "utf8").includes(marker));
        assert.throws(() => statSync(box.reason), { code: "ENOENT" });
      } else {
        assert.throws(() => statSync(box.cache), { code: "ENOENT" });
        assert.equal(readFileSync(box.reason, "utf8"), "payload\n");
      }
    });
  }
});

void test("unusable Antigravity step files record only the payload rejection", async (t) => {
  for (const scenario of [
    "missing",
    "invalid JSON",
    "oversized",
    "non-regular",
    "hard link",
    "symlink file",
    "symlinked parent",
    "conversation traversal",
    "step traversal",
    "artifact traversal",
    "transcript mismatch",
    "invalid transcript filename",
  ]) {
    await t.test(scenario, (sub) => {
      const box = truncatedHook(sub);
      const overrides: Record<string, unknown> = {};
      switch (scenario) {
        case "missing":
          break;
        case "invalid JSON":
          writeFileSync(box.output, data.slice(0, -1));
          break;
        case "oversized":
          writeFileSync(box.output, data + " ".repeat(1 << 20));
          break;
        case "non-regular":
          mkdirSync(box.output);
          break;
        case "hard link":
          linkSync(box.decoy, box.output);
          break;
        case "symlink file":
          symlinkSync(box.decoy, box.output);
          break;
        case "symlinked parent": {
          writeFileSync(box.output, data);
          const outside = join(box.cwd, "outside");
          renameSync(box.step, outside);
          symlinkSync(outside, box.step);
          break;
        }
        case "invalid transcript filename":
          writeFileSync(box.output, data);
          overrides.transcriptPath = box.event.transcriptPath.replace(
            "transcript.jsonl",
            "transcript_other.jsonl",
          );
          break;
        default:
          writeFileSync(box.output, data);
          if (scenario === "conversation traversal") {
            overrides.conversationId = "../brain/" + box.event.conversationId;
          } else if (scenario === "step traversal") {
            overrides.stepIdx = "../steps/42";
          } else if (scenario === "artifact traversal") {
            overrides.artifactDirectoryPath =
              box.event.artifactDirectoryPath + "/../" + box.event.conversationId;
          } else {
            overrides.transcriptPath = box.event.transcriptPath.replace(
              box.event.conversationId,
              "other-conversation",
            );
          }
      }
      box.run(overrides);
      assert.throws(() => statSync(box.cache), { code: "ENOENT" });
      assert.equal(readFileSync(box.reason, "utf8"), "payload\n");
    });
  }
});
