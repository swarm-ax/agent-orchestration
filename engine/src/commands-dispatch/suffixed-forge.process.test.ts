import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import test from "node:test";

import { fixture, type Box } from "../../tooling/parity/select-journal-fixture.ts";
import { runSelect } from "../commands-routing/entry.ts";
import { runDispatchCheck } from "./entry.ts";

const ref = "github.com/example/demo#829-slice-3";
type Receipt = {
  rung: string;
  service_tier: string;
  ref_identity: { kind: string; item_id: string };
} & Record<string, unknown>;
function select(box: Box, itemRef = ref) {
  const selected = runSelect(
    [
      "--role",
      "reviewer",
      "--implementer",
      "claude-opus-5-5",
      "--complexity",
      "standard",
      "--risk",
      "low",
      "--run-id",
      "turn-1",
      "--available",
      "claude:claude-sonnet-5-5,codex:gpt-6-2-sol",
      "--ref",
      itemRef,
    ],
    box.env,
  );
  assert.equal(selected.kind, "handled", JSON.stringify(selected));
  assert.equal(selected.exitCode, 0, selected.stdout);
  return JSON.parse(readFileSync(box.ledger, "utf8").trim()) as Receipt;
}
function check(box: Box, receipt: Receipt, itemRef = ref) {
  const [provider = "", rest = ""] = receipt.rung.split(":");
  const [model = "", effort = ""] = rest.split("@");
  return runDispatchCheck(
    [
      "--ref",
      itemRef,
      "--selection",
      "turn-1",
      "--worker-run",
      "worker-1",
      "--provider",
      provider,
      "--model",
      model,
      "--effort",
      effort,
      "--service-tier",
      receipt.service_tier,
    ],
    box.env,
  );
}
function notAdmitted(result: ReturnType<typeof runDispatchCheck>) {
  assert.ok(result.status !== "handled" || result.exitCode !== 0, JSON.stringify(result));
}

void test("a forged fetch proof is not accepted without a matching remote", () =>
  fixture((box) => {
    const receipt = select(box);
    Object.assign(receipt, {
      ref_identity: {
        version: 1,
        authority: "github.com",
        repo_path: "example/demo",
        kind: "pr",
        item_id: "829-slice-3",
        proof: { fetch: "github.com/example/demo" },
      },
    });
    writeFileSync(box.ledger, JSON.stringify(receipt) + "\n");
    notAdmitted(check(box, receipt));
  }));

void test("leading zero claims cannot bypass unpadded review history", () =>
  fixture((box) => {
    const itemRef = "github.com/example/demo#0829-slice-3";
    const receipt = select(box, itemRef);
    appendFileSync(
      box.ledger,
      JSON.stringify({
        event: "review-cap",
        repo: "orchard",
        ref: "#829",
        decision: "ask",
        ref_shadow: [],
      }) + "\n",
    );
    notAdmitted(check(box, receipt, itemRef));
  }));

for (const item of ["829-slice-3", "618-slice-1", "618-np3-assets-shape"]) {
  for (const proved of [false, true]) {
    void test(`select receipt binds ${item} with ${proved ? "proved" : "unverified"} identity`, () => {
      fixture((box) => {
        if (proved)
          execFileSync("git", ["remote", "add", "example", "https://github.com/example/demo.git"], {
            cwd: box.work,
            env: box.env.env,
          });
        const itemRef = `github.com/example/demo#${item}`;
        const receipt = select(box, itemRef);
        assert.equal(receipt.ref_identity.kind, proved ? "pr" : "unverified");
        assert.equal(receipt.ref_identity.item_id, item);
        const result = check(box, receipt, itemRef);
        assert.equal(result.status, "handled", JSON.stringify(result));
        assert.equal(result.exitCode, 0, result.stdout);
      });
    });
  }
}

for (const [name, alter] of Object.entries({
  "a different ref": (row: Record<string, unknown>) => {
    row.ref = "github.com-example-demo#101";
  },
  "a different identity": (row: Record<string, unknown>) => {
    row.ref_identity = {
      version: 1,
      kind: "unverified",
      item_kind: "unknown",
      item_id: "101",
      claim: "github.com/example/demo",
    };
  },
  "a shadowed receipt": (row: Record<string, unknown>) => {
    row.ref_shadow = [{ reader: "cap", current: "same", shadow: "unresolved" }];
  },
})) {
  void test(`suffixed ref rejects ${name}`, () =>
    fixture((box) => {
      const receipt = select(box);
      alter(receipt);
      writeFileSync(box.ledger, JSON.stringify(receipt) + "\n");
      notAdmitted(check(box, receipt));
    }));
}

for (const event of ["review-cap", "review-round", "identity-correction"]) {
  void test(`suffixed ref does not bypass ${event} history`, () =>
    fixture((box) => {
      const receipt = select(box);
      appendFileSync(
        box.ledger,
        JSON.stringify({
          event,
          repo: "orchard",
          ref: "#829",
          decision: "ask",
          ref_shadow: [{ reader: "cap", current: "same", shadow: "unresolved" }],
        }) + "\n",
      );
      notAdmitted(check(box, receipt));
    }));
}

void test("three matching review rounds still hold the dispatch", () =>
  fixture((box) => {
    const receipt = select(box);
    for (let round = 1; round <= 3; round++) {
      appendFileSync(
        box.ledger,
        JSON.stringify({
          event: "review-round",
          repo: receipt.repo,
          ref: receipt.ref,
          ref_identity: receipt.ref_identity,
          run_id: `review-${round}`,
          round,
          outcome: "findings",
          ts: "2026-03-01T11:00:00+00:00",
        }) + "\n",
      );
    }
    notAdmitted(check(box, receipt));
  }));

void test("a matching review-cap decision remains a hold", () =>
  fixture((box) => {
    const receipt = select(box);
    appendFileSync(
      box.ledger,
      JSON.stringify({
        event: "review-cap",
        repo: receipt.repo,
        ref: receipt.ref,
        ref_identity: receipt.ref_identity,
        decision: "ask",
      }) + "\n",
    );
    notAdmitted(check(box, receipt));
  }));

void test("unrelated ledger history does not prevent binding", () =>
  fixture((box) => {
    const receipt = select(box);
    appendFileSync(
      box.ledger,
      JSON.stringify({
        event: "review-round",
        repo: "orchard",
        ref: "other-42",
        ref_identity: { version: 1, kind: "local", namespace: "orchard", local_id: "other-42" },
        ref_shadow: [{ reader: "cap", current: "same", shadow: "unresolved" }],
      }) + "\n",
    );
    const result = check(box, receipt);
    assert.equal(result.status, "handled", JSON.stringify(result));
    assert.equal(result.exitCode, 0, result.stdout);
  }));

void test("a linked issue on another row remains guarded", () =>
  fixture((box) => {
    const receipt = select(box);
    appendFileSync(
      box.ledger,
      JSON.stringify({
        event: "implementation",
        repo: "orchard",
        ref: "other-42",
        linked_issues: ["#829"],
      }) + "\n",
    );
    notAdmitted(check(box, receipt));
  }));

void test("select #100 cannot authorize dispatch #101", () =>
  fixture((box) => {
    const receipt = select(box, "#100");
    notAdmitted(check(box, receipt, "#101"));
  }));
