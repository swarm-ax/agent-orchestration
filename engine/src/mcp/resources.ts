import { dirname, join } from "node:path";

import { assets } from "../assets-path.ts";

const scheme = "orch://";
const fleetUri = scheme + "fleet/exceptions";
// Variables after the kind segment; each is one RFC 6570 simple-expanded (percent-encoded) segment.
const templates = new Map([
  ["plans", 2],
  ["leases", 1],
  ["gates", 2],
]);
export const listenUris =
  "orch://plans/{repo}/{slug}, orch://fleet/exceptions, orch://leases/{repo} or orch://gates/{repo}/{ref}";

export const resourceTemplates = [
  { uriTemplate: scheme + "plans/{repo}/{slug}", name: "plan", mimeType: "application/json" },
  { uriTemplate: scheme + "gates/{repo}/{ref}", name: "gates", mimeType: "application/json" },
  {
    uriTemplate: scheme + "leases/{repo}",
    name: "leases",
    mimeType: "application/json",
    description: "Listen only: no read-only operation serves path leases until W3-03",
  },
];
export const fleetResource = {
  uri: fleetUri,
  name: "fleet-exceptions",
  mimeType: "application/json",
};

const hex = (code: number | undefined) =>
  code !== undefined &&
  ((code >= 48 && code <= 57) || (code >= 65 && code <= 70) || (code >= 97 && code <= 102));

// True when `part` holds only RFC 3986 unreserved characters and %XX escapes.
function encodedSegment(part: string): boolean {
  for (let i = 0; i < part.length; i++) {
    const code = part.charCodeAt(i);
    if (code === 37) {
      if (!hex(part.charCodeAt(i + 1)) || !hex(part.charCodeAt(i + 2))) return false;
      i += 2;
    } else if (
      !(code >= 48 && code <= 57) &&
      !(code >= 65 && code <= 90) &&
      !(code >= 97 && code <= 122) &&
      !"-._~".includes(part[i] ?? "")
    )
      return false;
  }
  return part !== "";
}

export interface ListenUri {
  kind: "fleet" | "plans" | "leases" | "gates";
  // The decoded variables: never empty and never holding NUL.
  parts: string[];
}

// Parses one of the four listen URIs, or answers undefined for any other string.
export function parseListenUri(uri: string): ListenUri | undefined {
  if (uri === fleetUri) return { kind: "fleet", parts: [] };
  if (!uri.startsWith(scheme)) return undefined;
  const [kind = "", ...rest] = uri.slice(scheme.length).split("/");
  if (templates.get(kind) !== rest.length || !rest.every(encodedSegment)) return undefined;
  let parts: string[];
  try {
    parts = rest.map((part) => decodeURIComponent(part));
  } catch {
    return undefined;
  }
  if (!parts.every((part) => part !== "" && !part.includes("\0"))) return undefined;
  return { kind: kind as ListenUri["kind"], parts };
}

// One name: no "/" and not "." or "..", so it stays a single file name or label.
const single = (part: string) => !part.includes("/") && part !== "." && part !== "..";
// A repo may be OWNER/REPO: every "/"-separated piece is a non-empty single name.
const repoName = (part: string) => part.split("/").every((piece) => piece !== "" && single(piece));

export type ReadCall = { args: Record<string, unknown> } | { refusal: string };

// The orch_query arguments whose result a resources/read of `uri` returns, a refusal naming why
// the URI has no read, or undefined when `uri` is not a listen URI.
export function readCall(uri: string): ReadCall | undefined {
  const parsed = parseListenUri(uri);
  if (parsed === undefined) return undefined;
  if (parsed.kind === "fleet") return { args: { op: "board", exceptions: true } };
  if (parsed.kind === "leases")
    return {
      refusal:
        "orch://leases/{repo} has no read-only operation until path leases ship (W3-03); action: treat it as listen-only",
    };
  const [repo = "", name = ""] = parsed.parts;
  if (!repoName(repo) || !single(name))
    return {
      refusal: `action: pass {repo} as NAME or OWNER/REPO and the last segment as one name without "/", "." or ".."`,
    };
  if (parsed.kind === "plans")
    return { args: { op: "plan_check", plan: join(dirname(assets()), "plans", name + ".md") } };
  return { args: { op: "history", ref: name, extra: ["--gates", "--repo=" + repo] } };
}
