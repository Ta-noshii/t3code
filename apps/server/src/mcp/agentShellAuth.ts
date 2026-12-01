/**
 * The check every agent shell route makes: the request comes from this host
 * and carries the shell credential a provider session holds
 * (`T3CODE_AGENT_SHELL_AUTHORIZATION`). The credential names the thread, so a
 * caller cannot pick one.
 */
import * as Effect from "effect/Effect";
import { HttpServerRequest } from "effect/http";

import { deriveAuthClientMetadata } from "../auth/utils.ts";
import type * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";

const isLoopbackAddress = (address: string | undefined) =>
  address !== undefined && (address === "::1" || address.startsWith("127."));

export type AgentShellCaller =
  | { readonly _tag: "allowed"; readonly scope: McpInvocationContext.McpThreadInvocationScope }
  | { readonly _tag: "refused"; readonly status: 401 | 403; readonly error: string };

export const authorizeAgentShellRequest = Effect.fn("agentShellAuth.authorize")(function* (
  request: HttpServerRequest.HttpServerRequest,
) {
  const registry = yield* McpSessionRegistry.McpSessionRegistry;
  // Agent shells run on this host. A proxy that forwards from loopback still
  // has to present the credential.
  if (!isLoopbackAddress(deriveAuthClientMetadata({ request }).ipAddress)) {
    return {
      _tag: "refused",
      status: 403,
      error: "Agent shell requests are only accepted from this machine.",
    } satisfies AgentShellCaller;
  }
  const authorization = request.headers.authorization;
  const token =
    authorization?.startsWith("Bearer ") === true
      ? authorization.slice("Bearer ".length).trim()
      : "";
  const scope = yield* registry.resolveShell(token);
  if (scope === undefined) {
    return {
      _tag: "refused",
      status: 401,
      error: "This shell's T3 credential is missing or no longer valid.",
    } satisfies AgentShellCaller;
  }
  return { _tag: "allowed", scope } satisfies AgentShellCaller;
});
