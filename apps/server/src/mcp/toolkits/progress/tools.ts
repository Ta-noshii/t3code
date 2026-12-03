import {
  AGENT_PROGRESS_MAX_DETAIL_LENGTH,
  AGENT_PROGRESS_MAX_ID_LENGTH,
  AGENT_PROGRESS_MAX_ITEMS,
  AGENT_PROGRESS_MAX_LABEL_LENGTH,
  AGENT_PROGRESS_MAX_TITLE_LENGTH,
  AgentProgressCount,
  NonNegativeInt,
  OrchestrationV2AgentProgressItemStatus,
  OrchestratorMcpFailure,
  ThreadId,
  TrimmedNonEmptyString,
  TrimmedString,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const ItemId = TrimmedNonEmptyString.check(Schema.isMaxLength(AGENT_PROGRESS_MAX_ID_LENGTH));

const ProgressUpdateTool = Tool.make("progress_update", {
  description: `Show the user a live progress bar for a list of work, such as 50 bugs to fix or 12 files to migrate. Use it for any list of about 5 or more items. Declare every item up front in one call with a title and stable ids, then mark each item running when you start it and done, failed, or skipped when it ends. Each call is applied in this order: clear, title, items, remove. Items merge by id: a new id is added at the end as pending unless you give a status, and an existing item keeps any field you leave out, so a call can send just {id, status}. Subagents can call this tool too. A subagent's call that only names ids already on the orchestrating thread's tracker marks those items there, so you can give each subagent the ids it owns and tell it to mark them; concurrent and out-of-order calls from several agents are safe because updates merge per item. A subagent's call with a title, a clear, or ids the orchestrator does not have goes to the subagent's own tracker instead, which the user sees as its own bar under the parent thread: a subagent with its own list of about 5 or more steps should declare it that way. Pass tracker to choose explicitly. A tracker holds at most ${AGENT_PROGRESS_MAX_ITEMS} items; a call that would exceed that fails and changes nothing. Pass clear: true when the work is abandoned or replaced; a finished tracker can stay. An item can also carry completed/total counts that fill its bar. For a long command (build, tests, install, scan), run it in the background as \`t3 progress run <id> -- <command>\` or pipe it through \`t3 progress pipe <id>\`: these mark the item and read N/M or NN% from the output, so have your scripts print one.`,
  parameters: Schema.Struct({
    tracker: Schema.optional(
      Schema.Literals(["own", "orchestrator"]).annotate({
        description:
          "For a subagent: own puts the update on its own tracker, orchestrator on the orchestrating thread's. Left out, ids the orchestrator already has go there and anything else to the subagent's own. A thread that is not a subagent always uses its own.",
      }),
    ),
    clear: Schema.optional(
      Schema.Boolean.annotate({
        description:
          "Remove the existing tracker first. With title or items in the same call, starts a new one.",
      }),
    ),
    title: Schema.optional(
      TrimmedNonEmptyString.check(Schema.isMaxLength(AGENT_PROGRESS_MAX_TITLE_LENGTH)).annotate({
        description: `What the list is, ${AGENT_PROGRESS_MAX_TITLE_LENGTH} characters at most, e.g. "Fix flaky tests". Sets or renames the tracker.`,
      }),
    ),
    items: Schema.optional(
      Schema.Array(
        Schema.Struct({
          id: ItemId.annotate({
            description: `Stable id, ${AGENT_PROGRESS_MAX_ID_LENGTH} characters at most, such as an issue number or file path.`,
          }),
          label: Schema.optional(
            TrimmedString.check(Schema.isMaxLength(AGENT_PROGRESS_MAX_LABEL_LENGTH)).annotate({
              description: `Short text shown for the item, ${AGENT_PROGRESS_MAX_LABEL_LENGTH} characters at most. Defaults to the id.`,
            }),
          ),
          status: Schema.optional(
            OrchestrationV2AgentProgressItemStatus.annotate({
              description: "A new item without a status is pending.",
            }),
          ),
          completed: Schema.optional(
            Schema.NullOr(AgentProgressCount).annotate({
              description: "Units done within this item, with total. null clears.",
            }),
          ),
          total: Schema.optional(Schema.NullOr(AgentProgressCount)),
          detail: Schema.optional(
            TrimmedString.check(Schema.isMaxLength(AGENT_PROGRESS_MAX_DETAIL_LENGTH)).annotate({
              description: `Short note shown instead of the counts, ${AGENT_PROGRESS_MAX_DETAIL_LENGTH} characters at most. "" clears.`,
            }),
          ),
        }),
      )
        .check(Schema.isMaxLength(AGENT_PROGRESS_MAX_ITEMS))
        .annotate({ description: "Items to add or update, matched by id." }),
    ),
    remove: Schema.optional(
      Schema.Array(ItemId)
        .check(Schema.isMaxLength(AGENT_PROGRESS_MAX_ITEMS))
        .annotate({ description: "Ids to drop from the tracker." }),
    ),
  }),
  success: Schema.Struct({
    title: Schema.NullOr(Schema.String),
    total: NonNegativeInt,
    done: NonNegativeInt,
    failed: NonNegativeInt,
    skipped: NonNegativeInt,
    running: NonNegativeInt,
    pending: NonNegativeInt,
    threadId: ThreadId,
    message: Schema.String,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    SecureRandom.SecureRandom,
  ],
})
  .annotate(Tool.Title, "Update progress")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const ProgressToolkit = Toolkit.make(ProgressUpdateTool);
