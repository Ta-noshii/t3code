import { CommandId, OrchestratorMcpFailure, RuntimeRequestId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { dispatchFailure, newCommandId, readThread, unavailable } from "../../threadAccess.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { MessageToolkit } from "./tools.ts";

const readStatus = ServerSettings.ServerSettingsService.pipe(
  Effect.flatMap((serverSettings) => serverSettings.getSettings),
  Effect.map((settings) => settings.userStatus ?? null),
  Effect.mapError(unavailable),
);

const questionPrefix = (threadId: string) => `agent-question:${encodeURIComponent(threadId)}:`;

const handlers = {
  t3_user_status: McpToolAccess.readsAsCaller(() =>
    readStatus.pipe(Effect.map((status) => ({ status }))),
  ),
  t3_user_question: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const { thread } = yield* McpInvocationContext.requireThreadScope(scope, "t3_user_question");
      const { threadId, providerInstanceId } = thread;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const status = yield* readStatus;
      const prefix = questionPrefix(threadId);
      if (input.action === "ask") {
        if (
          input.clientRequestId === undefined ||
          input.question === undefined ||
          input.header === undefined
        ) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "Asking needs clientRequestId, question and header.",
          });
        }
        const requestId = RuntimeRequestId.make(prefix + input.clientRequestId);
        yield* threads
          .dispatch({
            type: "thread.question.ask",
            commandId: CommandId.make(requestId),
            threadId,
            providerInstanceId,
            requestId,
            question: {
              id: "answer",
              header: input.header,
              question: input.question,
              options: input.options ?? [],
              allowCustomAnswer: true,
              required: true,
            },
          })
          .pipe(Effect.mapError(dispatchFailure));
        return { requestId, status };
      }
      const requestId = input.requestId;
      if (requestId === undefined || !requestId.startsWith(prefix)) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "Use the requestId of a question opened by this tool in this thread.",
        });
      }
      const { projection } = yield* readThread(threadId, ["runtimeRequests"]);
      const question = projection.runtimeRequests.find(
        (request) =>
          request.id === requestId &&
          request.kind === "user_input" &&
          request.nativeRequestRef === null &&
          request.responseCapability.type === "message",
      );
      if (
        question === undefined ||
        (question.status === "resolved" && question.decision !== "cancel")
      ) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "This question is no longer open.",
        });
      }
      if (question.status === "pending") {
        yield* threads
          .dispatch({
            type: "runtime-request.respond",
            commandId: yield* newCommandId(),
            threadId,
            requestId,
            decision: "cancel",
          })
          .pipe(Effect.mapError(dispatchFailure));
      }
      return { requestId, status };
    }),
  ),
  send_to_user: McpToolAccess.actsAsCaller((input) =>
    Effect.succeed({
      sentMessage: input.message,
      message: "Shown to the user. Don't repeat it.",
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof MessageToolkit.tools>;

export const layer = McpToolAccess.toLayer(MessageToolkit, handlers);
