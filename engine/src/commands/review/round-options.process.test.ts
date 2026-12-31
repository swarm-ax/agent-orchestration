// #617 P4a: the review options and the checkout policy a round reads, against the real Python.
// `_review_options` runs over the assets view `_assets_at` builds for the detected harness; the
// checkout policy runs over real `.agents/orchestration.md` and AGENTS.md files in Git checkouts,
// through `_project_options` (strict and not) and `report_compatibility(root, gate=True)`.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import fc from "fast-check";

import {
  answer,
  git,
  scratch,
  valueError,
} from "../../../tooling/process-fixtures/review-inputs.fixture.ts";
import { parseAssets } from "../../core/assets.ts";
import { harnessView } from "./caller-view.ts";
import { compatibility, projectOptions, reviewOptions } from "./entry.ts";
import { python } from "./turn-harness.process.test.ts";

const body = String.raw`
import contextlib, io
policy_mod = mod("orch_policy")

def options(path, harness, policy):
    scope = core._asset_view.__globals__
    scope["_CURRENT_HARNESS"] = harness
    try:
        return mod("orch_review_policy")._review_options(core, core._assets_at(path), policy)
    finally:
        scope["_CURRENT_HARNESS"] = None

def project(directory, strict):
    try:
        found = policy_mod._project_options(core, directory, strict_review=strict)
    except ValueError as exc:
        return ["ValueError", str(exc)]
    return ["ok", {"Review-options": found["Review-options"]} if "Review-options" in found else {}]

def compat(directory):
    out = io.StringIO()
    with contextlib.redirect_stdout(out):
        hold = policy_mod.report_compatibility(core, directory, gate=True)
    return [hold, out.getvalue()]

OPS = {"options": options, "project": project, "compat": compat}
`;

const SCALARS: Readonly<Record<string, readonly string[]>> = {
  max_rounds: ["5", "1", "0", "2147483648"],
  max_self_passes: ["0", "4", "99999999999"],
  followup_target: ["'#861'", "''", "'  '", '"a\\tb"', "5"],
  post_cap_fix_review: ["once", "never", "sometimes"],
  round_counting: ["review", "patch", "rounds"],
  on_cap: ["ask", "close-and-redesign", "stop"],
  stop_on_regression: ["false", "yes", "1"],
  block_followups_before_cap: ["true", "no", "'true'"],
  after_cap_blocking: ["[security]", "[security, security]", "[follow-up]", "[]"],
  after_cap_nonblocking: ["[follow-up]", "[accepted-risk]", "[follow-up, accepted-risk]", "x"],
  cross_family_high_risk: ["strict", "true", "loose"],
  allow_authorized_exception: ["true", "0"],
};
/** Numeric spellings that need Python integer validation. */
const ODD: Readonly<Record<string, readonly string[]>> = {
  max_rounds: ["-1", "3.0", "5.0", "true", "'4'", "007"],
  max_self_passes: ["2.5", "1.0", "x"],
};
const PREFERENCES = fc
  .uniqueArray(fc.constantFrom(...Object.keys(SCALARS)), { maxLength: 5 })
  .chain((keys) =>
    fc.tuple(
      ...keys.map((key) =>
        fc
          .oneof(
            { weight: 40, arbitrary: fc.constantFrom(...(SCALARS[key] ?? [])) },
            {
              weight: ODD[key] === undefined ? 0 : 1,
              arbitrary: fc.constantFrom(...(ODD[key] ?? ["x"])),
            },
          )
          .map((spelled) => `    ${key}: ${spelled}`),
      ),
    ),
  );
const ASSETS = fc
  .tuple(
    PREFERENCES,
    fc.oneof(
      { weight: 60, arbitrary: fc.constantFrom("", "providers:\n  - id: codex\n") },
      {
        weight: 20,
        arbitrary: fc.constantFrom(
          "harnesses: 5\n",
          "harnesses:\n  t3: {}\n",
          ...[
            "max_rounds: 9",
            "max_rounds: 9.0",
            "max_self_passes: 1.0",
            "cross_family_high_risk: strict",
            "cross_family_high_risk: true",
            "cross_family_high_risk: false",
            "on_cap: ask",
          ].map((own) => `harnesses:\n  t3:\n    preferences: {review: {${own}}}\n`),
        ),
      },
    ),
  )
  .map(([lines, extra]) =>
    lines.length === 0 ? extra : `${extra}preferences:\n  review:\n${lines.join("\n")}\n`,
  );
