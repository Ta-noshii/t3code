import * as Effect from "effect/Effect";
import { Command } from "effect/cli";

import { PROGRESS_USAGE } from "../progress/progressCli.ts";

/**
 * `t3 progress` - update the progress tracker of the thread whose agent shell
 * runs it. Real invocations dispatch through the bin.ts fast path before the
 * CLI graph loads; this definition keeps the command in help.
 */
export const progressCommand = Command.make("progress").pipe(
  Command.withDescription(
    "Update the thread's progress tracker from an agent shell: set, run, pipe.",
  ),
  Command.withHandler(() => Effect.sync(() => process.stdout.write(PROGRESS_USAGE))),
);
