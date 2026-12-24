// #617 twin replay T1: the rules that hide what two runs of one call cannot share, and nothing else.
// Times count only inside the call's window, and only for a form that takes no `--now`; UUIDs become
// `<id#k>` in the order one side first shows them; a JSON `pid` number becomes `<pid>`.

/** The call's run, in milliseconds since the epoch, from the first side's start to the last's end. */
export interface Window {
  readonly start: number;
  readonly end: number;
}

const SLACK = 1000;
const ISO = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})?/gu;
const EPOCH = /\b1\d{9}(?:\d{3}|\.\d{1,9})?\b/gu;
const UUID = /\b[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}\b/giu;
const PID = /("pid"\s*:\s*)\d+/gu;

/** One side's normalizer for one call: it numbers that side's UUIDs across all its texts. */
export class Normalizer {
  readonly #ids = new Map<string, string>();
  readonly #window: Window | null;

  constructor(window: Window | null) {
    this.#window = window;
  }

  #inside(ms: number): boolean {
    const window = this.#window;
    return window !== null && ms >= window.start - SLACK && ms <= window.end + SLACK;
  }

  #id(found: string): string {
    const key = found.toLowerCase();
    const known = this.#ids.get(key);
    if (known !== undefined) return known;
    const mark = `<id#${this.#ids.size + 1}>`;
    this.#ids.set(key, mark);
    return mark;
  }

  readonly text = (value: string): string => {
    const times = value
      .replaceAll(ISO, (stamp) => (this.#inside(Date.parse(stamp)) ? "<now>" : stamp))
      .replaceAll(EPOCH, (digits) => {
        const ms =
          digits.includes(".") || digits.length === 10 ? Number(digits) * 1000 : Number(digits);
        return this.#inside(ms) ? "<now>" : digits;
      });
    return times.replaceAll(UUID, (found) => this.#id(found)).replaceAll(PID, "$1<pid>");
  };
}
