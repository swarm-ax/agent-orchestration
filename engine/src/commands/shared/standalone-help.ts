import { helpText, standaloneHelp } from "./help.ts";

/** Help handled before slice dispatch, without consulting host state. */
export function standaloneHelpText(argv: readonly string[]): string | undefined {
  const [command, ...args] = argv;
  return command !== undefined && args.length === 1 && Object.hasOwn(standaloneHelp, command)
    ? helpText(command, args)
    : undefined;
}
