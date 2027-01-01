import { Buffer } from "node:buffer";

import type { decideNotice } from "./notice-decision.ts";
import type { Notice } from "./store.ts";

type Fact = NonNullable<Parameters<typeof decideNotice>[0]["fact"]>;

const HEADER = "Automatic tool notice. This answers no question.";
const MESSAGE_BYTES = 16 * 1024;
const REPEAT = "\nPossible repeat: this message includes an unconfirmed earlier attempt.";
export const PAYLOAD_BYTES = MESSAGE_BYTES - Buffer.byteLength(HEADER + REPEAT);
const INSPECT_BYTES = 512;
const HOST = "github.com"; // ghTransport pins this host and removes GH_HOST.

export function factOf(notice: Notice): Fact | null {
  const { thread, repo, pr, head, id: visit, outcome } = notice;
  switch (outcome) {
    case "dequeued":
    case "closed":
    case "head-changed":
    case "unavailable":
      return { thread, host: HOST, repo: repo.toLowerCase(), pr, head, visit, outcome };
    default:
      return null;
  }
}

export function messageOf(
  { thread, host, repo, pr, head, visit, outcome }: Fact,
  inspect: string,
): string {
  return [
    `Queue-watch outcome: ${outcome} for https://${host}/${repo}/pull/${pr}.`,
    "Before acting, confirm that the watched head is still current.",
    `Fact key: ${JSON.stringify([thread, host, repo, pr, head, visit, outcome])}`,
    inspect === "" || Buffer.byteLength(inspect) > INSPECT_BYTES
      ? "Inspect the pull request at the URL above."
      : `Watch inspect command: ${inspect}`,
  ].join("\n");
}

export function batchMessage(entries: { section: string; possibleRepeat?: boolean }[]): string {
  const warning = entries.some(({ possibleRepeat }) => possibleRepeat === true) ? REPEAT : "";
  return HEADER + warning + entries.map(({ section }) => section).join("");
}
