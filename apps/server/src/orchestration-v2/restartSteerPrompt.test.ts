import { assert, describe, it } from "@effect/vitest";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2RunAttempt,
} from "@t3tools/contracts";
import type { ProviderAdapterSessionRuntime } from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSettings from "../serverSettings.ts";
import { formatMessageTimestamp } from "./messageTimestamp.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { restartSteerPrompt } from "./restartSteerPrompt.ts";

const sentAt = DateTime.makeUnsafe("2026-12-03T12:42:07Z");

const prompt = (deliveredAfter: "0 seconds" | "1404 seconds") =>
  Effect.gen(function* () {
    yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.addDuration(sentAt, deliveredAfter)));
    const { promptText } = yield* restartSteerPrompt({
      attempt: { reason: "initial" } as OrchestrationV2RunAttempt,
      attempts: [],
      providerMessage: {
        role: "user",
        text: "Ship it",
        attachments: [],
        createdBy: "user",
        creationSource: "web",
        createdAt: sentAt,
      } as unknown as OrchestrationV2ConversationMessage,
      manualResume: false,
      session: {} as ProviderAdapterSessionRuntime,
      serverSettings: yield* ServerSettings.ServerSettingsService,
    });
    return promptText;
  }).pipe(
    // Only a steering restart reads the store.
    Effect.provideService(
      ProjectionStore.ProjectionStoreV2,
      {} as ProjectionStore.ProjectionStoreV2Shape,
    ),
  );

describe("restartSteerPrompt", () => {
  it.effect("tells the provider when the message was sent, and delivered once it waited", () =>
    Effect.gen(function* () {
      const sent = formatMessageTimestamp(sentAt);
      const delivered = formatMessageTimestamp(DateTime.addDuration(sentAt, "1404 seconds"));
      assert.equal(yield* prompt("0 seconds"), `[${sent}] Ship it`);
      assert.equal(yield* prompt("1404 seconds"), `[sent ${sent}, delivered ${delivered}] Ship it`);
    }).pipe(Effect.provide(ServerSettings.layerTest({ messageTimestampsForAgents: true }))),
  );

  it.effect("sends the stored text when the setting is off", () =>
    prompt("0 seconds").pipe(
      Effect.map((text) => assert.equal(text, "Ship it")),
      Effect.provide(ServerSettings.layerTest({ messageTimestampsForAgents: false })),
    ),
  );
});
