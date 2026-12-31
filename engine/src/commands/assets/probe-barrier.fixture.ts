import assert from "node:assert/strict";

// Outcome, external attempts (agy child / Claude request), visible writes
// (assets / history / cache / backoff), locks (assets / ledger), prepares, publishes.
// D transfers unchanged. Every omitted effect is forbidden, including on interruption.
type Case = readonly [
  string,
  "OK" | "U" | "D" | "E" | "W" | "I",
  string,
  string,
  string,
  number,
  number,
];
const cases = [
  ["help", "OK", "", "", "", 0, 0],
  ["badArgv|invalidThreshold", "E", "", "", "", 0, 0],
  ["unknownCaller|unsafeAssets|ambiguousDiscovery|unsupportedCatalog", "D", "", "", "", 0, 0],
  [
    "A+badKindType|A+unsupportedBuiltin|A+unknownAccount|A+CunsupportedTransport",
    "D",
    "",
    "",
    "",
    0,
    0,
  ],
  ["Cmiss+badSecond|Chit+badSecond|A+badSecondEdit|A+unsupportedFollowup", "D", "", "", "", 0, 0],
  ["A+unsupportedLedger|Cmiss+unsafeWriter|A+badHistoryHost", "D", "", "", "", 1, 0],
  ["Afiltered|codexHarnessHidesA|manualOnly", "OK", "", "", "K", 0, 0],
  ["unknownKind|prototypeKind|agyMissing|CabsentCredentials", "U", "", "", "K", 0, 0],
  [
    "Aexplicit|Aimplicit|Aalias|AavailableFile|Ainjected|ArelativePATH|AoverrideHome|AdefaultKnown",
    "OK",
    "A",
    "ah",
    "KL",
    1,
    1,
  ],
  ["Ainit", "OK", "A", "ah", "KL", 1, 1],
  ["Aunsaved", "OK", "A", "", "", 0, 0],
  ["AfixedDefaultHistory", "OK", "A", "a", "K", 0, 0],
  ["Aexit|Aempty|Atimeout|AspawnThrows|AbadJson|AnoMatchingGroup", "U", "A", "", "K", 1, 0],
  ["A+unknownTextKind", "U", "A", "ah", "KL", 1, 1],
  ["A+AdifferentHomes", "OK", "AA", "ah", "KL", 1, 1],
  ["A+Atimeout|A+secondSpawnENOENT", "U", "AA", "ah", "KL", 1, 1],
  ["XlocalSuccess", "OK", "", "ah", "KL", 1, 1],
  ["Chit|ChitWithBackoff", "OK", "", "ah", "KL", 1, 1],
  ["CstaleBackoff|CfreshBackoff|CmissBackoff", "U", "", "", "K", 0, 0],
  ["Cmiss|CttlBoundary|CexpiredWindow|CfreshHit|CbackoffBoundary", "OK", "C", "cah", "KL", 1, 1],
  ["C429Cold|C429Stale|C429Fresh", "U", "C", "b", "K", 1, 0],
  ["C500|Ctimeout|CredirDenied|CmalformedBody|CnoActive", "U", "C", "", "K", 1, 0],
  ["CcacheWriteDenied", "OK", "C", "ah", "KL", 1, 1],
  ["Cunsaved", "OK", "C", "c", "", 0, 0],
  ["A+C429", "U", "AC", "bah", "KL", 1, 1],
  ["C429+A", "U", "CA", "bah", "KL", 1, 1],
  [
    "A+unrelatedEditAtK|A+unrelatedEditAfterStage|A+changedIntervalAtK|A+changedThresholdAtK|A+explicitSingleAtK",
    "OK",
    "A",
    "ah",
    "KL",
    1,
    1,
  ],
  [
    "A+removedAtK|A+changedHomeAtK|A+changedScopeAtK|A+newerReadingAtK|A+busyK",
    "E",
    "A",
    "",
    "K",
    1,
    0,
  ],
  ["Cmiss+changedAccountAtK", "E", "C", "c", "K", 1, 0],
  ["A+sameReadingAtL", "OK", "A", "a", "KL", 1, 1],
  ["A+ledgerRetargetBeforePublish", "E", "A", "a", "K", 1, 1],
  ["A+pathChangedInsideL", "E", "A", "a", "KL", 1, 1],
  ["A+appendDeniedInsideL", "W", "A", "a", "KL", 1, 1],
  ["A+lateDeferBeforeK|A+unexpectedThrowBeforeK", "E", "A", "", "", 1, 0],
  ["Xlocal+throwInsideK", "E", "", "", "K", 1, 0],
  ["A+interruptAfterSpawn", "I", "A", "", "", 1, 0],
  ["C429+interruptAfterCache", "I", "C", "b", "", 1, 0],
  ["A+interruptAfterStage", "I", "A", "", "K", 1, 0],
  ["A+interruptAfterRename", "I", "A", "a", "K", 1, 0],
  ["A+interruptBeforeAppend", "I", "A", "a", "KL", 1, 1],
  ["A+interruptAfterAppend|A+interruptBeforeFollowups", "I", "A", "ah", "KL", 1, 1],
  ["A+expiredVisibleOther+boundGrant+capabilities+due", "OK", "A", "ah", "KL", 1, 1],
] as const satisfies readonly Case[];

export const scenarios = new Map(
  cases.flatMap(([names, ...expected]) =>
    names.split("|").map((name) => [name, expected] as const),
  ),
);

type Event =
  | "A"
  | "C"
  | "a"
  | "h"
  | "c"
  | "b"
  | "K"
  | "L"
  | "prepare"
  | "publish"
  | "stage"
  | "releaseK"
  | "releaseL"
  | "cacheAttempt"
  | "appendAttempt"
  | "capture"
  | "python"
  | `read:${string}`;
type Attempt = readonly [provider: "A" | "C", position: number, account: string, group: string];
type Step = Exclude<Event, "A" | "C"> | Attempt;
type Trace = {
  record: (step: Step) => void;
  attempt: <T>(target: Attempt, run: () => T) => T;
  prepare: <T>(publish: (rows: T) => void) => { id: symbol; publish: (rows: T) => void };
  check: (answer: Case[1]) => void;
};

export function effectTrace(name: string, steps: readonly Step[]): Trace {
  const actual: Step[] = [];
  const events: Event[] = [];
  function record(step: Step) {
    const index = events.length;
    actual.push(step);
    events.push(typeof step === "string" ? step : step[0]);
    assert.deepEqual(step, steps[index], name + " step " + index);
  }
  function attempt<T>(target: Attempt, run: () => T): T {
    record(target);
    return run();
  }
  function prepare<T>(publish: (rows: T) => void) {
    record("prepare");
    const id = Symbol();
    return {
      id,
      publish(rows: T) {
        record("publish");
        publish(rows);
      },
    };
  }
  function check(answer: Case[1]) {
    assert.deepEqual(actual, steps, name);
    assert.ok(!events.includes("python"), name);
    const sequence = (alphabet: string) =>
      events.filter((e) => e.length === 1 && alphabet.includes(e)).join("");
    const count = (event: Event) => events.filter((e) => e === event).length;
    assert.deepEqual(
      [
        answer,
        sequence("AC"),
        sequence("ahcb"),
        sequence("KL"),
        count("prepare"),
        count("publish"),
      ],
      scenarios.get(name),
      name,
    );
  }
  return { record, attempt, prepare, check };
}
