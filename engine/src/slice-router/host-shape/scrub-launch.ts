import { pythonRegex } from "../../parity/regex.ts";

const CLIENT_REQUEST_ID = pythonRegex(
  String.raw`("clientRequestId": ?"launch-[^"]+-)(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(?=")`,
  "g",
);

const MINUTE_MS = 60_000;

export function scrubClientRequestId(
  text: string,
  ran: { start: number; end: number; input: string },
): string {
  const firstMinute = Math.floor(ran.start / MINUTE_MS) * MINUTE_MS;
  const lastMinute = Math.floor(ran.end / MINUTE_MS) * MINUTE_MS;
  return text.replaceAll(
    CLIENT_REQUEST_ID,
    (
      whole: string,
      head: string,
      year: string,
      month: string,
      day: string,
      hour: string,
      minute: string,
    ) => {
      const stamp = `${year}${month}${day}${hour}${minute}`;
      if (ran.input.includes(stamp)) return whole;
      const parsed = Date.parse(`${year}-${month}-${day}T${hour}:${minute}:00Z`);
      if (Number.isNaN(parsed) || parsed < firstMinute || parsed > lastMinute) return whole;
      const canonical = new Date(parsed)
        .toISOString()
        .slice(0, 16)
        .replaceAll("-", "")
        .replace("T", "")
        .replace(":", "");
      return canonical === stamp ? `${head}<minute>` : whole;
    },
  );
}
