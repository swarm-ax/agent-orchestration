import { pythonRegex } from "../../parity/regex.ts";

const LAUNCH_CLIENT_REQUEST_ID = pythonRegex(String.raw`"clientRequestId": ?"launch-[^"]+"`, "g");
const CLIENT_REQUEST_ID_SUFFIX = pythonRegex(
  String.raw`("clientRequestId": ?"launch-[^"]+-)(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(?=")`,
  "g",
);

const MINUTE_MS = 60_000;

export function isLaunchCommand(args: readonly string[] | undefined): boolean {
  if (args === undefined) return false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (arg === "--") return false;
    if (arg === "--harness") {
      i++;
      continue;
    }
    if (arg.startsWith("--harness=")) continue;
    return arg === "launch";
  }
  return false;
}

function scrubSuffix(
  field: string,
  ran: { start: number; end: number; input: string },
  firstMinute: number,
  lastMinute: number,
): string {
  return field
    .replaceAll("<", "<<")
    .replaceAll(
      CLIENT_REQUEST_ID_SUFFIX,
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

export function maskLaunchClientRequestIds(
  text: string,
  ran: { start: number; end: number; input: string },
  scrubRest: (value: string) => string,
): string {
  const firstMinute = Math.floor(ran.start / MINUTE_MS) * MINUTE_MS;
  const lastMinute = Math.floor(ran.end / MINUTE_MS) * MINUTE_MS;
  const saved: string[] = [];
  let token = "\u0000LAUNCH_REQ_";
  while (text.includes(token)) token += "_";
  const stashed = text.replaceAll(LAUNCH_CLIENT_REQUEST_ID, (field: string) => {
    const index = saved.push(scrubSuffix(field, ran, firstMinute, lastMinute)) - 1;
    return `${token}${index}\u0000`;
  });
  let result = scrubRest(stashed);
  for (let i = 0; i < saved.length; i++) {
    result = result.replace(`${token}${i}\u0000`, () => saved[i] ?? "");
  }
  return result;
}
