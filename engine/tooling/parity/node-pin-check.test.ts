import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { checkNodePin, parseNodePinRow } from "./node-pin-check.ts";

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url)).replace(/\/$/u, "");
const BUNDLE_BODY = "export const bundled = true;\n";
const BUNDLE_SHA = createHash("sha256").update(BUNDLE_BODY).digest("hex");
const EMPTY_SHA = createHash("sha256").update("").digest("hex");

function makeRepo(
  t: TestContext,
  options: {
    pinText?: string | undefined;
    bundleText?: string | undefined;
    engineTxt?: string | undefined;
  } = {},
): string {
  const root = mkdtempSync(join(tmpdir(), "ao-node-pin-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const scripts = join(root, "skills", "agent-orchestration", "scripts");
  mkdirSync(scripts, { recursive: true });
  if (options.pinText !== undefined) {
    writeFileSync(join(scripts, "engine-node.txt"), options.pinText);
  }
  if (options.bundleText !== undefined) {
    writeFileSync(join(scripts, "engine.mjs"), options.bundleText);
  }
  if (options.engineTxt !== undefined) {
    writeFileSync(join(scripts, "engine.txt"), options.engineTxt);
  }
  return root;
}

const FIVE_ROWS = (version: string) =>
  [
    `${version} linux-x64-gnu ${"a".repeat(64)}`,
    `${version} linux-x64-musl ${"b".repeat(64)}`,
    `${version} linux-arm64-gnu ${"c".repeat(64)}`,
    `${version} linux-arm64-musl ${"d".repeat(64)}`,
    `${version} darwin-arm64 ${"e".repeat(64)}`,
  ].join("\n") + "\n";

await test("parseNodePinRow accepts one strict LF row and rejects malformed formats", () => {
  assert.deepEqual(parseNodePinRow(`0.144.7 node ${BUNDLE_SHA}\n`), {
    version: "0.144.7",
    sha256: BUNDLE_SHA,
  });
  const invalid: [string, string, RegExp][] = [
    ["empty file", "", /single LF.*action:/u],
    ["missing trailing newline", `0.144.7 node ${BUNDLE_SHA}`, /single LF.*action:/u],
    ["CRLF line ending", `0.144.7 node ${BUNDLE_SHA}\r\n`, /CRLF.*action:/u],
    [
      "two rows",
      `0.144.7 node ${BUNDLE_SHA}\n0.144.7 node ${BUNDLE_SHA}\n`,
      /exactly one row.*action:/u,
    ],
    ["trailing blank line", `0.144.7 node ${BUNDLE_SHA}\n\n`, /exactly one row.*action:/u],
    ["leading space", ` 0.144.7 node ${BUNDLE_SHA}\n`, /malformed.*action:/u],
    ["trailing space", `0.144.7 node ${BUNDLE_SHA} \n`, /malformed.*action:/u],
    ["double space", `0.144.7  node ${BUNDLE_SHA}\n`, /malformed.*action:/u],
    ["tab separator", `0.144.7\tnode\t${BUNDLE_SHA}\n`, /malformed.*action:/u],
    ["v-prefixed version", `v0.144.7 node ${BUNDLE_SHA}\n`, /malformed.*action:/u],
    ["leading zero version", `01.2.3 node ${BUNDLE_SHA}\n`, /malformed.*action:/u],
    ["two-part version", `0.144 node ${BUNDLE_SHA}\n`, /malformed.*action:/u],
    ["wrong target word", `0.144.7 linux-x64-gnu ${BUNDLE_SHA}\n`, /malformed.*action:/u],
    ["uppercase hex", `0.144.7 node ${BUNDLE_SHA.toUpperCase()}\n`, /malformed.*action:/u],
    ["short hash", `0.144.7 node ${BUNDLE_SHA.slice(0, 63)}\n`, /malformed.*action:/u],
  ];
  for (const [label, text, pattern] of invalid) {
    assert.throws(() => parseNodePinRow(text), pattern, `expected failure for ${label}`);
  }
});

await test("checkNodePin warns on lag without --base and passes when versions match or engine.txt is absent with a local tag", (t) => {
  const sameVersion = makeRepo(t, {
    pinText: `0.144.7 node ${BUNDLE_SHA}\n`,
    bundleText: BUNDLE_BODY,
    engineTxt: FIVE_ROWS("0.144.7"),
  });
  const okSame = checkNodePin(sameVersion, () => []);
  assert.equal(okSame.ok, true, okSame.error);
  assert.equal(okSame.version, "0.144.7");
  assert.equal(okSame.sha256, BUNDLE_SHA);
  assert.equal(okSame.warning, undefined);

  const botLag = makeRepo(t, {
    pinText: `0.144.7 node ${BUNDLE_SHA}\n`,
    bundleText: BUNDLE_BODY,
    engineTxt: FIVE_ROWS("0.144.8"),
  });
  const warnLag = checkNodePin(botLag, () => ["0.144.7", "0.144.8"]);
  assert.equal(warnLag.ok, true, warnLag.error);
  assert.match(
    warnLag.warning ?? "",
    /gh release download engine-v0\.144\.8 -p agent-orchestration-node\.mjs -O skills\/agent-orchestration\/scripts\/engine\.mjs --clobber.*engine-node\.txt/u,
  );

  const bundleLeads = makeRepo(t, {
    pinText: `0.144.8 node ${BUNDLE_SHA}\n`,
    bundleText: BUNDLE_BODY,
    engineTxt: FIVE_ROWS("0.144.7"),
  });
  const warnLead = checkNodePin(bundleLeads, () => ["0.144.7", "0.144.8"]);
  assert.equal(warnLead.ok, true, warnLead.error);
  assert.match(
    warnLead.warning ?? "",
    /gh release download engine-v0\.144\.7 -p agent-orchestration-node\.mjs -O skills\/agent-orchestration\/scripts\/engine\.mjs --clobber/u,
  );

  const noEngineTxt = makeRepo(t, {
    pinText: `0.144.7 node ${BUNDLE_SHA}\n`,
    bundleText: BUNDLE_BODY,
  });
  const okNoTxt = checkNodePin(noEngineTxt, () => ["0.144.7"]);
  assert.equal(okNoTxt.ok, true);
  assert.equal(okNoTxt.warning, undefined);

  const noEngineTxtUntagged = makeRepo(t, {
    pinText: `0.144.7 node ${BUNDLE_SHA}\n`,
    bundleText: BUNDLE_BODY,
  });
  const failNoTxtUntagged = checkNodePin(noEngineTxtUntagged, () => []);
  assert.equal(failNoTxtUntagged.ok, false);
  assert.match(failNoTxtUntagged.error ?? "", /0\.144\.7.*absent.*git fetch --tags origin/u);
});

await test("checkNodePin fails on missing files, empty bundle, wrong hash, and unreleased version", (t) => {
  const missingPin = makeRepo(t, { bundleText: BUNDLE_BODY, engineTxt: FIVE_ROWS("0.144.7") });
  const rMissingPin = checkNodePin(missingPin, () => ["0.144.7"]);
  assert.equal(rMissingPin.ok, false);
  assert.match(rMissingPin.error ?? "", /engine-node\.txt.*action:/u);

  const missingBundle = makeRepo(t, {
    pinText: `0.144.7 node ${BUNDLE_SHA}\n`,
    engineTxt: FIVE_ROWS("0.144.7"),
  });
  const rMissingBundle = checkNodePin(missingBundle, () => ["0.144.7"]);
  assert.equal(rMissingBundle.ok, false);
  assert.match(rMissingBundle.error ?? "", /engine\.mjs.*action:/u);

  const emptyBundle = makeRepo(t, {
    pinText: `0.144.7 node ${EMPTY_SHA}\n`,
    bundleText: "",
    engineTxt: FIVE_ROWS("0.144.7"),
  });
  const rEmpty = checkNodePin(emptyBundle, () => ["0.144.7"]);
  assert.equal(rEmpty.ok, false);
  assert.match(rEmpty.error ?? "", /empty.*action:/u);

  const wrongHash = makeRepo(t, {
    pinText: `0.144.7 node ${"0".repeat(64)}\n`,
    bundleText: BUNDLE_BODY,
    engineTxt: FIVE_ROWS("0.144.7"),
  });
  const rWrongHash = checkNodePin(wrongHash, () => ["0.144.7"]);
  assert.equal(rWrongHash.ok, false);
  assert.match(rWrongHash.error ?? "", /sha256 mismatch.*action:/u);

  const unreleased = makeRepo(t, {
    pinText: `9.9.9 node ${BUNDLE_SHA}\n`,
    bundleText: BUNDLE_BODY,
    engineTxt: FIVE_ROWS("0.144.7"),
  });
  const rUnreleased = checkNodePin(unreleased, () => ["0.144.7"]);
  assert.equal(rUnreleased.ok, false);
  assert.match(rUnreleased.error ?? "", /9\.9\.9.*git fetch --tags origin/u);
});

await test("repository ships a verified engine.mjs and engine-node.txt wired into CI gates", () => {
  const real = checkNodePin(repoRoot);
  assert.equal(real.ok, true, real.error);
  assert.equal(
    readFileSync(join(repoRoot, "skills/agent-orchestration/scripts/engine-node.txt"), "utf8"),
    `${real.version} node ${real.sha256}\n`,
  );

  const fastGates = readFileSync(join(repoRoot, "engine/tooling/fast-gates.ts"), "utf8");
  assert.match(fastGates, /"node-pin-check",\s*"node tooling\/parity\/node-pin-check\.ts"/u);

  const validateYml = readFileSync(join(repoRoot, ".github/workflows/validate.yml"), "utf8");
  const rulesStep =
    validateYml
      .split("- name: Check repo rules (PRs also require a fragment for guarded changes)")[1]
      ?.split("\n      - name:")[0] ?? "";
  const fiMarker = "\n          fi\n";
  const fiIdx = rulesStep.indexOf(fiMarker);
  const afterFi = fiIdx === -1 ? "" : rulesStep.slice(fiIdx + fiMarker.length);
  assert.ok(afterFi.length > 0, "expected commands after fi in Check repo rules step");
  assert.match(
    afterFi,
    /^          node engine\/tooling\/parity\/node-pin-check\.ts "\$\{pin_args\[@\]\}"$/mu,
  );
  assert.doesNotMatch(afterFi, /node-pin-check\.ts.*\|\|/u);
  assert.match(
    afterFi,
    /^          pin_base="\$\{PR_BASE:-\$\{MERGE_GROUP_BASE:-\$\{BASE_REF:\+origin\/\$BASE_REF\}\}\}"$/mu,
  );
  assert.match(afterFi, /pin_args=\(--base "\$pin_base"\)/u);
});
