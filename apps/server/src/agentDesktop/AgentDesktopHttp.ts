import {
  AGENT_DESKTOP_ROUTE_PREFIX,
  AgentDesktopVideoQuality,
  AuthOrchestrationReadScope,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import { authenticateMediaRequest, failEnvironmentInternal } from "../auth/http.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import { requestUrl } from "../requestUrl.ts";
import * as AgentDesktops from "./AgentDesktops.ts";

const ROUTE = new RegExp(
  `^${AGENT_DESKTOP_ROUTE_PREFIX}/([A-Za-z0-9._-]{1,128})/(still\\.jpg|video\\.avcc)$`,
);
const decodeQuality = Schema.decodeUnknownOption(AgentDesktopVideoQuality);

const MEDIA_HEADERS = {
  "cache-control": "no-store, no-transform",
  "x-content-type-options": "nosniff",
  "content-security-policy": "default-src 'none'; sandbox",
};

const notFound = () => HttpServerResponse.text("Not Found", { status: 404 });
const unavailable = () => HttpServerResponse.text("Agent desktop capture failed", { status: 503 });

// Request instrumentation owns the span, including long-lived video responses.
const handler = Effect.fnUntraced(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const url = requestUrl(request);
  if (Option.isNone(url)) return HttpServerResponse.text("Bad Request", { status: 400 });
  const match = ROUTE.exec(url.value.pathname);
  if (match === null) return notFound();
  const session = yield* authenticateMediaRequest(AuthOrchestrationReadScope);
  const name = match[1]!;
  const desktops = yield* AgentDesktops.AgentDesktops;
  if (match[2] === "still.jpg") {
    return yield* desktops.still(name).pipe(
      Effect.map((frame) =>
        HttpServerResponse.uint8Array(frame, { contentType: "image/jpeg", headers: MEDIA_HEADERS }),
      ),
      Effect.catchTags({
        AgentDesktopNotFoundError: () => Effect.succeed(notFound()),
        AgentDesktopHostError: () => Effect.succeed(unavailable()),
      }),
    );
  }
  const quality = Option.getOrElse(
    decodeQuality(url.value.searchParams.get("quality")),
    () => "medium" as const,
  );
  const sessions = yield* SessionStore.SessionStore;
  const invalidated = sessions.awaitInvalidation(session.sessionId).pipe(
    Effect.catchTags({
      SessionCredentialVerificationError: (error) =>
        failEnvironmentInternal("internal_error", error).pipe(Effect.ignore),
    }),
  );
  return yield* desktops.video(name, quality).pipe(
    Effect.map((video) =>
      HttpServerResponse.stream(video.pipe(Stream.interruptWhen(invalidated)), {
        contentType: "application/octet-stream",
        headers: MEDIA_HEADERS,
      }),
    ),
    Effect.catchTags({
      AgentDesktopNotFoundError: () => Effect.succeed(notFound()),
      AgentDesktopHostError: () => Effect.succeed(unavailable()),
    }),
  );
});

export const layer = HttpRouter.add("GET", `${AGENT_DESKTOP_ROUTE_PREFIX}/*`, handler());