/** `Review-options` values, mostly ones `_project_options` keeps, as a round receives them. */
const OWN: Readonly<Record<string, readonly unknown[]>> = {
  max_rounds: [4, 1, 0],
  on_cap: ["ask", "close-and-redesign"],
  post_cap_fix_review: ["once", "never", "sometimes"],
  followup_target: ["#861", ""],
  changelog_fragment_dir: ["changes/", "changes", "changes//", ""],
  text_only_paths: [["docs/"], []],
  by_harness: [
    { t3: { cross_family_high_risk: "strict" } },
    { t3: { cross_family_high_risk: true } },
    { codex: { cross_family_high_risk: null } },
  ],
  block_other_in_delta: [true, false],
  chain_automatic_merges: [true, false],
  cross_family_high_risk: ["strict", true, null],
};
/** Values `_project_options` drops that the round could not read; each defers. */
const UNREAD: Readonly<Record<string, readonly unknown[]>> = {
  post_cap_fix_review: [4, null],
  changelog_fragment_dir: [4, ["docs/"]],
  text_only_paths: ["docs/", null],
};
const REVIEW = fc
  .uniqueArray(fc.constantFrom(...Object.keys(OWN)), { maxLength: 4 })
  .chain((keys) =>
    fc.tuple(
      ...keys.map((key) =>
        fc
          .oneof(
            { weight: 40, arbitrary: fc.constantFrom(...(OWN[key] ?? [])) },
            {
              weight: UNREAD[key] === undefined ? 0 : 1,
              arbitrary: fc.constantFrom(...(UNREAD[key] ?? [null])),
            },
          )
          .map((value) => [key, value] as const),
      ),
    ),
  )
  .map((pairs) => Object.fromEntries(pairs));
const OPTIONS = fc.record({
  assets: ASSETS,
  harness: fc.constantFrom(null, "t3", "codex"),
  policy: fc.oneof(
    { weight: 1, arbitrary: fc.constant({}) },
    { weight: 3, arbitrary: REVIEW.map((options) => ({ "Review-options": options })) },
  ),
});

void test("the review options match _review_options over the harness's assets view (P4a)", () => {
  scratch("ao-p4a-options-", (top) => {
    const cases = fc.sample(OPTIONS, { seed: 6, numRuns: 1500 });
    const paths = cases.map(({ assets }, index) => {
      const path = join(top, `${index}.yaml`);
      writeFileSync(path, assets);
      return path;
    });
    const answers = python(
      body,
      cases.map(({ harness, policy }, index) => ["options", paths[index], harness, policy]),
    );
    let deferred = 0;
    for (const [index, { assets, harness, policy }] of cases.entries()) {
      const load = parseAssets(assets, paths[index] ?? "");
      assert.ok(load.ok);
      const raw = { map: load.assets, text: assets };
      const env = harness === null ? {} : { AGENT_ORCHESTRATION_HARNESS: harness };
      const ours = answer(() => reviewOptions(harnessView(raw, env, {}), policy));
      // A reader that names its harness may pass the map as the file has it.
      const unprojected = answer(() => reviewOptions({ ...raw, harness }, policy));
      if (harness === null && load.assets.has("harnesses")) assert.equal(unprojected, "deferred");
      else assert.deepEqual(unprojected, ours, assets);
      if (ours === "deferred") {
        deferred++;
        continue;
      }
      assert.deepEqual(
        JSON.parse(JSON.stringify(ours)),
        answers[index],
        assets + JSON.stringify(policy),
      );
    }
    assert.ok(deferred < cases.length * 0.05, `deferred ${deferred}`);
    assert.ok(deferred > 0, "an untyped policy defers");
  });
});

