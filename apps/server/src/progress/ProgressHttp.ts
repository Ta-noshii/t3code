/**
 * The route behind `t3 progress`: one progress_update payload, authorized by the shell
 * credential, applied to the tracker the tool would use (for a subagent, the orchestrator's when it
 * already has the item, else the subagent's own).
 */
import { OrchestrationV2AgentProgressUpdate } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import { authorizeAgentShellRequest } from "../mcp/agentShellAuth.ts";
import { updateAgentProgress } from "../mcp/toolkits/progress/updateAgentProgress.ts";

export const PROGRESS_ROUTE = "/api/agent-shell/progress";

const decodeBody = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      ...OrchestrationV2AgentProgressUpdate.fields,
      tracker: Schema.optional(Schema.Literals(["own", "orchestrator"])),
    }),
  ),
);
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

// A full 200-item declaration with long labels stays well under this.
const MAX_BODY_BYTES = 64 * 1024;

const reply = (status: number, body: unknown) =>
  HttpServerResponse.text(encodeJson(body), {
    status,
    contentType: "application/json",
    headers: { "cache-control": "no-store" },
  });

const handler = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const caller = yield* authorizeAgentShellRequest(request);
  if (caller._tag === "refused") {
    return reply(caller.status, { status: "error", error: caller.error });
  }
  const text = yield* request.text.pipe(Effect.orElseSucceed(() => ""));
  if (text.length > MAX_BODY_BYTES) {
    return reply(413, { status: "error", error: "The update is too long." });
  }
  const update = yield* decodeBody(text).pipe(Effect.option);
  if (Option.isNone(update)) {
    return reply(400, { status: "error", error: "The update does not match progress_update." });
  }
  const { tracker, ...fields } = update.value;
  return yield* updateAgentProgress(caller.scope.thread.threadId, fields, tracker).pipe(
    Effect.map((result) => reply(200, { status: "ok", ...result })),
    Effect.catch((failure) =>
      Effect.succeed(
        reply(
          failure.code === "thread_not_found"
            ? 404
            : failure.code === "orchestration_error"
              ? 500
              : 400,
          { status: "error", error: failure.message },
        ),
      ),
    ),
  );
}).pipe(Effect.withSpan("ProgressHttp.update"));

export const layer = HttpRouter.add("POST", PROGRESS_ROUTE, handler);
