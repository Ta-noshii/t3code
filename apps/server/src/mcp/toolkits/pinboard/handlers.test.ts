import { describe, expect, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import type { Tool } from "effect/ai";

import * as ServerSettings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as PinboardHandlers from "./handlers.ts";
import { PINBOARD_TOOL_NAME, PinboardToolkit } from "./tools.ts";

const environmentId = EnvironmentId.make("environment:pinboard");
const threadId = ThreadId.make("thread:pinboard");

type Pinboard = (typeof PinboardToolkit.tools)[typeof PINBOARD_TOOL_NAME];

const makeHarness = Effect.fn("makePinboardHarness")(function* () {
  const dependencies = Layer.mergeAll(
    McpToolAccessTestkit.liveThreadsLayer,
    ServerSettings.ServerSettingsService.layerTest(),
    NodeCrypto.layer,
  );
  const built = yield* Layer.build(dependencies);
  const toolkit = yield* PinboardToolkit.pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(PinboardHandlers.layer).pipe(
        Layer.provide(Layer.succeedContext(built)),
      ),
    ),
  );
  const call = (params: Tool.Parameters<Pinboard>) =>
    toolkit.handle(PINBOARD_TOOL_NAME, params).pipe(
      Stream.unwrap,
      Stream.runCollect,
      Effect.map((chunk) => chunk.at(-1)!.result as Tool.Success<Pinboard> | { message: string }),
      Effect.provideService(McpInvocationContext.McpInvocationContext, {
        environmentId,
        requestNamespace: "provider:pinboard",
        thread: {
          threadId,
          providerSessionId: "provider:pinboard",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set<"orchestration">(),
        issuedAt: 0,
      }),
      Effect.provide(built),
    );
  const ok = (params: Tool.Parameters<Pinboard>) =>
    call(params).pipe(
      Effect.map((result) => {
        if (!("cards" in result)) throw new Error(`Tool failed: ${result.message}`);
        return result.cards;
      }),
    );
  return { call, ok };
});

describe("pinboard toolkit handlers", () => {
  it.effect("adds, updates, ticks and removes cards", () =>
    Effect.gen(function* () {
      const { ok } = yield* makeHarness();
      const [added] = yield* ok({
        action: "add_card",
        title: "Board feature",
        branch: "feat/pinboard",
        commits: ["abc1234"],
        items: ["Write tests", "Ship it"],
      });
      expect(added).toMatchObject({
        kind: "work",
        status: "in_progress",
        branch: "feat/pinboard",
        commits: ["abc1234"],
        thread: { environmentId, threadId },
        items: [
          { text: "Write tests", done: false },
          { text: "Ship it", done: false },
        ],
      });

      const [updated] = yield* ok({
        action: "update_card",
        cardId: added!.id,
        status: "done",
        note: "Waiting on release",
        commits: ["def5678", "abc1234"],
      });
      expect(updated).toMatchObject({
        status: "done",
        note: "Waiting on release",
        commits: ["abc1234", "def5678"],
      });
      expect(updated!.updatedAt).toBeGreaterThan(added!.updatedAt);

      const [ticked] = yield* ok({
        action: "set_item",
        cardId: added!.id,
        itemId: added!.items[0]!.id,
        done: true,
      });
      expect(ticked!.items.map((item) => item.done)).toEqual([true, false]);

      const [reused] = yield* ok({
        action: "add_card",
        title: "Ignored for an existing branch",
        branch: "feat/pinboard",
        items: ["Docs"],
      });
      expect(reused).toMatchObject({ id: added!.id, title: "Ignored for an existing branch" });
      expect(reused!.items).toHaveLength(3);

      const [removed] = yield* ok({ action: "remove_card", cardId: added!.id });
      expect(removed!.deleted).toBe(true);
      expect(yield* ok({ action: "list" })).toEqual([]);
    }),
  );

  it.effect("keeps checklist cards free of a status and filters list by status", () =>
    Effect.gen(function* () {
      const { ok } = yield* makeHarness();
      const [checklist] = yield* ok({
        action: "add_card",
        kind: "checklist",
        title: "Groceries",
        status: "done",
      });
      expect(checklist!.status).toBeUndefined();
      yield* ok({ action: "add_card", title: "Released thing", status: "released" });
      expect((yield* ok({ action: "list" })).length).toBe(2);
      expect((yield* ok({ action: "list", status: "released" })).map((card) => card.title)).toEqual(
        ["Released thing"],
      );
    }),
  );

  it.effect("refuses unknown cards and items", () =>
    Effect.gen(function* () {
      const { call, ok } = yield* makeHarness();
      expect(
        yield* call({ action: "update_card", cardId: "missing", status: "done" }),
      ).toMatchObject({ code: "invalid_request" });
      const [card] = yield* ok({ action: "add_card", kind: "checklist", title: "List" });
      expect(
        yield* call({ action: "set_item", cardId: card!.id, itemId: "nope", done: true }),
      ).toMatchObject({ code: "invalid_request" });
      expect(yield* call({ action: "add_card" })).toMatchObject({ code: "invalid_request" });
    }),
  );
});
