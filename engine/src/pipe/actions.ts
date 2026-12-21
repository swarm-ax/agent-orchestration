// Orch primitives end with one `action:` line that carries their decision; a hold's line wins.
function actionLine(text: string): string | undefined {
  let fallback: string | undefined;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line.includes("action:")) continue;
    if (line.includes("action: hold")) return line;
    fallback ??= line;
  }
  return fallback;
}

export function finalAction(text: string): string | undefined {
  return text
    .split("\n")
    .map((line) => line.trim())
    .findLast((line) => line.startsWith("action:"));
}

export function pickAction(stdout: string, stderr: string): string | undefined {
  const errAction = actionLine(stderr);
  const outAction = actionLine(stdout);
  if (outAction?.includes("action: hold") === true && errAction?.includes("action: hold") !== true)
    return outAction;
  return errAction ?? outAction;
}
