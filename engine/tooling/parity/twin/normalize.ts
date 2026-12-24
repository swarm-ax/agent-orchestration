// #617 twin replay T1: the rules that hide what two runs of one call cannot share, and nothing else.
// A time counts only inside the call's window, and only for a form that takes no `--now`; it becomes
// `<now:shape>`, which keeps its precision, zone and unit. A UUID the call found (in the copy or its
// arguments) keeps its value; one it made becomes `<id#k>` in the order one side first shows it. A
// JSON `pid` number becomes `<pid>`.

/** The call's run, in milliseconds since the epoch, from the first side's start to the last's end. */
export interface Window {
  readonly start: number;
  readonly end: number;
}

const SLACK = 1000;
const ISO = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})?/gu;
const EPOCH = /\b1\d{9}(\d{3})?(\.\d{1,9})?\b/gu;
const UUID = /\b[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}\b/giu;
const PID = /("pid"\s*:\s*)\d+/gu;

/** The UUIDs in `text`, in lower case: what a call finds in its copy and arguments. */
export const uuids = (text: string): string[] =>
  [...text.matchAll(UUID)].map(([found]) => found.toLowerCase());

/** The digits after the point, or 0 without a fraction. */
const precision = (fraction: string | undefined): number => (fraction ?? ".").length - 1;

/** One side's normalizer for one call: it numbers that side's new UUIDs across all its texts. */
export class Normalizer {
  readonly #ids = new Map<string, string>();
  readonly #window: Window | null;
  readonly #found: ReadonlySet<string>;

  /** `found` holds, in lower case, the UUIDs the call did not make. */
  constructor(window: Window | null, found: ReadonlySet<string>) {
    this.#window = window;
    this.#found = found;
  }

  #inside(ms: number): boolean {
    const window = this.#window;
    return window !== null && ms >= window.start - SLACK && ms <= window.end + SLACK;
  }

  #id(found: string): string {
    const key = found.toLowerCase();
    if (this.#found.has(key)) return found;
    const known = this.#ids.get(key);
    if (known !== undefined) return known;
    const mark = `<id#${this.#ids.size + 1}>`;
    this.#ids.set(key, mark);
    return mark;
  }

  /** An ISO time read as written and, without a zone, as UTC too (a zone and a `Z` read as NaN). */
  #iso(stamp: string, fraction: string | undefined, zone: string | undefined): string {
    const inside = [stamp, `${stamp}Z`].some((form) => this.#inside(Date.parse(form)));
    return inside ? `<now:iso${precision(fraction)}${zone ?? ""}>` : stamp;
  }

  #epoch(digits: string, millis: string | undefined, fraction: string | undefined): string {
    const ms = millis === undefined ? Number(digits) * 1000 : Number(digits);
    return this.#inside(ms)
      ? `<now:${millis === undefined ? "s" : "ms"}${precision(fraction)}>`
      : digits;
  }

  readonly text = (value: string): string =>
    value
      .replaceAll(ISO, (stamp: string, fraction?: string, zone?: string) =>
        this.#iso(stamp, fraction, zone),
      )
      .replaceAll(EPOCH, (digits: string, millis?: string, fraction?: string) =>
        this.#epoch(digits, millis, fraction),
      )
      .replaceAll(UUID, (found) => this.#id(found))
      .replaceAll(PID, "$1<pid>");
}
