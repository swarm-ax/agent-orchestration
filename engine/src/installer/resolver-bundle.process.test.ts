import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";
import { TARGETS } from "./fields.ts";
import { skillFingerprint } from "./fingerprint.ts";

/** The public answer for the skill folder of commit 1cf933b33, from publish run 52340158801. */
const { version, markers, bundle } = JSON.parse(
  readFileSync(new URL("./fixtures/engine-identity-answer.json", import.meta.url), "utf8"),
) as { version: string; markers: string; bundle: { dsseEnvelope: { payload: string } } };
const RESOLVER = new URL(
  "../../../skills/agent-orchestration/scripts/engine-resolver.mjs",
  import.meta.url,
);
const FETCH = `globalThis.fetch = async (url) => {
  if (!url.endsWith("sha256:" + process.env.ASKED + "?per_page=100")) throw new Error(url);
  return new Response(process.env.ANSWER);
};`;

await test("the shipped resolver answers from the real attestation without a checkout", (t) => {
  const root = mkdtempSync(join(tmpdir(), "resolver-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const resolver = join(root, "engine-resolver.mjs");
  copyFileSync(RESOLVER, resolver);
  mkdirSync(join(root, "engine-changes"));
  writeFileSync(join(root, "SKILL.md"), `---\nmetadata:\n  version: "${version}"\n---\n`);
  for (const name of markers.split(" ")) writeFileSync(join(root, "engine-changes", name), "");
  const ask = (attestations: unknown[], expected = skillFingerprint(root).fingerprint) => {
    const { fingerprint: ASKED } = skillFingerprint(root);
    const preload = `--import=data:text/javascript,${encodeURIComponent(FETCH)}`;
    const { status, stdout, stderr } = spawnSync(
      process.execPath,
      [preload, resolver, root, expected],
      {
        cwd: root,
        encoding: "utf8",
        env: { ASKED, ANSWER: JSON.stringify({ attestations }) },
        timeout: PROCESS_HANG_TIMEOUT_MS,
      },
    );
    return { status, stdout, stderr };
  };

  const good = ask([{ bundle }]);
  assert.equal(good.status, 0, good.stderr);
  const rows = good.stdout.trimEnd().split("\n");
  assert.deepEqual(
    rows.map((row) => row.split(" ")[1]),
    [...TARGETS, "node-bundle"].toSorted(),
  );
  const source = "fa249cd3792506238f55f6057a05b2f32c0ca336b031f7cacb15419ffb307f1f";
  for (const row of rows)
    assert.ok(row.startsWith(`${version} `) && row.split(" ")[3] === source, row);
  const bundled = rows.find((row) => row.split(" ")[1] === "node-bundle");
  assert.equal(bundled?.split(" ").at(-1), "3502122");

  const refused = (answer: ReturnType<typeof ask>, status: number, reason: string) => {
    assert.deepEqual([answer.status, answer.stdout], [status, ""]);
    assert.ok(answer.stderr.includes(reason), answer.stderr);
  };
  refused(ask([]), 3, "No engine is signed");
  const payload = Buffer.from(bundle.dsseEnvelope.payload, "base64").toString("utf8");
  const forged = Buffer.from(payload.replace("fa249cd3", "0a249cd3")).toString("base64");
  const tampered = { ...bundle, dsseEnvelope: { ...bundle.dsseEnvelope, payload: forged } };
  refused(ask([{ bundle: tampered }]), 1, "did not sign the envelope");
  const node = Buffer.from(payload.replace("agent-orchestration-node.mjs", "other.mjs"));
  const moved = { ...bundle.dsseEnvelope, payload: node.toString("base64") };
  refused(ask([{ bundle: { ...bundle, dsseEnvelope: moved } }]), 1, "did not sign the envelope");
  refused(ask([{ bundle }], "0".repeat(64)), 1, "The launcher computed 0");
  writeFileSync(join(root, "engine-changes", "f".repeat(16)), "");
  refused(ask([{ bundle }]), 1, "A signed answer is not for");
});
