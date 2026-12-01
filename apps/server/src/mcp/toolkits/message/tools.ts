import {
  OrchestratorMcpClientRequestId,
  OrchestratorMcpFailure,
  OrchestrationV2UserInputQuestion,
  RuntimeRequestId,
  UserStatus,
} from "@t3tools/contracts";
import { SEND_TO_USER_MAX_LENGTH, SEND_TO_USER_TOOL_NAME } from "@t3tools/shared/toolOutput";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as SecureRandom from "effect/crypto/SecureRandom";

import * as ServerSettings from "../../../serverSettings.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

// Claude 5.1+ returns text written before a tool call only as a short summary; tool input arrives intact.
// It affects only the caller's thread, so read-only sandboxes and plan mode may use it.
const SendToUserTool = Tool.make(SEND_TO_USER_TOOL_NAME, {
  description:
    "Show the user a Markdown message in this thread, exactly as written, before your turn ends. Use it for content the user must read in full mid-turn, such as a draft, a code block, or what a question you are about to ask refers to. Don't repeat it in your reply.",
  parameters: Schema.Struct({
    message: Schema.String.check(
      Schema.isMinLength(1),
      Schema.isMaxLength(SEND_TO_USER_MAX_LENGTH),
    ).annotate({ description: "Markdown, shown verbatim." }),
  }),
  success: Schema.Struct({
    sentMessage: Schema.String,
    message: Schema.String,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "Send a message to the user")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients)
  // Claude Code defers MCP tools behind ToolSearch; Anthropic says to declare this from the first request.
  .annotate(Tool.Meta, { "anthropic/alwaysLoad": true });

const UserStatusTool = Tool.make("t3_user_status", {
  description:
    "Read the user's current availability and status note. Check it before asking a question or ending a turn to wait for an answer.",
  success: Schema.Struct({ status: Schema.NullOr(UserStatus) }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [McpInvocationContext.McpInvocationContext, ServerSettings.ServerSettingsService],
})
  .annotate(Tool.Title, "Read the user's status")
  .annotate(Tool.Readonly, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const UserQuestionTool = Tool.make("t3_user_question", {
  description:
    "Ask the user a question in this thread while you keep working. The card stays open for the user to answer and the tool returns their status immediately. For ask, provide a unique clientRequestId, question and header. Reuse the same clientRequestId if you lose the tool reply. Supply options or leave them out for a written answer. If you no longer need the answer, use retract with the returned requestId. Only retract questions opened by this tool.",
  parameters: Schema.Struct({
    action: Schema.Literals(["ask", "retract"]),
    clientRequestId: Schema.optional(OrchestratorMcpClientRequestId),
    requestId: Schema.optional(RuntimeRequestId),
    question: Schema.optional(
      OrchestrationV2UserInputQuestion.fields.question.check(Schema.isMaxLength(2000)),
    ),
    header: Schema.optional(
      OrchestrationV2UserInputQuestion.fields.header.check(Schema.isMaxLength(80)),
    ),
    options: Schema.optional(
      OrchestrationV2UserInputQuestion.fields.options.check(Schema.isMaxLength(4)),
    ),
  }),
  success: Schema.Struct({
    requestId: RuntimeRequestId,
    status: Schema.NullOr(UserStatus),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    ServerSettings.ServerSettingsService,
    SecureRandom.SecureRandom,
  ],
})
  .annotate(Tool.Title, "Ask or retract a question")
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const MessageToolkit = Toolkit.make(SendToUserTool, UserStatusTool, UserQuestionTool);
