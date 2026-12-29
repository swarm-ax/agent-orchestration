export { classifySender, contentText, quoteSnippet } from "./sender.ts";
export type { RecordValue, Sender } from "./sender.ts";
export { emptyProjection, project, projectT3, writePrivate } from "./projector.ts";
export type { OwnerEntry, Projection } from "./projector.ts";
export { render } from "./render.ts";
export type { RenderOptions, RenderResult } from "./render.ts";
export { abortGuard, evaluateGuard, guardPath, loadGuard, sealGuard } from "./guard.ts";
export type { GuardResult } from "./guard.ts";
export { main } from "./cli.ts";

import { main } from "./cli.ts";
if (import.meta.main) process.exitCode = main();
