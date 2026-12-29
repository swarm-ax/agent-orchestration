import { helpText, reviewRoundReplayHelp, standaloneHelp } from "./help.ts";

/** Help handled before slice dispatch, without consulting host state. */
export function standaloneHelpText(argv: readonly string[]): string | undefined {
  const [command, ...args] = argv;
  if (command === "review-round" && globalThis.process.env.AO_ENGINE === "ts")
    return reviewRoundReplayHelp(args);
  return command !== undefined && args.length === 1 && Object.hasOwn(standaloneHelp, command)
    ? helpText(command, args)
    : undefined;
}