const FIELDS: Readonly<Record<string, readonly string[]>> = {
  "Review-options": [
    `{"max_rounds": 4}`,
    `{"post_cap_fix_review": "once", "changelog_fragment_dir": "changes", "followup_target": "#861"}`,
    `{"max_rounds": 0}`,
    `{"max_rounds": "é"}`,
    `{"max_rounds": 3.0}`,
    `{"by_harness": {"t3": {"cross_family_high_risk": true}}}`,
    `{"by_harness": {"t3": {}}}`,
    `{"text_only_paths": ["docs/", "a/./b"]}`,
    `{"changelog_fragment_dir": "changes/", "text_only_paths": ["docs/"]}`,
    `{"followup_target": "a\\tb"}`,
    `{"by_harness": {"-x": {"cross_family_high_risk": true}}}`,
    ``,
    `abc`,
    `[1]`,
    `{"max_rounds": 2, "max_rounds": 5}`,
  ],
  "Skill-version": [">=0.1.0", ">=0.1", "0.1.0", ">=01.0.0", ">=0.0.01"],
  Priority: [`{"default_reach": "skill"}`, `{"enabled": true, "thresholds": {"P0": 0.5}}`],
  Retro: [`{"max_groups_per_day": 8}`, `{"max_groups_per_day": 8, "max_groups_per_day": 9}`],
  Board: [`{"stale_hours": 4}`],
  Implement: ["follow AGENTS.md"],
  "High risk": ["src/**; docs/x.md"],
};
/** Rare spellings, each of which defers on its own. */
const RARE: Readonly<Record<string, readonly string[]>> = {
  "Review-options": [`{"zz": 1}`, `{"hygiene_paths": ["x/**"]}`],
  "Skill-version": [">=999.0.0"],
  Priority: [`{"thresholds": {"P9": 0.5}}`],
  Board: [`{"state_prefixes": {"done": ["x"], "later": []}}`],
};
const BULLETS = fc
  .uniqueArray(fc.constantFrom(...Object.keys(FIELDS)), { minLength: 1, maxLength: 4 })
  .chain((keys) =>
    fc.tuple(
      ...keys.map((key) =>
        fc
          .oneof(
            { weight: 30, arbitrary: fc.constantFrom(...(FIELDS[key] ?? [])) },
            {
              weight: RARE[key] === undefined ? 0 : 1,
              arbitrary: fc.constantFrom(...(RARE[key] ?? ["x"])),
            },
          )
          .map((value) => `- ${key}: ${value}`),
      ),
    ),
  );
const POLICY = fc.record({
  bullets: BULLETS,
  file: fc.constantFrom("dot", "agents", "root-only"),
  repeat: fc.boolean(),
});

/** A checkout with the policy in `.agents/orchestration.md` or AGENTS.md, in the checkout or its root. */
function checkout(
  top: string,
  index: number,
  spec: { bullets: string[]; file: string; repeat: boolean },
) {
  const root = join(top, String(index));
  const sub = join(root, "sub");
  mkdirSync(join(sub, ".agents"), { recursive: true });
  git(root, "init", "-q");
  const lines = spec.repeat ? [...spec.bullets, spec.bullets[0] ?? ""] : spec.bullets;
  const at = spec.file === "root-only" ? root : sub;
  if (spec.file === "agents")
    writeFileSync(join(at, "AGENTS.md"), `# A\n\n## Orchestration\n\n${lines.join("\n")}\n`);
  else {
    mkdirSync(join(at, ".agents"), { recursive: true });
    writeFileSync(join(at, ".agents", "orchestration.md"), `# Policy\n\n${lines.join("\n")}\n`);
  }
  return sub;
}

void test("the checkout policy matches _project_options and report_compatibility (P4a)", () => {
  scratch("ao-p4a policy-", (top) => {
    const specs = fc.sample(POLICY, { seed: 7, numRuns: 400 });
    const dirs = specs.map((spec, index) => checkout(top, index, spec));
    const ops = dirs.flatMap(
      (dir) =>
        [
          ["project", dir, false],
          ["project", dir, true],
          ["compat", dir],
        ] as const,
    );
    const answers = python(body, ops);
    let deferred = 0;
    const seen = { holds: 0, strict: 0, options: 0 };
    for (const [index, op] of ops.entries()) {
      const [name, dir, strict] = op;
      const ours =
        name === "compat"
          ? answer(() => [compatibility(dir) ?? null, ""])
          : answer(() => valueError(() => projectOptions(dir, strict === true)));
      if (ours === "deferred") {
        deferred++;
        continue;
      }
      assert.deepEqual(JSON.parse(JSON.stringify(ours)), answers[index], JSON.stringify(op));
      const [first, second] = (ours as [string, readonly unknown[]])[1];
      if (name === "compat" && first !== null) seen.holds++;
      if (name === "project" && first === "ValueError") seen.strict++;
      if (name === "project" && first === "ok" && Object.keys(second as object).length > 0)
        seen.options++;
    }
    assert.ok(deferred < ops.length * 0.05, `deferred ${deferred} of ${ops.length}`);
    assert.ok(deferred > 0, "a rare spelling defers");
    for (const [kind, count] of Object.entries(seen)) assert.ok(count >= 5, `${kind}: ${count}`);
  });
});
