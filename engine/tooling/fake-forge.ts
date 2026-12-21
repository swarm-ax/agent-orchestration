import type { TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";

type State = "OPEN" | "CLOSED" | "MERGED";

export type FakeForgeOptions = {
  /** Wall time of one GraphQL request; 420 ms is the sequential baseline (42 s / 100 repos). */
  readonly latencyMs: number;
  /** Requests arriving above this many in flight get the secondary rate limit. */
  readonly maxInFlight?: number;
  readonly state?: (repo: string, number: number) => State | null;
  /** Seconds in the retry-after header of a limited answer (default 60). */
  readonly retryAfterS?: number;
};

function parseQuery(body: unknown): { repo: string; numbers: number[] } {
  const { query } = JSON.parse(typeof body === "string" ? body : "{}") as { query: string };
  const owner = /owner: "([^"]+)"/u.exec(query)?.[1];
  const name = /name: "([^"]+)"/u.exec(query)?.[1];
  const numbers = [...query.matchAll(/r(\d+): issueOrPullRequest/gu)].map((m) => Number(m[1]));
  return { repo: `${owner}/${name}`, numbers };
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });

/** A deterministic GitHub-shaped GraphQL forge: fixed latency, in-flight limit, no network. */
export class FakeForge {
  calls = 0;
  limited = 0;
  inFlight = 0;
  peakInFlight = 0;
  /** BUSY: every request answers 429 with retry-after (60 s by default). */
  busy = false;
  readonly erroring = new Set<string>();
  readonly authorization: (string | null)[] = [];
  readonly #options: FakeForgeOptions;

  constructor(options: FakeForgeOptions) {
    this.#options = options;
  }

  readonly fetch: typeof fetch = async (_url, init) => {
    this.calls++;
    this.authorization.push(new Headers(init?.headers).get("authorization"));
    const {
      maxInFlight = Infinity,
      latencyMs,
      state = () => "OPEN",
      retryAfterS = 60,
    } = this.#options;
    const limited = this.busy || this.inFlight >= maxInFlight;
    this.inFlight++;
    this.peakInFlight = Math.max(this.peakInFlight, this.inFlight);
    try {
      await new Promise((resolve) => setTimeout(resolve, latencyMs));
      if (limited) {
        this.limited++;
        return json({ message: "secondary rate limit" }, 429, {
          "retry-after": String(retryAfterS),
        });
      }
      const { repo, numbers } = parseQuery(init?.body);
      if (this.erroring.has(repo)) return json({ errors: [{ message: "Could not resolve" }] });
      const repository: Record<string, unknown> = {};
      for (const number of numbers) {
        const value = state(repo, number);
        repository[`r${number}`] =
          value === null
            ? null
            : { pullState: value, headRefOid: `sha-${number}`, files: { nodes: [] } };
      }
      return json({ data: { repository } });
    } finally {
      this.inFlight--;
    }
  };
}

/** Runs work on mocked setTimeout/Date (enable them first), ticking stepMs at a time. */
export async function virtualTime<T>(
  t: TestContext,
  work: () => Promise<T>,
  stepMs = 10,
): Promise<{ value: T; elapsedMs: number }> {
  const startedMs = Date.now();
  const box: { settled?: { value: T } | { error: unknown } } = {};
  work().then(
    (value) => (box.settled = { value }),
    (error: unknown) => (box.settled = { error }),
  );
  for (let guard = 0; ; guard++) {
    for (let i = 0; i < 4; i++) await setImmediate();
    const { settled } = box;
    if (settled !== undefined) {
      if ("error" in settled) throw settled.error;
      return { value: settled.value, elapsedMs: Date.now() - startedMs };
    }
    if (guard > 1_000_000) throw new Error("virtual work never settled");
    t.mock.timers.tick(stepMs);
  }
}
