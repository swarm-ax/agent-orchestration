// Shared inputs for the whole-command differential. Each case starts with a fresh ledger.
type Row = Record<string, unknown>;
type HistoryCase = { name: string; args?: string[]; rows: Row[] };
const pull = "github.com/acme/orchard#7";
const args = ["--role", "reviewer", "--ref", pull];
const local = ["--role", "reviewer", "--ref", "cut"];
const repo = "orchard";
const short = {
  event: "select-receipt",
  repo,
  ref: "#7",
  exact_run: true,
  exact_shorthand: true,
  ref_identity: { version: 1, kind: "unverified", item_kind: "unknown", item_id: "7", claim: "" },
};
const adapter = {
  version: 1,
  authority: "github.com",
  repo_path: "acme/orchard",
  kind: "pr",
  item_id: "7",
  proof: { adapter: "github", target: pull },
};
const implementation = {
  event: "implementation",
  repo,
  ref: "https-github.com-acme-orchard-pull-7",
  ref_identity: { ...adapter, proof: { fetch: "github.com/acme/orchard", route: "pull" } },
};

export function otherAnswers(proven: (at: number) => Row): HistoryCase[] {
  const rounds = [0, 1, 2].map(proven);
  const cap = {
    event: "review-cap",
    repo,
    ref: pull,
    ref_identity: proven(0).ref_identity,
    decision: "final-review",
    cap_v1: true,
    cycle: "cycle-one",
  };
  return [
    {
      name: "other rows: final review already landed",
      args: [...args, "--run-id", "auto"],
      rows: [
        ...rounds,
        cap,
        { ...cap, selection: "pick" },
        { ...cap, selection: "pick", worker_run: "final" },
        { ...proven(3), run_id: "final", cap_decision: "land" },
      ],
    },
    {
      name: "other rows: pending final review before the current limit",
      args,
      rows: [proven(0), cap],
    },
    { name: "other rows: shorthand receipt", args, rows: [short] },
    {
      name: "other rows: legacy selection and a routed implementation",
      args,
      rows: [{ event: "select", repo, ref: "#7" }, implementation],
    },
    {
      name: "other rows: adapter proof reaches the cap",
      args,
      rows: [...rounds.slice(0, 2), { ...proven(2), ref_identity: adapter }],
    },
    {
      name: "other rows: routed implementation beside a round",
      args,
      rows: [implementation, proven(0)],
    },
    { name: "other rows: verified work beside a shorthand request", rows: [implementation] },
    {
      name: "other rows: local label contained in another",
      args: local,
      rows: [
        {
          event: "select-floor",
          repo,
          ref: "cut-next",
          ref_identity: { version: 1, kind: "local", namespace: repo, local_id: "cut-next" },
        },
      ],
    },
    {
      name: "other rows: local legacy receipt",
      args: local,
      rows: [{ event: "select-receipt", repo, ref: "cut" }],
    },
  ];
}

export function otherDefers(proven: (at: number) => Row): (HistoryCase & { reason: string })[] {
  const reason = "other rows name the pull request";
  const fetch = "github.com/acme/orchard";
  const task = {
    ...short,
    ref: pull + "-task",
    ref_identity: { ...adapter, item_id: "7-task", proof: { fetch } },
  };
  return [
    ...ambiguousPaths(proven, reason),
    ...["ask", undefined].map((decision) => ({
      name: "other rows: unsupported cap " + String(decision),
      args,
      reason,
      rows: [{ ...proven(0), event: "review-cap", decision }],
    })),
    {
      name: "other rows: final decision with an uncertain receipt",
      args,
      reason,
      rows: [short, { ...proven(0), event: "review-cap", decision: "final-review" }],
    },
    {
      name: "other rows: a separate task cannot suppress uncertainty beside a round",
      args,
      reason,
      rows: [proven(0), task],
    },
    {
      name: "reviewer with a subordinate receipt and no rounds",
      args: [...args, "--run-id", "auto"],
      reason,
      rows: [task],
    },
    {
      name: "reviewer with a same-number issue receipt and no rounds",
      args: [...args, "--run-id", "auto"],
      reason,
      rows: [
        {
          ...short,
          ref: "https:-github.com-acme-orchard-issues-7",
          ref_identity: { ...adapter, kind: "issue", proof: { fetch, route: "issues" } },
        },
      ],
    },
    {
      name: "other rows: a suffixed label with conflicting proof",
      args,
      reason,
      rows: [{ ...short, ref: "#7-task" }],
    },
    {
      name: "other rows: uncertain receipt at cap",
      args,
      rows: [short, ...[0, 1, 2].map(proven)],
      reason,
    },
    {
      name: "other rows: uncertain receipt with prior round",
      args,
      rows: [proven(0), short],
      reason,
    },
    {
      name: "other rows: unresolved round",
      args,
      rows: [{ ...proven(0), ref: "#7", ref_identity: short.ref_identity }],
      reason,
    },
    {
      name: "other rows: routed round needs an advisory",
      args,
      rows: [{ ...proven(0), ...implementation, event: "review-round" }],
      reason,
    },
    {
      name: "other rows: conflicting adapter",
      args,
      rows: [
        {
          ...proven(0),
          ref_identity: { ...adapter, proof: { adapter: "github", target: pull + "0" } },
        },
      ],
      reason,
    },
    { name: "other rows: linked receipt", args, rows: [{ ...short, amends: "prior" }], reason },
    {
      name: "other rows: active correction",
      args,
      rows: [short, { event: "identity-correction", repo, ref: pull, ref_identity: adapter }],
      reason,
    },
  ];
}

function ambiguousPaths(proven: (at: number) => Row, reason: string) {
  const paths = [
    "acme/issues",
    "acme/pull",
    "pull/orchard",
    "pulls/orchard",
    "acme/pull-requests",
    "acme/merge_requests",
    "acme/orchard.git",
    "acme/orchard.git.git",
    "acme/IsSuEs",
    "acme/orchard.GiT",
  ];
  const cases = paths.map((path) => {
    const remotePath = path.toLowerCase();
    const endpoint = "github.com/" + remotePath;
    const ref = endpoint + "#7";
    const identity = { ...adapter, repo_path: remotePath, proof: { fetch: endpoint } };
    const first = {
      ...implementation,
      event: path.startsWith("pull") ? "select-receipt" : "implementation",
      ref: "https://github.com/" + path + "/pull/7",
      ref_identity: { ...identity, proof: { fetch: endpoint, route: "pull" } },
    };
    const rounds = [0, 1, 2].map((at) => ({
      ...proven(at),
      ref,
      ref_identity: identity,
      patch_id: "a".repeat(40),
    }));
    return {
      name: "other rows: ambiguous path " + path,
      remotePath,
      args: [...args.slice(0, -1), ref],
      rows: [first, ...rounds],
      reason,
      oracle: "hold" as const,
    };
  });
  const remotePath = "acme/orchard.git";
  const ref = "github.com/" + remotePath + "#7";
  const row = {
    ...proven(0),
    ref,
    ref_identity: { ...adapter, repo_path: remotePath, proof: { adapter: "github", target: ref } },
  };
  return [
    ...cases,
    {
      name: "other rows: ambiguous path adapter",
      remotePath,
      args: [...args.slice(0, -1), ref],
      rows: [row],
      reason,
      oracle: "advisory" as const,
    },
  ];
}

export { grantPreviews, trackedCases } from "./tracked-cases.test.ts";
