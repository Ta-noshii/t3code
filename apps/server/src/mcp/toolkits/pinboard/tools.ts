import {
  OrchestratorMcpFailure,
  PINBOARD_MAX_ITEMS,
  PinboardCard,
  PinboardCardKind,
  PinboardCommits,
  PinboardId,
  PinboardItemText,
  PinboardNote,
  PinboardRef,
  PinboardTitle,
  PinboardWorkStatus,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

export const PINBOARD_TOOL_NAME = "t3_pinboard";

const PinboardTool = Tool.make(PINBOARD_TOOL_NAME, {
  description:
    "The user's Board, shared by all their machines. Track work that isn't released yet on a work card: branch, commits, status. add_card reuses an open work card on the same branch. commits are appended. Checklist cards hold tickboxes. list filters by status if given.",
  parameters: Schema.Struct({
    action: Schema.Literals([
      "list",
      "add_card",
      "update_card",
      "add_items",
      "set_item",
      "remove_card",
    ]),
    cardId: Schema.optionalKey(PinboardId),
    kind: Schema.optionalKey(PinboardCardKind.annotate({ description: "Default work." })),
    title: Schema.optionalKey(PinboardTitle),
    status: Schema.optionalKey(PinboardWorkStatus),
    note: Schema.optionalKey(PinboardNote),
    branch: Schema.optionalKey(PinboardRef),
    repository: Schema.optionalKey(PinboardRef.annotate({ description: "Repo path or URL." })),
    commits: Schema.optionalKey(PinboardCommits.annotate({ description: "Short SHAs." })),
    items: Schema.optionalKey(
      Schema.Array(PinboardItemText).check(Schema.isMaxLength(PINBOARD_MAX_ITEMS)),
    ),
    itemId: Schema.optionalKey(PinboardId),
    done: Schema.optionalKey(Schema.Boolean),
    text: Schema.optionalKey(PinboardItemText),
  }),
  success: Schema.Struct({ cards: Schema.Array(PinboardCard) }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    ServerSettings.ServerSettingsService,
    SecureRandom.SecureRandom,
  ],
})
  .annotate(Tool.Title, "Read or edit the Board")
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const PinboardToolkit = Toolkit.make(PinboardTool);
