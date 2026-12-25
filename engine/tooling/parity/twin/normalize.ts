// #617 twin replay T1: the rules that hide what two runs of one call cannot share, and nothing else.
// A time counts only inside the call's window, and only for a form that takes no `--now`; it becomes
// `<now:shape>`, which keeps its precision, zone and unit. A UUID the call found (in the copy or its
// arguments) keeps its value; one it made becomes `<id#k>` in the order one side first shows it. A
// JSON `pid` integer becomes `<pid>`. Each rule reads only the text the rules before it left, and
// what it rewrites becomes a mark that keeps its unit.
// On a chain, an id the engine's copy holds for one in Python's reads as Python's, and one only
// Python's copy holds as none.

/** The call's run, in milliseconds since the epoch, from the first side's start to the last's end. */
export interface Window {
  readonly start: number;
  readonly end: number;
}

const SLACK = 1000;
const ISO = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})?/gu;
const EPOCH = /\b1\d{9}(\d{3})?(\.\d{1,9})?\b/gu;
const UUID = /\b[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}\b/giu;
const PID = /(?<="pid"\s*:\s*)(?:0|[1-9]\d*)(?![.\deE])/gu;
/** What an id only Python's copy holds reads as on the engine's side. */
const FOREIGN = "<foreign id>";

/** A value the normalizer rewrote, by its unit (`s`, `ms`, `iso` and its zone, `id` or `pid`), and
 *  as it shows it. */
export interface Mark {
  readonly unit: string;
  readonly shown: string;
}

/** A text as the normalizer reads it: literal text and marks in turn, a literal first and last. */
export type Parts = readonly (string | Mark)[];

/** `parts` with each match of `pattern` in a literal that `mark` rewrites made a mark. */
function split(parts: Parts, pattern: RegExp, mark: (found: RegExpExecArray) => Mark | undefined) {
  return parts.flatMap((part): (string | Mark)[] => {
    if (typeof part !== "string") return [part];
    const out: (string | Mark)[] = [];
    let last = 0;
    for (const found of part.matchAll(pattern)) {
      const made = mark(found);
      if (made === undefined) continue;
      out.push(part.slice(last, found.index), made);
      last = found.index + found[0].length;
    }
    return [...out, part.slice(last)];
  });
}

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
  readonly #aliases: ReadonlyMap<string, string>;
  readonly #foreign: ReadonlySet<string>;

  /** `found` holds, in lower case, the UUIDs the call did not make; `aliases` maps one this side's
   *  copy holds to the one it stands for. */
  constructor(
    window: Window | null,
    found: ReadonlySet<string>,
    aliases = new Map<string, string>(),
  ) {
    this.#window = window;
    this.#found = found;
    this.#aliases = aliases;
    this.#foreign = new Set(aliases.values());
  }

  /** The UUIDs this side made, in lower case, with the mark each became. */
  get made(): ReadonlyMap<string, string> {
    return this.#ids;
  }

  #inside(ms: number): boolean {
    const window = this.#window;
    return window !== null && ms >= window.start - SLACK && ms <= window.end + SLACK;
  }

  /** The id `id` stands for, in its case, or `id` itself in mixed case or without one; an id another
   *  stands for is foreign. */
  #alias(id: string): string {
    const key = id.toLowerCase();
    const alias = this.#aliases.get(key);
    if (alias === undefined) return this.#foreign.has(key) ? FOREIGN : id;
    return id === key ? alias : id === id.toUpperCase() ? alias.toUpperCase() : id;
  }

  #id(found: string): Mark | undefined {
    const key = found.toLowerCase();
    if (this.#found.has(key)) return undefined;
    const shown = this.#ids.get(key) ?? `<id#${this.#ids.size + 1}>`;
    this.#ids.set(key, shown);
    return { unit: "id", shown };
  }

  /** An ISO time read as written and, without a zone, as UTC too (a zone and a `Z` read as NaN). */
  #iso(stamp: string, fraction: string | undefined, zone = ""): Mark | undefined {
    const inside = [stamp, `${stamp}Z`].some((form) => this.#inside(Date.parse(form)));
    return inside
      ? { unit: `iso${zone}`, shown: `<now:iso${precision(fraction)}${zone}>` }
      : undefined;
  }

  #epoch(
    digits: string,
    millis: string | undefined,
    fraction: string | undefined,
  ): Mark | undefined {
    const ms = millis === undefined ? Number(digits) * 1000 : Number(digits);
    const unit = millis === undefined ? "s" : "ms";
    return this.#inside(ms) ? { unit, shown: `<now:${unit}${precision(fraction)}>` } : undefined;
  }

  /** `value` as parts, each rule over the literals the rules before it left. */
  readonly parts = (value: string): Parts => {
    const times = split([value], ISO, ([stamp, fraction, zone]) =>
      this.#iso(stamp, fraction, zone),
    );
    const epochs = split(times, EPOCH, ([digits, millis, fraction]) =>
      this.#epoch(digits, millis, fraction),
    );
    // An id this side's copy holds for another reads as that one, found or made.
    const read = epochs.map((part) =>
      typeof part === "string" ? part.replaceAll(UUID, (id) => this.#alias(id)) : part,
    );
    const ids = split(read, UUID, ([found]) => this.#id(found));
    return split(ids, PID, () => ({ unit: "pid", shown: "<pid>" }));
  };

  readonly text = (value: string): string =>
    this.parts(value)
      .map((part) => (typeof part === "string" ? part : part.shown))
      .join("");
}
