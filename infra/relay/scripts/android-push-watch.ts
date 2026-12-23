// oxlint-disable effecttsgo/node-builtin-import -- Local developer verification reads private credential files.
import * as NodeFSP from "node:fs/promises";
import {
  agentStatusText,
  type NowBarRow,
  projectNowBarRows,
  runState,
  threadKey,
} from "@t3tools/client-runtime/nowbar";
import { presentThreadShell } from "@t3tools/client-runtime/state/models";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeWS from "@effect/platform-node/NodeWS";
import {
  ORCHESTRATION_V2_WS_METHODS,
  WS_METHODS,
  WsRpcGroup,
  type OrchestrationProjectShell,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import type { RelayAgentActivityState } from "@t3tools/contracts/relay";
import { projectThreadAwarenessV2 } from "@t3tools/shared/agentAwareness";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Socket from "effect/socket/Socket";

import * as RelayConfiguration from "../src/Config.ts";
import {
  androidActivityData,
  androidRecipientData,
  fitFcmData,
} from "../src/agentActivity/fcmPayloads.ts";
import * as WebCrypto from "../src/WebCrypto.ts";
import * as FcmAssertionSigner from "../src/agentActivity/FcmAssertionSigner.ts";
import * as FcmClient from "../src/agentActivity/FcmClient.ts";
import * as FcmDeliveries from "../src/agentActivity/FcmDeliveries.ts";
import { makeAggregateState } from "../src/agentActivity/agentActivityAggregate.ts";
import { decideProgressPush } from "../src/agentActivity/progressPushThrottle.ts";

const Device = Schema.Struct({
  token: Schema.NonEmptyString,
  deviceId: Schema.NonEmptyString,
  userId: Schema.NonEmptyString,
  packageName: Schema.NonEmptyString,
  unreadSince: Schema.optional(Schema.Finite),
});
const Connection = Schema.Struct({
  wsUrl: Schema.NonEmptyString,
  bearerToken: Schema.NonEmptyString,
});
class WatchReadFileError extends Schema.TaggedError<WatchReadFileError>()("WatchReadFileError", {
  path: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message() {
    return `Could not read ${this.path}`;
  }
}
const readFile = (path: string) =>
  Effect.tryPromise({
    try: () => NodeFSP.readFile(path, "utf8"),
    catch: (cause) => new WatchReadFileError({ path, cause }),
  });
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
class WatchUnregisteredDeviceError extends Schema.TaggedError<WatchUnregisteredDeviceError>()(
  "WatchUnregisteredDeviceError",
  {},
) {
  override get message() {
    return "Device token is no longer registered";
  }
}

class WatchStoppedError extends Schema.TaggedError<WatchStoppedError>()("WatchStoppedError", {
  cause: Schema.Defect(),
}) {
  override get message() {
    return "Android push watcher stopped. Check the private connection and Firebase configuration.";
  }
}

const isWatchUnregisteredDeviceError = Schema.is(WatchUnregisteredDeviceError);

const preferences = {
  notificationsEnabled: true,
  liveActivitiesEnabled: true,
  notifyOnApproval: true,
  notifyOnInput: true,
  notifyOnCompletion: true,
  notifyOnFailure: true,
};

const main = Effect.gen(function* () {
  const [credentialsPath, devicePath, connectionPath] = process.argv.slice(2);
  if (!credentialsPath || !devicePath || !connectionPath) {
    return yield* Effect.logError(
      "Usage: node scripts/android-push-watch.ts <service-account.json> <device.json> <connection.json>",
    );
  }
  const credentials = yield* readFile(credentialsPath);
  const device = yield* readFile(devicePath).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Device))),
  );
  const connection = yield* readFile(connectionPath).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Connection))),
  );
  const layerSocketConstructor = Layer.succeed(
    Socket.WebSocketConstructor,
    (url, protocols) =>
      new NodeWS.WebSocket(url, protocols as string | string[] | undefined, {
        headers: { authorization: `Bearer ${connection.bearerToken}` },
      }) as unknown as globalThis.WebSocket,
  );
  const layerProtocol = RpcClient.layerProtocolSocket().pipe(
    Layer.provide(
      Socket.layerWebSocket(connection.wsUrl).pipe(Layer.provide(layerSocketConstructor)),
    ),
    Layer.provide(RpcSerialization.layerJson),
  );
  const layerFcm = FcmClient.layer.pipe(
    Layer.provide(
      FcmAssertionSigner.layer.pipe(
        Layer.provide(Layer.succeed(WebCrypto.WebCrypto, { subtle: globalThis.crypto.subtle })),
      ),
    ),
    Layer.provide(
      Layer.mergeAll(
        FetchHttpClient.layer,
        Layer.succeed(RelayConfiguration.RelayConfiguration, {
          relayIssuer: "http://localhost",
          apns: null,
          fcmServiceAccount: Redacted.make(credentials),
          clerkSecretKey: Redacted.make(""),
          clerkPublishableKey: "",
          clerkJwtAudience: "",
          apnsDeliveryJobSigningSecret: Redacted.make(""),
          managedEndpointConnectorTokenKey: Redacted.make(""),
          cloudMintPrivateKey: Redacted.make(""),
          cloudMintPublicKey: "",
          managedEndpointBaseDomain: undefined,
          managedEndpointNamespace: undefined,
        }),
      ),
    ),
  );
  yield* Effect.gen(function* () {
    const rpc = yield* RpcClient.make(WsRpcGroup);
    const sender = yield* FcmClient.FcmClient;
    const config = yield* rpc[WS_METHODS.serverGetConfig]({});
    const projects = new Map<string, OrchestrationProjectShell>();
    const threads = new Map<string, OrchestrationV2ThreadShell>();
    let states = new Map<string, RelayAgentActivityState>();
    let lastSentAt = 0;
    let previousRows = "[]";
    let previousRowList: ReadonlyArray<NowBarRow> = [];
    // Count-only changes wait here for their trailing send.
    let deferredUntil: number | null = null;
    const lastProgressPushAt = new Map<string, number>();
    const unreadSince = device.unreadSince ?? (yield* Clock.currentTimeMillis);
    yield* Effect.logInfo("Watching this paired environment for Android push verification.");
    yield* rpc[ORCHESTRATION_V2_WS_METHODS.subscribeShell]({}).pipe(
      Stream.merge(
        Stream.tick("60 seconds").pipe(Stream.map(() => ({ kind: "heartbeat" as const }))),
      ),
      Stream.merge(Stream.tick("1 second").pipe(Stream.map(() => ({ kind: "flush" as const })))),
      Stream.runForEach(
        Effect.fnUntraced(function* (item) {
          switch (item.kind) {
            case "synchronized":
              return;
            case "heartbeat":
              break;
            case "flush":
              if (deferredUntil === null || (yield* Clock.currentTimeMillis) < deferredUntil)
                return;
              break;
            case "snapshot":
              projects.clear();
              threads.clear();
              for (const project of item.snapshot.projects) projects.set(project.id, project);
              for (const thread of item.snapshot.threads) threads.set(thread.id, thread);
              break;
            case "project.updated":
              projects.set(item.project.id, item.project);
              break;
            case "project.removed":
              projects.delete(item.projectId);
              break;
            case "thread.updated":
              threads.set(item.thread.id, item.thread);
              break;
            case "thread.removed":
              threads.delete(item.threadId);
              break;
          }
          const next = new Map<string, RelayAgentActivityState>();
          for (const thread of threads.values()) {
            const project = projects.get(thread.projectId);
            if (!project || thread.archivedAt) continue;
            const state = projectThreadAwarenessV2({
              environmentId: config.environment.environmentId,
              project,
              thread,
            });
            if (state) next.set(thread.id, state);
          }
          const state = item.kind === "thread.updated" ? next.get(item.thread.id) : undefined;
          const previous = state ? states.get(state.threadId) : undefined;
          const now = yield* Clock.currentTimeMillis;
          const alert =
            state && state.phase !== previous?.phase && item.kind !== "snapshot"
              ? FcmDeliveries.androidAlertForState(state, preferences, now)
              : null;
          const aggregate = makeAggregateState({
            activeStates: [...next.values()],
            terminalState: null,
            nowMs: now,
          });
          const active = (aggregate?.activeCount ?? 0) > 0;
          const projectedThreads = [...threads.values()].map((thread) =>
            presentThreadShell(config.environment.environmentId, thread),
          );
          const statuses = new Map<string, string>();
          for (const thread of projectedThreads) {
            const text = runState(thread) === "running" ? agentStatusText(thread) : undefined;
            if (text) statuses.set(threadKey(thread), text);
          }
          const remoteRows = projectNowBarRows(
            projectedThreads,
            [...projects.values()].map((project) => ({
              ...project,
              environmentId: config.environment.environmentId,
            })),
            new Set([config.environment.environmentId]),
            { since: unreadSince, readTurns: {} },
            new Map([[config.environment.environmentId, config]]),
            statuses,
            now,
          )
            .slice(0, 3)
            .map((row) => ({
              ...row,
              title: row.title.slice(0, 80),
              status: row.status.slice(0, 100),
            }));
          while (new TextEncoder().encode(encodeJson(remoteRows)).length > 2400) remoteRows.pop();
          const rowPayload = encodeJson(remoteRows);
          const sameRows = rowPayload === previousRows;
          // Counts that moved back to the sent rows leave nothing to flush.
          if (sameRows) deferredUntil = null;
          const same = encodeJson([...next.values()]) === encodeJson([...states.values()]);
          states = next;
          const needsLease = remoteRows.some(
            (row) => !["completed", "error", "stopped"].includes(row.phase),
          );
          if (
            item.kind !== "snapshot" &&
            same &&
            sameRows &&
            !alert &&
            (!needsLease || now - lastSentAt < 60_000)
          )
            return;
          const progress = decideProgressPush(previousRowList, remoteRows, lastProgressPushAt, now);
          // Only progress counts moved: hold the push, and the flush tick sends the latest rows.
          if (item.kind !== "snapshot" && same && !alert && progress.kind === "defer") {
            deferredUntil = progress.untilMs;
            return;
          }
          deferredUntil = null;
          if (progress.kind === "send")
            for (const key of progress.progressKeys) lastProgressPushAt.set(key, now);
          previousRows = rowPayload;
          previousRowList = remoteRows;
          const result = yield* sender.send({
            token: device.token,
            packageName: device.packageName,
            alert: alert !== null,
            data: fitFcmData({
              t3_kind: "agent_activity",
              ...androidRecipientData(device.userId, device.deviceId, null),
              updated_at: String(now),
              nowbar_rows: rowPayload,
              ...androidActivityData(aggregate),
              ...alert,
            }),
          });
          if (result.unregistered) return yield* new WatchUnregisteredDeviceError({});
          lastSentAt = now;
          yield* Effect.logInfo(
            `Android push accepted: ${state?.phase ?? (active ? "active" : "ended")}`,
          );
        }),
      ),
    );
  }).pipe(Effect.provide(Layer.mergeAll(layerProtocol, layerFcm)));
});

NodeRuntime.runMain(
  main.pipe(
    Effect.scoped,
    Effect.catchCause((cause) => {
      const failure = Cause.findErrorOption(cause);
      return Effect.fail(
        Option.isSome(failure) && isWatchUnregisteredDeviceError(failure.value)
          ? failure.value
          : new WatchStoppedError({ cause }),
      );
    }),
    // Socket errors can expose credential headers; retain the cause but print only the fixed message.
    Effect.tapError((error) => Effect.logError(error.message)),
  ),
  { disableErrorReporting: true },
);
